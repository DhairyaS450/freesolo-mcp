/**
 * Everything one tool call needs, built once per stdio process or once per HTTP request.
 *
 * Nothing in here is module-level state. The hosted server can serve several callers from
 * one process at the same time, so the key, the mode and the spend cap live on the context
 * and nowhere else.
 */

import { FlashClient } from './client/flash.js';
import { HttpClient, type UpstreamLog } from './client/http.js';
import { type JobScope, PlatformClient } from './client/platform.js';
import { ServeClient } from './client/serve.js';
import { type CoreConfig, USER_AGENT } from './config.js';
import { createStartGate, type StartGate } from './guardrails/gate.js';
import type { TokenSecret } from './guardrails/token.js';

/** One file that passed the upload rules (PRD 9.8). */
export interface UploadFile {
  /** The path as the caller gave it. */
  requestedPath: string;
  /** Absolute path after symlink resolution. */
  realPath: string;
  /** Path relative to the upload root, with forward slashes. */
  relativePath: string;
  /** File name sent to Freesolo. */
  name: string;
  size: number;
  mtimeMs: number;
}

/** Limits for one upload. Both come from the tool call that asked for it. */
export interface UploadOptions {
  /** Aborted when the client cancelled the tool call. The upload stops and throws. */
  signal?: AbortSignal;
  /**
   * The time by which the upload must be finished, in milliseconds since the Unix epoch.
   * All uploads of one tool call share one deadline, so the call answers before the client
   * gives up on it.
   */
  deadlineAtMs?: number;
}

/**
 * Local file access. Only the stdio server provides one, so the hosted server has no code
 * path that can read a file. Tools check `ctx.uploads` before offering a `files` input.
 */
export interface UploadsPort {
  /** The folder uploads must live under, for messages. */
  readonly root: string;
  /** Check paths against the upload rules. Reads metadata only. Throws a guardrail refusal on any problem. */
  validate(paths: readonly string[]): Promise<UploadFile[]>;
  /** Send one validated file to a signed upload URL. No Authorization header is sent. */
  upload(file: UploadFile, uploadUrl: string, options?: UploadOptions): Promise<void>;
}

/** Result of asking the rate limiter for one tool call. */
export type LimiterDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

/** One log line per tool call. Never contains arguments, results, bodies or the key. */
export interface ToolLog {
  event: 'tool';
  tool: string;
  outcome: 'ok' | 'error';
  errorKind?: string;
  durationMs: number;
}

export type LogEntry = ToolLog | ({ event: 'upstream' } & UpstreamLog);

export interface ToolContext {
  readonly config: CoreConfig;
  /** The caller's key. Held in memory for the life of the context only. */
  readonly apiKey?: string;
  readonly platform: PlatformClient;
  readonly flash: FlashClient;
  readonly serve: ServeClient;
  /** Secret for quote confirmation tokens. Random per stdio process, an env secret when hosted. */
  readonly secret: TokenSecret;
  /**
   * Remembers used quotes and runs one real start per key at a time. One per stdio process,
   * one per hosted instance. See guardrails/gate.ts.
   */
  readonly startGate: StartGate;
  readonly now: () => number;
  readonly uploads?: UploadsPort;
  /** Rate limiter for tool calls. Only the hosted server sets one. */
  readonly takeToolCall?: () => LimiterDecision;
  readonly log: (entry: LogEntry) => void;
  /** Job id to scope. Only the stdio server keeps one, for the life of the process (PRD 6.3). */
  readonly scopeCache?: Map<string, JobScope>;
  /** Problems found while reading configuration. Shown by `freesolo_whoami`. */
  readonly warnings: readonly string[];
}

export interface CreateContextOptions {
  config: CoreConfig;
  apiKey?: string;
  secret: TokenSecret;
  /**
   * The hosted server passes one gate that all of its requests share. When left out, the
   * context gets its own, which is right for the stdio server: it builds one context per process.
   */
  startGate?: StartGate;
  uploads?: UploadsPort;
  takeToolCall?: () => LimiterDecision;
  log?: (entry: LogEntry) => void;
  scopeCache?: Map<string, JobScope>;
  warnings?: readonly string[];
  /** Test seams. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function createContext(options: CreateContextOptions): ToolContext {
  const { config } = options;
  const apiKey = options.apiKey?.trim() || undefined;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? Date.now;
  const shared = {
    apiKey,
    userAgent: USER_AGENT,
    fetch: options.fetch,
    now,
    sleep: options.sleep,
    onUpstream: (entry: UpstreamLog) => log({ event: 'upstream', ...entry }),
  };
  return Object.freeze({
    config,
    apiKey,
    platform: new PlatformClient(
      new HttpClient({ ...shared, backend: 'platform', baseUrl: config.platformBaseUrl }),
    ),
    flash: new FlashClient(
      new HttpClient({ ...shared, backend: 'flash', baseUrl: config.flashBaseUrl }),
    ),
    serve: new ServeClient(
      new HttpClient({ ...shared, backend: 'serve', baseUrl: config.serveBaseUrl }),
    ),
    secret: options.secret,
    startGate: options.startGate ?? createStartGate(),
    now,
    uploads: options.uploads,
    takeToolCall: options.takeToolCall,
    log,
    scopeCache: options.scopeCache,
    warnings: options.warnings ?? [],
  });
}
