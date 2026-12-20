/**
 * The hosted Streamable HTTP server as one web-standard function: Request in, Response out.
 * The same code runs on Vercel, on Cloudflare Workers and behind the local dev server.
 *
 * Rules this file keeps:
 *  - No file access and no Node built-ins. It imports only `@freesolo-mcp/core`, never
 *    `@freesolo-mcp/core/node`, so there is no code here that can read a file.
 *  - No `process.env`. Settings arrive as a plain object from the entry file.
 *  - No state that belongs to one caller outside a request. One process serves many callers
 *    at the same time. The key, the mode and the spend cap live on the per-request context.
 *    What outlives a request: rate limit counters keyed by salted hashes, the salted hashes
 *    of keys that Freesolo accepted, the start gate (hashes of used quotes), the server
 *    secrets, and a short cache of the public Flash health answer. None of it holds a key.
 *  - One JSON-RPC message per HTTP request. A batch is refused before the MCP handler runs.
 *  - Never a 401 and never a WWW-Authenticate header. In Claude those start an OAuth sign-in
 *    that this server cannot finish. A missing or rejected key is a normal MCP answer whose
 *    tool result has isError true. Core builds that answer.
 *  - The key is read from a header only and is forwarded only to the fixed Freesolo hosts
 *    that `configFromHeaders` sets. No request can supply an upstream address.
 */

import {
  bearerFromHeaders,
  buildServer,
  cleanEnvValue,
  configFromHeaders,
  containsKeyLikeString,
  createContext,
  createStartGate,
  HttpClient,
  type LogEntry,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROD_FLASH_URL,
  ROUTES,
  randomSecret,
  sha256Hex,
  type TokenSecret,
  USER_AGENT,
} from '@freesolo-mcp/core';
import { type AuthInfo, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { landingPage } from './landing.js';
import { type RateDecision, RecentIds, TokenBuckets } from './rate-limit.js';

/** Largest request body accepted, in bytes (1 MB). */
export const MAX_BODY_BYTES = 1_048_576;
/** Tool calls per minute per key when RATE_LIMIT_PER_MIN is not set. */
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;
/**
 * Keys that Freesolo rejects, per minute, for one client address. A rejected key is an
 * answer of 401 on any route, or of 403 on a route that only checks the key. This is also
 * the size of a burst. A key is not checked before it is used, so without this limit a
 * caller could send a new made-up key with every request and each one would reach Freesolo.
 * 20 leaves room for a person who is fixing a wrong key, and for a few such people behind
 * one address. A key that Freesolo accepts is never counted here.
 */
export const REJECTED_KEYS_PER_CLIENT_PER_MIN = 20;

/**
 * HTTP requests per minute to the MCP routes from one client address that carry a key this
 * instance has not seen Freesolo accept. Each new made-up key starts a new per-key count, and
 * a request that never reaches Freesolo (a tool list, a start with a forged token) costs
 * nothing in the rejected-key limit, so without this limit one address could send any number
 * of them. It is larger than the limit of 120 for requests with no key because many people
 * can share one outgoing address, for example the addresses that Claude.ai sends from, and
 * each of them sends a few requests before the first answer from Freesolo accepts the key.
 * Keys that Freesolo accepted are counted per key only.
 */
export const UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN = 600;

/**
 * Keys that Freesolo rejects, per minute, for one IPv6 /48 network. An IPv6 client counts as
 * its /64 (see `addressKey`). A client that holds a /56 or a /48, which tunnel brokers give
 * away and many home and server providers hand out, could still send each request from a new
 * /64 and get a full bucket every time. So a key that this instance has not seen accepted is
 * also counted for the /48 that holds the address, and a request needs a unit from both
 * buckets. 200 is ten times the limit for one /64, because one /48 can hold many customers of
 * one provider, and each of them should keep room to fix a wrong key.
 */
export const REJECTED_KEYS_PER_IPV6_48_PER_MIN = 200;

/**
 * Requests per minute with keys that this instance has not seen Freesolo accept, for one IPv6
 * /48 network. The reason is the one given for `REJECTED_KEYS_PER_IPV6_48_PER_MIN`, applied to
 * `UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN`. 3000 is five times the limit for one /64.
 */
export const UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN = 3000;

/** Freesolo routes whose only job is to check the key. A 403 there means the key is not valid. */
const KEY_CHECK_ROUTES: ReadonlySet<string> = new Set(['me', 'authVerify']);

const DEFAULT_HTTP_PER_KEY_PER_MIN = 600;
const DEFAULT_HTTP_PER_CLIENT_PER_MIN = 120;
const DEFAULT_MAX_TRACKED_KEYS = 10_000;
const DEFAULT_ALLOWED_ORIGINS = ['https://claude.ai', 'https://claude.com'];
const MIN_SECRET_BYTES = 16;
const KEY_TAG_LENGTH = 12;
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_OK_TTL_MS = 60_000;
const HEALTH_FAIL_TTL_MS = 15_000;
// This server never sends change events, and core tells clients so (listChanged false).
// A client that opens a listen stream anyway holds a serverless invocation open, so keep few.
const MAX_LISTEN_STREAMS = 16;

/** The only environment values the hosted server reads. */
export interface HostedEnv {
  /** Salt for the key hashes used in logs and rate limit buckets. 16 bytes or more. */
  KEY_HASH_SALT?: string;
  /** Secret for quote confirmation tokens. 16 bytes or more. */
  CONFIRMATION_SECRET?: string;
  /** Comma separated origins that browsers may call from, in place of claude.ai and claude.com. */
  MCP_ALLOWED_ORIGINS?: string;
  /** Tool calls per minute per key. Default 120. */
  RATE_LIMIT_PER_MIN?: string;
}

const ENV_NAMES = [
  'KEY_HASH_SALT',
  'CONFIRMATION_SECRET',
  'MCP_ALLOWED_ORIGINS',
  'RATE_LIMIT_PER_MIN',
] as const;

/**
 * Copy the four known settings out of a larger environment object and nothing else.
 * Entry files call this so that no other variable, such as a Freesolo key or a base URL
 * override, is ever read by the hosted server.
 */
export function pickEnv(source: Readonly<Record<string, string | undefined>>): HostedEnv {
  const env: HostedEnv = {};
  for (const name of ENV_NAMES) {
    const value = source[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

type UpstreamStatus = number | 'timeout' | 'network';

/**
 * One log line. Every field is a fixed word, a number, a route or tool name from this
 * code base, or a salted hash prefix. Never a body, a header, a query string, a tool
 * argument or the key.
 */
export type LogLine = { ts: string } & LogBody;

type LogBody =
  | {
      event: 'tool';
      tool: string;
      outcome: 'ok' | 'error';
      error_kind?: string;
      /** Status of the last Freesolo call made for this request, or null when there was none. */
      upstream_status: UpstreamStatus | null;
      duration_ms: number;
      /** First 12 characters of the salted key hash, or "none" when no key was sent. */
      key: string;
    }
  | {
      event: 'upstream';
      backend: string;
      route: string;
      method: string;
      status: UpstreamStatus;
      duration_ms: number;
      attempt: number;
      key: string;
    }
  | { event: 'http'; route: string; status: number; reason: string; key?: string }
  | { event: 'sdk_error'; name: string; reason: string };

export interface AppLimits {
  /** HTTP requests per minute for one key on the MCP routes. Default 600, or 5 times the tool limit when that is more. */
  httpPerKeyPerMin?: number;
  /** HTTP requests per minute for one client address when no key is sent. Default 120. */
  httpPerClientPerMin?: number;
  /** HTTP requests per minute for one client address with keys this instance has not seen accepted. Default 600. */
  unseenKeyHttpPerClientPerMin?: number;
  /** Keys rejected by Freesolo per minute for one client address. Default 20. */
  rejectedKeysPerClientPerMin?: number;
  /** Requests per minute for one IPv6 /48 network with keys this instance has not seen accepted. Default 3000. */
  unseenKeyHttpPer48PerMin?: number;
  /** Keys rejected by Freesolo per minute for one IPv6 /48 network. Default 200. */
  rejectedKeysPer48PerMin?: number;
  /** Most rate limit buckets kept in memory per limiter. Default 10,000. */
  maxTrackedKeys?: number;
}

export interface CreateAppOptions {
  /** Settings. Pass a plain object. This module never reads `process.env`. */
  env?: HostedEnv;
  /** Receives one object per log line. Default: `console.log` of the JSON text. */
  logger?: (line: LogLine) => void;
  /**
   * How to find the client address for the per-address limits. The default reads
   * `x-real-ip`, then the first entry of `x-forwarded-for`. Vercel overwrites both, so a
   * caller cannot forge them there. On a host that does not, pass a function that reads
   * the header that host sets. An IPv6 address is counted as its /64 network. The two limits
   * on keys that this instance has not seen accepted also count its /48 network.
   */
  clientAddress?: (request: Request) => string | undefined;
  limits?: AppLimits;
  /** Test seams. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface App {
  /** Serve one request. Never throws. */
  fetch(request: Request): Promise<Response>;
  /** Stop serving. Aborts requests that are still running. */
  close(): Promise<void>;
}

interface Settings {
  salt: string;
  saltEphemeral: boolean;
  secret: TokenSecret;
  secretEphemeral: boolean;
  /** Exact origins from MCP_ALLOWED_ORIGINS or the defaults. The server's own origin is added per request. */
  allowedOrigins: ReadonlySet<string>;
  rateLimitPerMin: number;
  /** Problems with the settings, for /health. Fixed text. No setting value is echoed. */
  warnings: string[];
  /** Problems a caller should know about, shown by freesolo_whoami. */
  callerWarnings: string[];
}

interface Caller {
  /** Rate limit bucket id: a salted hash of the key, or of the client address when there is no key. */
  bucket: string;
  /** What log lines show for this caller. */
  tag: string;
}

/** One bucket of one limiter. A request takes a unit from it. */
interface Slot {
  limiter: TokenBuckets;
  /** Bucket id: a salted hash. */
  id: string;
}

/**
 * Take one unit from every slot, or from none. When a slot is empty, the units already taken
 * from the slots before it are given back, and the answer of the empty slot is returned.
 */
function takeAll(slots: readonly Slot[]): RateDecision {
  for (const [index, slot] of slots.entries()) {
    const decision = slot.limiter.take(slot.id);
    if (!decision.ok) {
      for (const taken of slots.slice(0, index)) taken.limiter.give(taken.id);
      return decision;
    }
  }
  return { ok: true };
}

/**
 * The rejected-key account of one request that carries a key. `serveMcp` makes it, and the
 * tool context of the same request reports to it, so it travels as one object.
 *
 * The account covers the rejected-key buckets of the client address: the bucket of the address
 * itself, and for an IPv6 address also the bucket of its /48. Every step acts on all of them.
 * A request whose key this instance has not seen accepted holds one unit of each. A rejected
 * key spends them. An accepted key gives them back at once. Otherwise they come back only
 * when the exchange has ended and no tool run of this request is still going. The end of
 * `handler.fetch` alone is not enough: a 2025 client gets a stream that starts before the
 * tool has run, and a client that goes away early gets its answer while the tool is still
 * waiting for Freesolo. A tool run covers every Freesolo call the tool waits for. A rejection
 * that still comes later, from a call the tool did not wait for, is charged by `pay`, and a
 * bucket can go below zero for it. One request carries one key, so it pays once at most.
 */
class KeyCheck {
  /** True while this request holds one unit of each bucket. */
  held = false;
  /** True once a rejection was paid for. */
  private paid = false;
  /** True once the answer was sent in full or the client went away. */
  private ended = false;
  /** Tool runs of this request that started and did not finish yet. */
  private tools = 0;

  constructor(private readonly slots: readonly Slot[]) {}

  /** Take one unit of every bucket and hold it, or take none when one bucket is empty. */
  hold(): RateDecision {
    const decision = takeAll(this.slots);
    if (decision.ok) this.held = true;
    return decision;
  }

  /**
   * Freesolo rejected the key. The held units pay for it. Without them, a unit of each bucket
   * is charged now. A tool can ask several Freesolo routes at once, and each of them can
   * reject the key. It is still one key, so only the first rejection is paid.
   */
  pay(): void {
    if (this.paid) return;
    this.paid = true;
    if (this.held) this.held = false;
    else for (const slot of this.slots) slot.limiter.charge(slot.id);
  }

  /** Give the held units back now. */
  release(): void {
    if (!this.held) return;
    this.held = false;
    for (const slot of this.slots) slot.limiter.give(slot.id);
  }

  toolStarted(): void {
    this.tools += 1;
  }

  toolFinished(): void {
    this.tools = Math.max(0, this.tools - 1);
    this.settle();
  }

  /** The answer was sent in full, or the client went away. */
  end(): void {
    this.ended = true;
    this.settle();
  }

  private settle(): void {
    if (this.ended && this.tools === 0) this.release();
  }
}

interface FlashHealth {
  ok: boolean;
  version: string | null;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function randomHex(): string {
  let out = '';
  for (const byte of randomSecret()) out += byte.toString(16).padStart(2, '0');
  return out;
}

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** One allowlist entry as an exact origin. A bare host name means https. Returns undefined for anything else. */
function normalizeOrigin(entry: string): string | undefined {
  const text = entry.trim();
  if (text === '' || text.includes('*')) return undefined;
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (url.pathname !== '/' && url.pathname !== '') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function readSettings(env: HostedEnv): Settings {
  const warnings: string[] = [];
  const callerWarnings: string[] = [];

  const saltValue = cleanEnvValue(env.KEY_HASH_SALT);
  const saltEphemeral = saltValue === undefined || byteLength(saltValue) < MIN_SECRET_BYTES;
  if (saltEphemeral) {
    warnings.push(
      'KEY_HASH_SALT is missing or shorter than 16 bytes. A random salt is used for this server instance, so key hashes in logs do not match between instances or after a restart.',
    );
  }

  const secretValue = cleanEnvValue(env.CONFIRMATION_SECRET);
  const secretEphemeral = secretValue === undefined || byteLength(secretValue) < MIN_SECRET_BYTES;
  if (secretEphemeral) {
    warnings.push(
      'CONFIRMATION_SECRET is missing or shorter than 16 bytes. A random secret is used for this server instance, so a quote made on one instance may not confirm on another.',
    );
    callerWarnings.push(
      'This hosted server has no fixed confirmation secret. A quote may fail to confirm when the next request reaches a different server instance. If that happens, ask for a new quote.',
    );
  }

  let allowedOrigins = new Set(DEFAULT_ALLOWED_ORIGINS);
  const originsValue = cleanEnvValue(env.MCP_ALLOWED_ORIGINS);
  if (originsValue !== undefined) {
    allowedOrigins = new Set();
    let invalid = 0;
    for (const entry of originsValue.split(',')) {
      if (entry.trim() === '') continue;
      const origin = normalizeOrigin(entry);
      if (origin) allowedOrigins.add(origin);
      else invalid += 1;
    }
    if (invalid > 0) {
      warnings.push(
        `MCP_ALLOWED_ORIGINS has ${invalid} ${invalid === 1 ? 'entry that is' : 'entries that are'} not a plain origin such as https://example.com. ${invalid === 1 ? 'It was' : 'They were'} ignored.`,
      );
    }
  }

  let rateLimitPerMin = DEFAULT_RATE_LIMIT_PER_MIN;
  const rateValue = cleanEnvValue(env.RATE_LIMIT_PER_MIN);
  if (rateValue !== undefined) {
    const parsed = /^\d{1,6}$/.test(rateValue) ? Number(rateValue) : 0;
    if (parsed >= 1) rateLimitPerMin = parsed;
    else {
      warnings.push(
        `RATE_LIMIT_PER_MIN is not a whole number from 1 to 999999. Using ${DEFAULT_RATE_LIMIT_PER_MIN}.`,
      );
    }
  }

  return {
    salt: saltEphemeral ? randomHex() : (saltValue as string),
    saltEphemeral,
    secret: secretEphemeral ? randomSecret() : (secretValue as string),
    secretEphemeral,
    allowedOrigins,
    rateLimitPerMin,
    warnings,
    callerWarnings,
  };
}

/** The origin to show to users and to treat as "this server". A hosted deployment is always https. */
function publicOrigin(url: URL): string {
  return isLocalHostname(url.hostname) ? url.origin : `https://${url.host}`;
}

const KEY_PARAM_NAMES = new Set([
  'key',
  'apikey',
  'api_key',
  'api-key',
  'x-api-key',
  'token',
  'access_token',
  'auth',
  'authorization',
  'bearer',
  'secret',
]);

/** True when the query string carries something that looks like a credential. */
function hasKeyInQuery(url: URL): boolean {
  for (const [name, value] of url.searchParams) {
    if (KEY_PARAM_NAMES.has(name.toLowerCase())) return true;
    if (containsKeyLikeString(name) || containsKeyLikeString(value)) return true;
    if (/^\s*bearer\s/i.test(value)) return true;
  }
  return false;
}

/**
 * True when the path holds something that looks like a key: in a path segment, as in
 * /mcp/KEY or /KEY/mcp, or in a path parameter, as in /mcp;api_key=KEY. No route of this
 * server has such a path. Each %XX is decoded as one byte, up to three times, so an encoded
 * key is found too. Key characters are all ASCII, so this finds every key even when another
 * part of the path is not valid UTF-8.
 */
function hasKeyInPath(url: URL): boolean {
  let text = url.pathname;
  for (let round = 0; round < 3; round++) {
    if (containsKeyLikeString(text)) return true;
    const decoded = text.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === text) return false;
    text = decoded;
  }
  return containsKeyLikeString(text);
}

function defaultClientAddress(request: Request): string | undefined {
  const direct = request.headers.get('x-real-ip')?.trim();
  if (direct) return direct;
  return request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined;
}

/** The 16-bit groups of one side of an IPv6 address, or undefined when a group is not 1 to 4 hex digits. */
function hexGroups(part: string): number[] | undefined {
  if (part === '') return [];
  const groups: number[] = [];
  for (const group of part.split(':')) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}

/** The eight 16-bit groups of an IPv6 address in lower case, or undefined when the text is not one. */
function ipv6Groups(text: string): number[] | undefined {
  let head = text;
  const tail: number[] = [];
  // The last 32 bits can be written as an IPv4 address, as in ::ffff:192.0.2.1.
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(1, 5).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
    tail.push(a * 256 + b, c * 256 + d);
    head = text.slice(0, dotted.index);
    if (!head.endsWith('::')) {
      if (!head.endsWith(':')) return undefined;
      head = head.slice(0, -1);
    }
  }
  const halves = head.split('::');
  if (halves.length > 2) return undefined;
  const left = hexGroups(halves[0] ?? '');
  const right = halves.length === 2 ? hexGroups(halves[1] ?? '') : [];
  if (!left || !right) return undefined;
  const missing = 8 - tail.length - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right, ...tail];
}

/**
 * A client address as the limits read it. `groups` holds the eight groups of an IPv6 address
 * and is missing for anything else, also for an IPv4 address written in IPv6 form.
 */
function parseAddress(address: string): { key: string; groups?: number[] } {
  let text = address.trim().toLowerCase();
  const bracketed = /^\[([^\]]*)\](?::\d{1,5})?$/.exec(text);
  if (bracketed) text = bracketed[1] ?? '';
  const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(text);
  if (ipv4WithPort) return { key: ipv4WithPort[1] ?? text };
  if (!text.includes(':')) return { key: text };
  // A zone, as in fe80::1%eth0, names a local network interface. It is not part of the address.
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  const groups = ipv6Groups(text);
  if (!groups) return { key: text };
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return { key: `${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}` };
  }
  return { key: `${hexPrefix(groups, 4)}::/64`, groups };
}

/** The first `count` groups of an IPv6 address, in hex without leading zeros, joined by colons. */
function hexPrefix(groups: readonly number[], count: number): string {
  return groups
    .slice(0, count)
    .map((group) => group.toString(16))
    .join(':');
}

/**
 * The part of a client address that the per-address limits count. One IPv6 client usually
 * has a whole /64 network and can send each request from a new address in it, so an IPv6
 * address counts as its /64: the first four groups. An IPv4 address written in IPv6 form
 * (::ffff:192.0.2.1) counts as the IPv4 address. A port is dropped. Any other text is used
 * as it is. The two limits on keys that this instance has not seen accepted also count the
 * /48 of an IPv6 address, see `addressKeys`.
 */
export function addressKey(address: string): string {
  return parseAddress(address).key;
}

/**
 * The parts of a client address that the two limits on keys not seen accepted count: first
 * the result of `addressKey`, then, for an IPv6 address only, its /48 network (the first
 * three groups). A client that holds a /56 or a /48 can send each request from a new /64, so
 * the /64 alone does not hold such a client back. Any other address gives one part.
 */
export function addressKeys(address: string): string[] {
  const { key, groups } = parseAddress(address);
  return groups ? [key, `${hexPrefix(groups, 3)}::/48`] : [key];
}

function defaultLogger(line: LogLine): void {
  console.log(JSON.stringify(line));
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/** A JSON-RPC error with no id. MCP clients can show its message. */
function rpcError(
  status: number,
  message: string,
  headers: Record<string, string> = {},
  code = -32000,
): Response {
  return jsonResponse(status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

/** JSON-RPC "Invalid Request". */
const INVALID_REQUEST = -32600;

/**
 * Read a request body into memory, up to `limit` bytes. The body is read once, here. The MCP
 * handler then gets a new Request built from these bytes.
 */
async function readBody(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | 'too_large' | 'unreadable'> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body !== null) {
    try {
      const reader = request.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          // Stop reading. The rest of the body is not needed for the 413 answer.
          void reader.cancel().catch(() => undefined);
          return 'too_large';
        }
        chunks.push(value);
      }
    } catch {
      return 'unreadable';
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * True when the body is a JSON array at the top level, which is how JSON-RPC writes a batch.
 * It looks at the first byte after an optional UTF-8 byte order mark and JSON white space.
 * The MCP library decodes the body as UTF-8 and parses it as JSON, so every body that it
 * would read as an array starts this way.
 */
function startsWithArray(body: Uint8Array): boolean {
  let index = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0;
  while (
    body[index] === 0x20 ||
    body[index] === 0x09 ||
    body[index] === 0x0a ||
    body[index] === 0x0d
  ) {
    index += 1;
  }
  return body[index] === 0x5b;
}

const LANDING_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Set the security headers and remove the ones this server must never send. The body is
 * passed through untouched, so a streamed answer stays a stream.
 */
function finalize(response: Response, kind: 'page' | 'api'): Response {
  const headers = new Headers(response.headers);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith('access-control-')) headers.delete(name);
  }
  headers.delete('www-authenticate');
  headers.delete('set-cookie');
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-frame-options', 'DENY');
  headers.set('strict-transport-security', 'max-age=63072000');
  if (kind === 'page') {
    headers.set('content-security-policy', LANDING_CSP);
  } else {
    headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    headers.set('x-robots-tag', 'noindex');
  }
  return new Response(response.body, { status: response.status, headers });
}

function callerFromAuth(authInfo: AuthInfo | undefined): Caller | undefined {
  const bucket = authInfo?.extra?.bucket;
  const tag = authInfo?.extra?.tag;
  return typeof bucket === 'string' && typeof tag === 'string' ? { bucket, tag } : undefined;
}

/** The same object that `serveMcp` put in, not a copy: the tool context reports to it. */
function keyCheckFromAuth(authInfo: AuthInfo | undefined): KeyCheck | undefined {
  const check = authInfo?.extra?.keyCheck;
  return check instanceof KeyCheck ? check : undefined;
}

/** The JSON-RPC method named in a request body, or undefined when there is none. */
function messageMethod(body: Uint8Array): string | undefined {
  try {
    const message: unknown = JSON.parse(new TextDecoder().decode(body));
    if (message === null || typeof message !== 'object') return undefined;
    const { method } = message as { method?: unknown };
    return typeof method === 'string' ? method : undefined;
  } catch {
    return undefined;
  }
}

function isEventStream(response: Response): boolean {
  const type = response.headers.get('content-type') ?? '';
  return type.split(';')[0]?.trim().toLowerCase() === 'text/event-stream';
}

/**
 * The same response with a body that calls `onEnd` once, when the body was read to the end,
 * failed, or was cancelled by the client.
 */
function watchEnd(response: Response, onEnd: () => void): Response {
  const body = response.body;
  if (body === null) {
    onEnd();
    return response;
  }
  const reader = body.getReader();
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    onEnd();
  };
  const watched = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel: async (reason) => {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(watched, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** True when a request on this route carries the key, so its answer says something about the key. */
function routeSendsKey(name: string): boolean {
  const routes: Readonly<Record<string, { readonly auth: boolean } | undefined>> = ROUTES;
  return Object.hasOwn(routes, name) && routes[name]?.auth === true;
}

/** A short fixed label for an SDK error. The message itself can quote request data, so it is never logged. */
function sdkErrorReason(error: Error): string {
  const match = /^Rejected [^()]{0,80}\(([a-z][a-z0-9-]{1,60})\):/.exec(error.message);
  return match?.[1] ?? 'other';
}

export function createApp(options: CreateAppOptions = {}): App {
  const now = options.now ?? Date.now;
  const settings = readSettings(options.env ?? {});
  const limits = options.limits ?? {};
  const maxKeys = limits.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS;
  const readClientAddress = options.clientAddress ?? defaultClientAddress;
  const sink = options.logger ?? defaultLogger;

  // One gate for the whole app instance. Every request gets its own context, and a gate per
  // context would forget a used quote as soon as the request ends. With one shared gate a
  // quote starts at most one job on this instance, and starts for one key run one at a time.
  const startGate = createStartGate();

  // Seven limiters. All are best effort and per server instance (see rate-limit.ts).
  // Tool calls are counted inside core's tool runner through `takeToolCall`.
  const toolLimiter = new TokenBuckets({ perMinute: settings.rateLimitPerMin, maxKeys, now });
  // Two coarse limits on HTTP requests to the MCP routes. Requests with a key are counted per
  // key, because many Claude users share the same outgoing addresses. Requests with no key
  // are counted per client address.
  const keyHttpLimiter = new TokenBuckets({
    perMinute:
      limits.httpPerKeyPerMin ??
      Math.max(DEFAULT_HTTP_PER_KEY_PER_MIN, settings.rateLimitPerMin * 5),
    maxKeys,
    now,
  });
  const clientHttpLimiter = new TokenBuckets({
    perMinute: limits.httpPerClientPerMin ?? DEFAULT_HTTP_PER_CLIENT_PER_MIN,
    maxKeys,
    now,
  });
  // The per-key limits do nothing against a caller who sends a new made-up key each time:
  // every new key starts with full buckets. So each rejected key is charged to the client
  // address that sent it. A request with a key that this instance has not seen accepted takes
  // one unit from the address bucket before the MCP handler runs, and holds it until Freesolo
  // has answered for the key or the request is over (see KeyCheck). That also bounds how many
  // such requests one address can have in flight. A rejection that comes after the unit went
  // back is charged anyway, and the bucket can go below zero for it.
  const rejectedKeyLimiter = new TokenBuckets({
    perMinute: limits.rejectedKeysPerClientPerMin ?? REJECTED_KEYS_PER_CLIENT_PER_MIN,
    maxKeys,
    now,
  });
  // Every request with a key that this instance has not seen accepted, also the ones that
  // never reach Freesolo, counted per client address. See UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN.
  const unseenKeyHttpLimiter = new TokenBuckets({
    perMinute: limits.unseenKeyHttpPerClientPerMin ?? UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN,
    maxKeys,
    now,
  });
  // The same two limits for the /48 of an IPv6 address, with larger buckets. A request with an
  // IPv6 address needs a unit from the bucket of its /64 and from the bucket of its /48. See
  // REJECTED_KEYS_PER_IPV6_48_PER_MIN and UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN.
  const rejectedKeyNetworkLimiter = new TokenBuckets({
    perMinute: limits.rejectedKeysPer48PerMin ?? REJECTED_KEYS_PER_IPV6_48_PER_MIN,
    maxKeys,
    now,
  });
  const unseenKeyHttpNetworkLimiter = new TokenBuckets({
    perMinute: limits.unseenKeyHttpPer48PerMin ?? UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN,
    maxKeys,
    now,
  });
  // Salted hashes of keys that Freesolo accepted. These requests are counted per key only,
  // so people who share an outgoing address with a misbehaving client are not held back.
  const acceptedKeys = new RecentIds(maxKeys);

  /** Called for every answer from Freesolo to a request that carried a key. */
  function noteKeyAnswer(keyBucket: string, check: KeyCheck, entry: LogEntry): void {
    if (entry.event !== 'upstream' || !routeSendsKey(entry.route)) return;
    const { status } = entry;
    if (status === 401 || (status === 403 && KEY_CHECK_ROUTES.has(entry.route))) {
      // Freesolo rejected the key.
      acceptedKeys.delete(keyBucket);
      check.pay();
    } else if (status === 403) {
      // A 403 from any other route is about the resource, for example an environment outside
      // the caller's namespace. It says nothing against a key that Freesolo accepted. A key
      // that this instance has not seen accepted still pays, so a made-up key cannot use such
      // a route to get past the limit.
      if (!acceptedKeys.has(keyBucket)) check.pay();
    } else if (typeof status === 'number' && status >= 200 && status < 300) {
      acceptedKeys.add(keyBucket);
      check.release();
    }
  }

  function emit(body: LogBody): void {
    try {
      sink({ ts: new Date(now()).toISOString(), ...body });
    } catch {
      // A broken log sink must not break a request.
    }
  }

  const hash = (kind: 'key' | 'client', value: string): Promise<string> =>
    sha256Hex(`freesolo-mcp:${kind}:${settings.salt}:${value}`);

  async function keyCaller(key: string): Promise<Caller> {
    const digest = await hash('key', key);
    return { bucket: `k:${digest}`, tag: digest.slice(0, KEY_TAG_LENGTH) };
  }

  /**
   * Bucket ids of the client address. `client` is the address itself, and an IPv6 address
   * counts as its /64 there (see `addressKey`). `network` is the /48 of an IPv6 address and is
   * missing for any other address (see `addressKeys`). Requests whose address cannot be read
   * share one bucket.
   */
  async function addressIds(
    request: Request | undefined,
  ): Promise<{ client: string; network?: string }> {
    const address = (request && readClientAddress(request)?.slice(0, 100)) || 'unknown';
    const [client = address, network] = addressKeys(address);
    return {
      client: `c:${await hash('client', client)}`,
      ...(network !== undefined && { network: `n:${await hash('client', network)}` }),
    };
  }

  async function addressBucket(request: Request | undefined): Promise<string> {
    return (await addressIds(request)).client;
  }

  /**
   * The slots of one address in a pair of limiters: the bucket of the address in the first,
   * and for an IPv6 address also the bucket of its /48 in the second.
   */
  function addressSlots(
    ids: { client: string; network?: string },
    clientLimiter: TokenBuckets,
    networkLimiter: TokenBuckets,
  ): Slot[] {
    const slots: Slot[] = [{ limiter: clientLimiter, id: ids.client }];
    if (ids.network !== undefined) slots.push({ limiter: networkLimiter, id: ids.network });
    return slots;
  }

  /** A new rejected-key account for a request from this address. It holds nothing yet. */
  function keyCheckFor(ids: { client: string; network?: string }): KeyCheck {
    return new KeyCheck(addressSlots(ids, rejectedKeyLimiter, rejectedKeyNetworkLimiter));
  }

  async function anonymousCaller(request: Request | undefined): Promise<Caller> {
    return { bucket: await addressBucket(request), tag: 'none' };
  }

  function makeHandler(forceReadOnly: boolean): McpHttpHandler {
    return createMcpHandler(
      // Runs once per HTTP request. Everything about the caller is built here and dropped
      // when the request ends.
      async ({ authInfo, requestInfo }) => {
        const caller =
          callerFromAuth(authInfo) ??
          (authInfo ? await keyCaller(authInfo.token) : await anonymousCaller(requestInfo));
        // Only a request that carries a key can have its key rejected. `serveMcp` always
        // passes the account. Without one, rejections are still charged to the address.
        const keyCheck: KeyCheck | undefined = authInfo
          ? (keyCheckFromAuth(authInfo) ?? keyCheckFor(await addressIds(requestInfo)))
          : undefined;
        // Without the request there are no headers to read a mode from. Fail closed to read-only.
        const { config, warnings } = configFromHeaders(requestInfo?.headers ?? new Headers(), {
          forceReadOnly: forceReadOnly || requestInfo === undefined,
        });
        let lastUpstream: UpstreamStatus | null = null;
        const log = (entry: LogEntry): void => {
          if (entry.event === 'upstream') {
            lastUpstream = entry.status;
            if (keyCheck) noteKeyAnswer(caller.bucket, keyCheck, entry);
            emit({
              event: 'upstream',
              backend: entry.backend,
              route: entry.route,
              method: entry.method,
              status: entry.status,
              duration_ms: entry.durationMs,
              attempt: entry.attempt,
              key: caller.tag,
            });
            return;
          }
          try {
            emit({
              event: 'tool',
              tool: entry.tool,
              outcome: entry.outcome,
              ...(entry.errorKind !== undefined && { error_kind: entry.errorKind }),
              upstream_status: lastUpstream,
              duration_ms: entry.durationMs,
              key: caller.tag,
            });
          } finally {
            // Core writes this line once at the end of every tool run, after every Freesolo
            // call the tool waited for has been answered and logged.
            keyCheck?.toolFinished();
          }
        };
        // No `uploads` and no `scopeCache`: the hosted server reads no files and keeps
        // nothing about a caller between requests. The start gate is the one shared part.
        const ctx = createContext({
          config,
          apiKey: authInfo?.token,
          secret: settings.secret,
          startGate,
          takeToolCall: () => {
            // Core asks for this first in every tool run, before the tool sends anything, and
            // ends every run with one tool log line.
            keyCheck?.toolStarted();
            return toolLimiter.take(caller.bucket);
          },
          log,
          warnings: [...warnings, ...settings.callerWarnings],
          fetch: options.fetch,
          now,
          sleep: options.sleep,
        });
        return buildServer(ctx);
      },
      {
        legacy: 'stateless',
        responseMode: 'json',
        maxRequestBodySize: MAX_BODY_BYTES,
        maxSubscriptions: MAX_LISTEN_STREAMS,
        // The SDK logs to the console by default. Give it a sink with no methods so nothing is written.
        logger: {},
        onerror: (error) => {
          emit({
            event: 'sdk_error',
            name: /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : 'Error',
            reason: sdkErrorReason(error),
          });
        },
      },
    );
  }

  const standardHandler = makeHandler(false);
  const readOnlyHandler = makeHandler(true);

  // The Flash health answer is public and the same for every caller, so it may be cached.
  let healthCache: { at: number; value: FlashHealth } | undefined;
  let healthInFlight: Promise<FlashHealth> | undefined;

  async function probeFlash(): Promise<FlashHealth> {
    try {
      // No key is passed, and the health route is public, so no Authorization header is sent.
      const http = new HttpClient({
        backend: 'flash',
        baseUrl: PROD_FLASH_URL,
        userAgent: USER_AGENT,
        fetch: options.fetch,
        now,
        sleep: options.sleep,
        maxGetRetries: 0,
        onUpstream: (entry) =>
          emit({
            event: 'upstream',
            backend: entry.backend,
            route: entry.route,
            method: entry.method,
            status: entry.status,
            duration_ms: entry.durationMs,
            attempt: entry.attempt,
            key: 'none',
          }),
      });
      const { data } = await http.request(ROUTES.health, { timeoutMs: HEALTH_TIMEOUT_MS });
      const record =
        data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      const version =
        typeof record.version === 'string' &&
        /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/.test(record.version)
          ? record.version
          : null;
      return { ok: record.ok !== false, version };
    } catch {
      // No detail is returned. /health only says that Flash did not answer.
      return { ok: false, version: null };
    }
  }

  function flashHealth(): Promise<FlashHealth> {
    if (healthCache) {
      const ttl = healthCache.value.ok ? HEALTH_OK_TTL_MS : HEALTH_FAIL_TTL_MS;
      const age = now() - healthCache.at;
      if (age >= 0 && age < ttl) return Promise.resolve(healthCache.value);
    }
    healthInFlight ??= probeFlash()
      .then((value) => {
        healthCache = { at: now(), value };
        return value;
      })
      .finally(() => {
        healthInFlight = undefined;
      });
    return healthInFlight;
  }

  async function healthResponse(): Promise<Response> {
    const flash = await flashHealth();
    return jsonResponse(200, {
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      // False when Flash did not answer or reported a problem. This server itself is up either way.
      ok: flash.ok,
      flash,
      // "ephemeral" means a random value made by this server instance. With an ephemeral
      // confirmation secret, a quote made on one instance may not verify on another.
      confirmation_secret: settings.secretEphemeral ? 'ephemeral' : 'configured',
      key_hash_salt: settings.saltEphemeral ? 'ephemeral' : 'configured',
      rate_limit_per_min: settings.rateLimitPerMin,
      warnings: settings.warnings,
    });
  }

  function originAllowed(request: Request, url: URL): boolean {
    const header = request.headers.get('origin');
    // No Origin header: not a browser. MCP clients that run on a server send none.
    if (header === null || header.trim() === '') return true;
    let origin: string;
    try {
      origin = new URL(header.trim()).origin;
    } catch {
      return false;
    }
    // The literal "null" origin and other opaque origins do not parse to a usable origin.
    if (origin === 'null') return false;
    return (
      origin === url.origin || origin === publicOrigin(url) || settings.allowedOrigins.has(origin)
    );
  }

  async function serveMcp(
    request: Request,
    url: URL,
    route: '/mcp' | '/mcp/readonly',
  ): Promise<Response> {
    if (request.method.toUpperCase() !== 'POST') {
      return rpcError(405, 'Method not allowed. This endpoint accepts POST only.', {
        allow: 'POST',
      });
    }
    if (!originAllowed(request, url)) {
      emit({ event: 'http', route, status: 403, reason: 'origin_not_allowed' });
      return rpcError(403, 'This Origin is not allowed to call this server.');
    }
    // A declared size over the limit is refused before anything is read. A body that
    // arrives without a declared size is measured further down, while it is read.
    if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
      emit({ event: 'http', route, status: 413, reason: 'body_too_large' });
      return rpcError(
        413,
        `Payload too large. The request body must not exceed ${MAX_BODY_BYTES} bytes.`,
      );
    }

    const key = bearerFromHeaders(request.headers);
    const caller = key ? await keyCaller(key) : await anonymousCaller(request);
    const flood = (key ? keyHttpLimiter : clientHttpLimiter).take(caller.bucket);
    if (!flood.ok) {
      emit({ event: 'http', route, status: 429, reason: 'http_rate_limited', key: caller.tag });
      return rpcError(429, `Too many requests. Try again in ${flood.retryAfterSeconds} seconds.`, {
        'retry-after': String(flood.retryAfterSeconds),
      });
    }

    // A key that this instance has not seen accepted may be made up. Take one unit from the
    // rejected-key buckets of the client address before anything is sent to Freesolo with it.
    let keyCheck: KeyCheck | undefined;
    if (key) {
      const address = await addressIds(request);
      keyCheck = keyCheckFor(address);
      if (!acceptedKeys.has(caller.bucket)) {
        const allowance = keyCheck.hold();
        if (!allowance.ok) {
          emit({
            event: 'http',
            route,
            status: 429,
            reason: 'rejected_keys_rate_limited',
            key: caller.tag,
          });
          // A working key also lands here when many requests with it are in flight before
          // Freesolo has accepted it, so the text does not say that the key was rejected.
          return rpcError(
            429,
            'Too many requests from this address with API keys that this server has not seen ' +
              'Freesolo accept yet. Some of them may have been rejected. ' +
              `Please try again in ${allowance.retryAfterSeconds} seconds.`,
            { 'retry-after': String(allowance.retryAfterSeconds) },
          );
        }
        // The per-key HTTP limit above does nothing against a new made-up key with every
        // request, and a request that never reaches Freesolo costs nothing in the rejected-key
        // limit. So these requests are also counted per client address.
        const unseen = takeAll(
          addressSlots(address, unseenKeyHttpLimiter, unseenKeyHttpNetworkLimiter),
        );
        if (!unseen.ok) {
          keyCheck.end();
          emit({
            event: 'http',
            route,
            status: 429,
            reason: 'unseen_keys_rate_limited',
            key: caller.tag,
          });
          return rpcError(
            429,
            `Too many requests from this address. Try again in ${unseen.retryAfterSeconds} seconds.`,
            { 'retry-after': String(unseen.retryAfterSeconds) },
          );
        }
      }
    }

    // True once the response body watches for the end of the exchange itself.
    let watched = false;
    try {
      // Read the body once, within the size limit. This is where a body that arrives
      // without a declared size is measured.
      const body = await readBody(request, MAX_BODY_BYTES);
      if (body === 'too_large') {
        emit({ event: 'http', route, status: 413, reason: 'body_too_large' });
        return rpcError(
          413,
          `Payload too large. The request body must not exceed ${MAX_BODY_BYTES} bytes.`,
        );
      }
      if (body === 'unreadable') {
        emit({ event: 'http', route, status: 400, reason: 'body_unreadable' });
        return rpcError(400, 'The request body could not be read.');
      }
      // One HTTP request is one message. A batch would run up to 100 tool calls for one
      // charge to the HTTP limit, and several starts in one request.
      if (startsWithArray(body)) {
        emit({ event: 'http', route, status: 400, reason: 'batch_not_supported' });
        return rpcError(
          400,
          'JSON-RPC batches are not supported. Send one request at a time. ' +
            'The request body must be one JSON object, not an array.',
          {},
          INVALID_REQUEST,
        );
      }

      const handler = route === '/mcp/readonly' ? readOnlyHandler : standardHandler;
      // The body was read above, so the handler gets a new request with the same bytes.
      const forwarded = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body,
        signal: request.signal,
      });
      // The key travels only inside `authInfo.token`, in memory, for this one request.
      const response = await handler.fetch(
        forwarded,
        key
          ? {
              authInfo: {
                token: key,
                clientId: 'freesolo-api-key',
                scopes: [],
                extra: { bucket: caller.bucket, tag: caller.tag, keyCheck },
              },
            }
          : undefined,
      );
      if (response.status === 401) {
        // Nothing in this server asks for a 401. If one ever appears, do not pass it on:
        // Claude would start an OAuth sign-in that cannot succeed.
        emit({ event: 'http', route, status: 500, reason: 'blocked_401', key: caller.tag });
        await response.body?.cancel().catch(() => undefined);
        return rpcError(500, 'Internal server error.');
      }
      // A stream (the answer to a 2025 client) can start before the tool has run. The
      // exchange ends when the stream does: read to the end, failed, or cancelled. Only a
      // tool call can reach Freesolo. Other streams, such as a listen stream that stays open
      // for minutes, do not keep the unit.
      if (keyCheck?.held && isEventStream(response) && messageMethod(body) === 'tools/call') {
        const check = keyCheck;
        watched = true;
        return watchEnd(response, () => check.end());
      }
      return response;
    } finally {
      // The answer is complete, or there is none. A unit this request still holds goes back
      // once no tool run of the request is still going (see KeyCheck).
      if (!watched) keyCheck?.end();
    }
  }

  /** The answer to a URL whose query string or path holds something that looks like a key. */
  function keyInUrl(path: string, method: string): Response {
    const mcp = path === '/mcp' || path === '/mcp/readonly';
    // The log names one of the known routes or "other", never the path that was sent.
    const known = mcp || path === '/' || path === '/health';
    emit({ event: 'http', route: known ? path : 'other', status: 400, reason: 'key_in_url' });
    const message =
      'Do not put the API key in the URL. Send it in a header: "Authorization: Bearer <key>". ' +
      'URLs end up in logs and browser history, so delete this key at https://gym.freesolo.co and create a new one.';
    // MCP clients can show a JSON-RPC error. The other paths answer in their own JSON form.
    const response = mcp
      ? rpcError(400, message)
      : jsonResponse(400, { error: 'key_in_url', message });
    return method === 'HEAD'
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();
    const isRead = method === 'GET' || method === 'HEAD';

    // On every path and for every method. The key may be real, and the answer says to replace it.
    // A key in the path, as in /mcp/KEY, gets the same answer. Its route is logged as "other".
    if (hasKeyInQuery(url) || hasKeyInPath(url)) return finalize(keyInUrl(path, method), 'api');

    // The MCP handler answers on every path, so the route is decided here, before it is called.
    if (path === '/mcp' || path === '/mcp/readonly') {
      return finalize(await serveMcp(request, url, path), 'api');
    }
    if (path === '/') {
      if (!isRead)
        return finalize(
          jsonResponse(405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' }),
          'api',
        );
      const html = landingPage({
        origin: publicOrigin(url),
        rateLimitPerMin: settings.rateLimitPerMin,
        rejectedKeysPerMin: rejectedKeyLimiter.perMinute,
        unseenKeyRequestsPerMin: unseenKeyHttpLimiter.perMinute,
        rejectedKeysPer48PerMin: rejectedKeyNetworkLimiter.perMinute,
        unseenKeyRequestsPer48PerMin: unseenKeyHttpNetworkLimiter.perMinute,
      });
      return finalize(
        new Response(method === 'HEAD' ? null : html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        'page',
      );
    }
    if (path === '/health') {
      if (!isRead)
        return finalize(
          jsonResponse(405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' }),
          'api',
        );
      const response = await healthResponse();
      if (method !== 'HEAD') return finalize(response, 'api');
      return finalize(
        new Response(null, { status: response.status, headers: response.headers }),
        'api',
      );
    }
    return finalize(
      jsonResponse(404, {
        error: 'not_found',
        message: 'Nothing here. The MCP endpoint is POST /mcp.',
      }),
      'api',
    );
  }

  return {
    fetch: async (request: Request): Promise<Response> => {
      try {
        return await route(request);
      } catch {
        // The error is not logged: its message could quote request data.
        emit({ event: 'http', route: 'unknown', status: 500, reason: 'internal_error' });
        return finalize(rpcError(500, 'Internal server error.'), 'api');
      }
    },
    close: async (): Promise<void> => {
      await Promise.all([standardHandler.close(), readOnlyHandler.close()]);
    },
  };
}
