/**
 * The only place a network request to Freesolo is made.
 *
 * Rules enforced here:
 *  - Only routes from the allowlist can be sent. Forbidden routes are refused twice.
 *  - The key goes in the Authorization header and nowhere else. Never in a URL.
 *  - Redirects are never followed on any request (`redirect: "error"`), so the key
 *    cannot be replayed to another host. The official CLI does the same.
 *  - GET retries up to 2 times on network errors and 502/503/504. Nothing else retries.
 *  - A JSON answer nested more than 100 levels deep cannot be read. It is an error, never
 *    retried, that says the action may have happened for every method other than GET.
 *  - Errors carry no header values. Messages are redacted again by the tool runner.
 *  - An error body is redacted before a reason is read from it, so the cut of a long
 *    reason can never leave part of the key behind.
 *  - Messages name the host of the base URL in use. With an address override that is the
 *    host the request and the key really went to, not the Freesolo host it replaces.
 */

import {
  BACKEND_HOST,
  type Backend,
  errorFromResponse,
  FreesoloError,
  noKeyError,
  parseRetryAfter,
} from '../errors.js';
import { redact, redactDeep } from '../redact.js';
import { forbiddenReason, isAllowedRoute, type Route, routeName } from './routes.js';

export type QueryValue =
  string | number | boolean | null | undefined | ReadonlyArray<string | number>;

export interface RequestOptions {
  /** Values for `{name}` parts of the route path. */
  params?: Record<string, string>;
  query?: Record<string, QueryValue>;
  /** JSON body. Only sent for POST, PUT, PATCH. */
  body?: unknown;
  timeoutMs?: number;
  /**
   * True to send a GET once, without the usual retries. For a read that must end inside a
   * known time, such as the job-list read after an unclear start.
   */
  noRetry?: boolean;
  /** Short noun phrase for error messages, for example `training job 1a37…`. */
  what?: string;
  /** Extra non-secret headers. */
  headers?: Record<string, string>;
  /** 'json' (default) parses JSON when the body looks like JSON. 'text' always returns the raw text. */
  responseType?: 'json' | 'text';
}

export interface HttpResponse<T = unknown> {
  status: number;
  data: T;
  headers: Headers;
}

/** One line per upstream call. Contains no key, no header values, and no body. */
export interface UpstreamLog {
  backend: Backend;
  route: string;
  method: string;
  status: number | 'timeout' | 'network';
  durationMs: number;
  attempt: number;
}

export interface HttpClientOptions {
  backend: Backend;
  baseUrl: string;
  apiKey?: string;
  userAgent: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onUpstream?: (entry: UpstreamLog) => void;
  /** Retries for GET. Default 2. */
  maxGetRetries?: number;
}

const RETRYABLE_STATUS = new Set([502, 503, 504]);
const BACKOFF_MS = [300, 900];
const MAX_RETRY_AFTER_WAIT_MS = 3000;
// A GET is not tried again when the next attempt could end after this much time in total.
// Claude clients give up on a tool call after 240 seconds.
const TOTAL_BUDGET_MS = 235_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fillPath(route: Route, params: Record<string, string> = {}): string {
  const used = new Set<string>();
  const path = route.path.replace(/\{([a-z_]+)\}/gi, (_match, name: string) => {
    const value = params[name];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new FreesoloError({ kind: 'invalid_input', message: `Missing value for "${name}".` });
    }
    // An id may hold slashes (an environment id is ORG/PROJECT/NAME). No part of it may be
    // "." or "..": a proxy that decodes the path could turn those into another route.
    const dotPart = value.split(/[\\/]/).some((part) => part === '.' || part === '..');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
    if (/[\u0000-\u001f\u007f]/.test(value) || dotPart) {
      throw new FreesoloError({
        kind: 'invalid_input',
        message: `"${name}" contains characters that are not allowed.`,
      });
    }
    used.add(name);
    return encodeURIComponent(value);
  });
  for (const name of Object.keys(params)) {
    if (!used.has(name)) {
      throw new FreesoloError({
        kind: 'invalid_input',
        message: `Route ${route.path} has no "${name}" part.`,
      });
    }
  }
  return path;
}

function buildQuery(query: Record<string, QueryValue> = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, String(item));
    } else {
      search.append(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/**
 * Deepest nesting of arrays and objects an answer may have. JSON.parse reads answers nested
 * far deeper, but code that walks them could run out of stack and fail after a paid request
 * was sent, without saying that it may have acted.
 */
export const MAX_ANSWER_DEPTH = 100;

/** Thrown by `readBody` for an answer nested deeper than `MAX_ANSWER_DEPTH`. */
class AnswerTooDeep extends Error {}

/** True when arrays and objects in the value are nested deeper than `limit` levels. */
function nestedDeeperThan(value: unknown, limit: number): boolean {
  // A list of its own instead of recursion, so the check itself cannot run out of stack.
  const nodes: unknown[] = [value];
  const depths: number[] = [1];
  while (nodes.length > 0) {
    const node = nodes.pop();
    const depth = depths.pop() ?? 1;
    if (node === null || typeof node !== 'object') continue;
    if (depth > limit) return true;
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      if (child !== null && typeof child === 'object') {
        nodes.push(child);
        depths.push(depth + 1);
      }
    }
  }
  return false;
}

async function readBody(
  response: Response,
  responseType: 'json' | 'text' = 'json',
): Promise<unknown> {
  const text = await response.text();
  if (responseType === 'text') return text;
  if (text === '') return null;
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('json') || /^\s*[[{"]/.test(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    if (nestedDeeperThan(parsed, MAX_ANSWER_DEPTH)) throw new AnswerTooDeep();
    return parsed;
  }
  return text;
}

function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

function isRedirectFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (/redirect/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

export class HttpClient {
  readonly backend: Backend;
  readonly baseUrl: string;
  /**
   * Host name of the base URL, with the port when it is not the default one. This is where
   * requests and the API key go. Every message names this host, and tools can read it too.
   */
  readonly host: string;
  private readonly origin: string;
  private readonly apiKey?: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly onUpstream?: (entry: UpstreamLog) => void;
  private readonly maxGetRetries: number;

  constructor(options: HttpClientOptions) {
    this.backend = options.backend;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    const base = new URL(this.baseUrl);
    this.origin = base.origin;
    this.host = base.host;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.onUpstream = options.onUpstream;
    this.maxGetRetries = options.maxGetRetries ?? 2;
  }

  get hasKey(): boolean {
    return this.apiKey !== undefined;
  }

  async request<T = unknown>(route: Route, options: RequestOptions = {}): Promise<HttpResponse<T>> {
    if (!isAllowedRoute(route)) {
      throw new FreesoloError({
        kind: 'forbidden_route',
        message: 'Refused to send a request to a route that is not on the allowlist.',
      });
    }
    if (route.backend !== this.backend) {
      // With an address override the real host of the other backend is not known here,
      // so that backend is named and no host is guessed for it.
      const home =
        this.host === BACKEND_HOST[this.backend]
          ? BACKEND_HOST[route.backend]
          : `the ${route.backend} backend`;
      throw new FreesoloError({
        kind: 'forbidden_route',
        message: `Route ${route.method} ${route.path} belongs to ${home}, not ${this.host}.`,
      });
    }

    const path = fillPath(route, options.params);
    const forbidden = forbiddenReason(route.method, path);
    if (forbidden) {
      // The route itself is allowed, so an id in it is what matched. The match is made on
      // the decoded path on purpose: a server or proxy may decode it before routing.
      const fromId = forbiddenReason(route.method, route.path) === undefined;
      throw new FreesoloError({
        kind: 'forbidden_route',
        method: route.method,
        path,
        message: fromId
          ? `Refused to call ${route.method} ${path}: with this id the path looks like a route this project never calls (${forbidden}). Nothing was sent. An id with a part such as "internal" cannot be used through this server. Use the flash CLI for it.`
          : `Refused to call ${route.method} ${path}: ${forbidden}. This project never calls that route.`,
      });
    }
    if (route.auth && !this.apiKey) throw noKeyError();

    const url = new URL(`${this.baseUrl}${path}${buildQuery(options.query)}`);
    if (url.origin !== this.origin) {
      throw new FreesoloError({
        kind: 'forbidden_route',
        message: 'Refused to send a request to a different host.',
      });
    }

    const hasBody =
      options.body !== undefined && route.method !== 'GET' && route.method !== 'DELETE';
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      ...(options.headers ?? {}),
    };
    if (hasBody) headers['content-type'] = 'application/json';
    if (route.auth && this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const timeoutMs = options.timeoutMs ?? route.timeoutMs;
    const maxAttempts = route.method === 'GET' && !options.noRetry ? this.maxGetRetries + 1 : 1;
    const name = routeName(route) ?? route.path;
    const mutating = route.method !== 'GET';

    const consequence = mutating
      ? 'The request was sent, so the action may or may not have happened. Check the current state before trying again.'
      : 'This was a read, so nothing was changed.';
    const transportError = (error: unknown): FreesoloError => {
      const timedOut = isAbort(error);
      const seconds = Math.round(timeoutMs / 1000);
      return new FreesoloError({
        kind: timedOut ? 'timeout' : 'network',
        backend: this.backend,
        method: route.method,
        path,
        mayHaveHappened: mutating,
        message: timedOut
          ? `Timed out after ${seconds} seconds waiting for ${route.method} ${path} on ${this.host}. ${consequence}`
          : `Could not reach ${this.host} for ${route.method} ${path} (${describeNetworkError(error, this.apiKey)}). ${consequence}`,
        cause: undefined,
      });
    };
    // A server that answers a write with a redirect has already received it, and may have
    // acted on it (POST, then redirect to the result). Only a read can say nothing changed.
    const afterRedirect = mutating
      ? `The request reached ${this.host}, so the action may have happened. Check the current state before trying again.`
      : 'Nothing was changed.';
    const firstStarted = this.now();
    const canRetry = (attempt: number) =>
      attempt < maxAttempts && this.now() - firstStarted + timeoutMs <= TOTAL_BUDGET_MS;

    let lastError: FreesoloError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const started = this.now();
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: route.method,
          headers,
          body: hasBody ? JSON.stringify(options.body) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const timedOut = isAbort(error);
        this.onUpstream?.({
          backend: this.backend,
          route: name,
          method: route.method,
          status: timedOut ? 'timeout' : 'network',
          durationMs: this.now() - started,
          attempt,
        });
        if (isRedirectFailure(error)) {
          throw new FreesoloError({
            kind: 'redirect',
            backend: this.backend,
            method: route.method,
            path,
            mayHaveHappened: mutating,
            message: `${this.host} answered ${route.method} ${path} with a redirect. Redirects are never followed, so the API key was not sent anywhere else. ${afterRedirect}`,
          });
        }
        lastError = transportError(error);
        if (canRetry(attempt)) {
          await this.sleep(BACKOFF_MS[attempt - 1] ?? 900);
          continue;
        }
        throw lastError;
      }

      this.onUpstream?.({
        backend: this.backend,
        route: name,
        method: route.method,
        status: response.status,
        durationMs: this.now() - started,
        attempt,
      });

      if (response.ok) {
        let data: unknown;
        try {
          data = await readBody(response, options.responseType);
        } catch (error) {
          if (error instanceof AnswerTooDeep) {
            // The whole answer arrived and cannot be used. Asking again would not change it,
            // and a request other than GET may have acted, so this is never retried.
            throw new FreesoloError({
              kind: 'upstream',
              backend: this.backend,
              method: route.method,
              path,
              mayHaveHappened: mutating,
              message: `${this.host} answered ${route.method} ${path}, but the answer could not be read: it is nested more than ${MAX_ANSWER_DEPTH} levels deep. ${consequence}`,
            });
          }
          // The status line arrived but the body did not: the connection dropped or the
          // timeout fired while the body was still coming in.
          lastError = transportError(error);
          if (canRetry(attempt)) {
            await this.sleep(BACKOFF_MS[attempt - 1] ?? 900);
            continue;
          }
          throw lastError;
        }
        return { status: response.status, data: data as T, headers: response.headers };
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new FreesoloError({
          kind: 'redirect',
          status: response.status,
          backend: this.backend,
          method: route.method,
          path,
          mayHaveHappened: mutating,
          message: `${this.host} answered ${route.method} ${path} with a redirect (HTTP ${response.status}). Redirects are never followed, so the API key was not sent anywhere else. ${afterRedirect}`,
        });
      }

      const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'), this.now());
      const body = await readBody(response).catch(() => null);
      lastError = errorFromResponse({
        status: response.status,
        backend: this.backend,
        host: this.host,
        method: route.method,
        path,
        // Redacted here, where the key is known, and before any reason is cut to length.
        // A cut that lands inside the key would leave a piece no later redaction can find.
        body: redactDeep(body, [this.apiKey]),
        retryAfterSeconds,
        what: options.what,
      });
      if (canRetry(attempt) && RETRYABLE_STATUS.has(response.status)) {
        const backoff = BACKOFF_MS[attempt - 1] ?? 900;
        const wait =
          retryAfterSeconds === undefined
            ? backoff
            : Math.min(retryAfterSeconds * 1000, MAX_RETRY_AFTER_WAIT_MS);
        await this.sleep(Math.max(backoff, wait));
        continue;
      }
      throw lastError;
    }
    /* c8 ignore next */
    throw lastError ?? new FreesoloError({ kind: 'network', message: 'Request failed.' });
  }
}

/** Longest reason that is taken from a network error. */
const NETWORK_REASON_CHARS = 120;

/**
 * A short reason for a request that got no answer. The key is redacted before the text is
 * cut, never after: a cut that lands inside the key would leave a piece that no later
 * redaction can find.
 */
function describeNetworkError(error: unknown, apiKey: string | undefined): string {
  if (!(error instanceof Error)) return 'network error';
  const short = (text: string) => redact(text, [apiKey]).slice(0, NETWORK_REASON_CHARS);
  const cause = error.cause;
  if (cause && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string') return short(code);
    if (cause instanceof Error && cause.message) return short(cause.message);
  }
  return error.message ? short(error.message) : 'network error';
}
