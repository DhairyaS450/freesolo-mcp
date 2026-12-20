/**
 * One error type for everything that can go wrong, plus the mapping from an
 * error to the message a model sees (PRD 11). Nothing here throws raw upstream
 * text at the caller: every message is built from known parts and is redacted
 * again by the tool runner before it leaves the process.
 */

import { redact } from './redact.js';

export type Backend = 'platform' | 'flash' | 'serve';

/**
 * The production host of each backend. A message names the host a request really went to,
 * which is another one when the local server runs with an address override. The HTTP client
 * knows that host (`HttpClient.host`) and passes it on. This table is the fallback.
 */
export const BACKEND_HOST: Record<Backend, string> = {
  platform: 'api.freesolo.co',
  flash: 'flash.freesolo.co',
  serve: 'serve.freesolo.co',
};

export type ErrorKind =
  | 'no_key'
  | 'auth'
  | 'forbidden'
  | 'payment_required'
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'redirect'
  | 'forbidden_route'
  | 'invalid_input'
  | 'guardrail'
  | 'upstream';

export interface FreesoloErrorInit {
  kind: ErrorKind;
  message: string;
  status?: number;
  backend?: Backend;
  method?: string;
  path?: string;
  /** The backend's own readable reason, already flattened to one string. */
  detail?: string;
  retryAfterSeconds?: number;
  /** True when a state-changing request was sent and we cannot tell whether it took effect. */
  mayHaveHappened?: boolean;
  /** Extra structured fields to return alongside the error. */
  data?: Record<string, unknown>;
  cause?: unknown;
}

export class FreesoloError extends Error {
  readonly kind: ErrorKind;
  readonly status?: number;
  readonly backend?: Backend;
  readonly method?: string;
  readonly path?: string;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
  readonly mayHaveHappened?: boolean;
  readonly data?: Record<string, unknown>;

  constructor(init: FreesoloErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'FreesoloError';
    this.kind = init.kind;
    this.status = init.status;
    this.backend = init.backend;
    this.method = init.method;
    this.path = init.path;
    this.detail = init.detail;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.mayHaveHappened = init.mayHaveHappened;
    this.data = init.data;
  }
}

export function isFreesoloError(value: unknown): value is FreesoloError {
  return value instanceof FreesoloError;
}

/** Raised by a tool when the caller's arguments are wrong. */
export function invalidInput(message: string, data?: Record<string, unknown>): FreesoloError {
  return new FreesoloError({ kind: 'invalid_input', message, data });
}

/** Raised when a guardrail refuses an action (spend cap, token check, read-only mode, upload rules). */
export function guardrailRefusal(message: string, data?: Record<string, unknown>): FreesoloError {
  return new FreesoloError({ kind: 'guardrail', message, data });
}

/**
 * A copy of an error with a new message, an added sentence, or extra data. Status, backend,
 * Retry-After and the rest are kept, so the result still maps to the same PRD 11 row.
 */
export function rewriteError(
  error: FreesoloError,
  change: {
    message?: string;
    hint?: string;
    data?: Record<string, unknown>;
    mayHaveHappened?: boolean;
  },
): FreesoloError {
  const base = change.message ?? error.message;
  return new FreesoloError({
    kind: error.kind,
    message: change.hint ? `${base} ${change.hint}` : base,
    status: error.status,
    backend: error.backend,
    method: error.method,
    path: error.path,
    detail: error.detail,
    retryAfterSeconds: error.retryAfterSeconds,
    mayHaveHappened: 'mayHaveHappened' in change ? change.mayHaveHappened : error.mayHaveHappened,
    data: error.data || change.data ? { ...error.data, ...change.data } : undefined,
    cause: error,
  });
}

/**
 * Throw the error again. When it is a FreesoloError of one of the given kinds, a sentence
 * is added to its message first. Always throws.
 */
export function rethrowWithHint(error: unknown, kinds: readonly ErrorKind[], hint: string): never {
  if (isFreesoloError(error) && kinds.includes(error.kind)) throw rewriteError(error, { hint });
  throw error;
}

export const KEY_HELP =
  'Create a key at https://gym.freesolo.co under Settings > API keys. ' +
  'For the local server, set it as the FREESOLO_API_KEY environment variable and restart the MCP client. ' +
  'For the hosted server, send it as the request header "Authorization: Bearer <key>".';

export const NO_KEY_MESSAGE = `No Freesolo API key is configured, so this tool cannot run. ${KEY_HELP}`;

export function noKeyError(): FreesoloError {
  return new FreesoloError({ kind: 'no_key', message: NO_KEY_MESSAGE });
}

const LOCATION_PREFIXES = new Set(['body', 'query', 'path', 'header', 'cookie']);

function validationItem(item: unknown): string | undefined {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return undefined;
  const entry = item as Record<string, unknown>;
  const msg =
    typeof entry.msg === 'string'
      ? entry.msg
      : typeof entry.message === 'string'
        ? entry.message
        : undefined;
  if (!msg) return undefined;
  const loc = Array.isArray(entry.loc) ? entry.loc : [];
  const field = loc
    .filter(
      (part, index) => !(index === 0 && typeof part === 'string' && LOCATION_PREFIXES.has(part)),
    )
    .map(String)
    .join('.');
  return field ? `${field}: ${msg}` : msg;
}

/** Longest reason that is taken from an error body. */
const DETAIL_CHAR_LIMIT = 600;

/**
 * Pull a readable reason out of an error body. Handles FastAPI validation lists
 * (`{detail: [{loc, msg}]}` becomes `field: message; field: message`), plain
 * `{detail: "..."}`, `{error: "..."}`, `{message: "..."}`, nested forms of
 * those, and bare strings. Returns undefined when nothing readable is there.
 *
 * A long reason is cut. Anything shaped like a key is redacted before the cut, never after
 * it: a cut that lands inside a key leaves a piece that no later redaction can recognise.
 * The caller's own key is not known here. The HTTP client removes it from the body before
 * it calls `errorFromResponse`.
 */
export function extractDetail(body: unknown, depth = 0): string | undefined {
  if (depth > 3 || body == null) return undefined;
  if (typeof body === 'string') {
    const text = body.trim();
    if (!text) return undefined;
    // Never pass an HTML error page through.
    if (/^\s*<(?:!doctype|html)/i.test(text)) return undefined;
    if (text.length <= DETAIL_CHAR_LIMIT) return text;
    const safe = redact(text);
    return safe.length > DETAIL_CHAR_LIMIT ? `${safe.slice(0, DETAIL_CHAR_LIMIT)}…` : safe;
  }
  if (Array.isArray(body)) {
    const parts = body.map(validationItem).filter((part): part is string => Boolean(part));
    return parts.length ? parts.join('; ') : undefined;
  }
  if (typeof body === 'object') {
    const record = body as Record<string, unknown>;
    for (const key of ['detail', 'error', 'message', 'errors', 'reason', 'msg']) {
      if (key in record) {
        const found = extractDetail(record[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/** Parse a Retry-After header. Supports delta seconds and HTTP dates. */
export function parseRetryAfter(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.ceil(Number(trimmed)));
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - nowMs) / 1000));
  return undefined;
}

export interface HttpFailure {
  status: number;
  backend: Backend;
  method: string;
  path: string;
  body: unknown;
  retryAfterSeconds?: number;
  /** A short noun phrase for what was being fetched, for example "training job 1a37...". */
  what?: string;
  /**
   * The host that answered, for the message. The HTTP client sets it from its base URL, so
   * the message names the real host when an address override is in use. When left out, the
   * production host of the backend is named.
   */
  host?: string;
}

/** Turn a non-2xx response into a FreesoloError with the message from the PRD 11 table. */
export function errorFromResponse(failure: HttpFailure): FreesoloError {
  const { status, backend, method, path, body, retryAfterSeconds, what } = failure;
  const host = failure.host || BACKEND_HOST[backend];
  const detail = extractDetail(body);
  // The backend's reason often has no full stop. Add one so the next sentence reads cleanly.
  const reason = detail
    ? ` Reason from Freesolo: ${/[.!?…]$/.test(detail) ? detail : `${detail}.`}`
    : '';
  const base = { status, backend, method, path, detail, retryAfterSeconds };

  if (status === 401) {
    return new FreesoloError({
      ...base,
      kind: 'auth',
      message: `The Freesolo API key was rejected by ${host} (HTTP 401). ${KEY_HELP}${reason}`,
    });
  }
  if (status === 403) {
    const onVerify = path.endsWith('/api/auth/verify') || path.endsWith('/v1/me');
    return new FreesoloError({
      ...base,
      kind: onVerify ? 'auth' : 'forbidden',
      message: onVerify
        ? `The Freesolo API key was rejected by ${host} (HTTP 403). ${KEY_HELP}${reason}`
        : `${host} refused this request (HTTP 403). The key may belong to a different org than ${what ?? 'this resource'}, or it may lack access.${reason}`,
    });
  }
  if (status === 402) {
    return new FreesoloError({
      ...base,
      kind: 'payment_required',
      message: `Not enough Freesolo credits for this action (HTTP 402).${reason} Check the balance with freesolo_get_credits. Add credits at https://gym.freesolo.co under Settings > Billing.`,
    });
  }
  if (status === 404) {
    return new FreesoloError({
      ...base,
      kind: 'not_found',
      message:
        `${what ? `Could not find ${what}` : 'Not found'} on ${host} (HTTP 404).${reason} ` +
        'Likely causes: a typo in the id, or an id that belongs to a different org than this API key' +
        // Only a Flash run route can be handed the checkpoint of an Agent Training job by mistake.
        (backend === 'flash' && /^\/v1\/runs\//.test(path)
          ? ', or a training job checkpoint sent to a Flash run route (job checkpoints deploy with freesolo_deploy_training_job, not freesolo_deploy_checkpoint).'
          : '.'),
    });
  }
  if (status === 409) {
    return new FreesoloError({
      ...base,
      kind: 'conflict',
      message: `Freesolo rejected the request because of a conflict (HTTP 409). ${detail ?? 'No reason was given.'}`,
    });
  }
  if (status === 400 || status === 422) {
    return new FreesoloError({
      ...base,
      kind: 'validation',
      message: `Freesolo rejected the request as invalid (HTTP ${status}). ${detail ?? 'No reason was given.'}`,
    });
  }
  if (status === 429 || status === 503) {
    const wait =
      retryAfterSeconds === undefined
        ? 'No Retry-After was given. Wait a little before trying again.'
        : `Retry after ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`;
    return new FreesoloError({
      ...base,
      kind: status === 429 ? 'rate_limited' : 'unavailable',
      message: `${host} is ${status === 429 ? 'rate limiting this key' : 'busy or unavailable'} (HTTP ${status}). ${wait}${reason}`,
    });
  }
  return new FreesoloError({
    ...base,
    kind: 'upstream',
    message: `${host} returned an unexpected error (HTTP ${status}) for ${method} ${path}.${reason}`,
  });
}

export interface ErrorPayload {
  [key: string]: unknown;
  kind: ErrorKind | 'internal';
  message: string;
  status?: number;
  backend?: Backend;
  retry_after_seconds?: number;
  may_have_happened?: boolean;
}

/** The shape every failed tool call returns in `structuredContent.error`. */
export function toErrorPayload(error: unknown): ErrorPayload {
  if (isFreesoloError(error)) {
    return {
      // Extra data first, so it can never replace one of the standard fields below.
      ...(error.data ?? {}),
      kind: error.kind,
      message: error.message,
      ...(error.status !== undefined && { status: error.status }),
      ...(error.backend && { backend: error.backend }),
      ...(error.retryAfterSeconds !== undefined && {
        retry_after_seconds: error.retryAfterSeconds,
      }),
      ...(error.mayHaveHappened !== undefined && { may_have_happened: error.mayHaveHappened }),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: 'internal', message: `Unexpected error inside freesolo-mcp: ${message}` };
}
