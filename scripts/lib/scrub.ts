/**
 * Scrubber for captured API responses (PRD 13, "Fixtures").
 *
 * Fixtures are committed to a public repository, so before a response is written to
 * disk every identifier that points at a real account is replaced:
 *  - key-like strings and bearer tokens are removed
 *  - emails become user@example.com
 *  - UUIDs are mapped to stable fake UUIDs (the same real id always maps to the same
 *    fake id, so cross-references between fixtures still line up)
 *  - Flash run ids are mapped the same way
 *  - known identity strings (org name, org slug, user name) are replaced
 *  - signed URLs lose their query string
 *
 * The mapping lives in memory only. It is never written to disk.
 */

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const RUN_ID = /\bflash-\d{6,}-[0-9a-f]{6,}\b/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Shorter than the redaction pattern on purpose: key prefixes such as fslo_ab12 are scrubbed too.
const KEY_LIKE = /fslo_[A-Za-z0-9_-]+/g;
const BEARER = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SIGNED_URL =
  /(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*(?:signature|sig|token|x-amz-|x-goog-|expires|se=|sp=)[^\s"'<>]*/gi;
const LONG_SECRET_FIELD = /(secret|password|token|api[_-]?key|authorization|cookie|session)/i;

/** Ids that are public sample data in the Freesolo dashboard and safe to keep readable. */
const KEEP_UUIDS = new Set<string>();

export interface IdentityStrings {
  /** Exact strings to replace, longest first, with their replacement. */
  replacements: Array<[string, string]>;
}

export class Scrubber {
  private readonly uuids = new Map<string, string>();
  private readonly runIds = new Map<string, string>();
  private identity: Array<[RegExp, string]> = [];
  private readonly seen = new Set<string>();

  /** Register account-specific strings found in identity responses. */
  addIdentity(value: string | undefined | null, replacement: string): void {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 3) return;
    const seenKey = trimmed.toLowerCase();
    if (this.seen.has(seenKey)) return;
    this.seen.add(seenKey);
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    this.identity.push([new RegExp(escaped, 'gi'), replacement]);
    this.identity.sort((a, b) => b[0].source.length - a[0].source.length);
  }

  private fakeUuid(real: string): string {
    const key = real.toLowerCase();
    if (KEEP_UUIDS.has(key)) return key;
    let fake = this.uuids.get(key);
    if (!fake) {
      const n = (this.uuids.size + 1).toString(16).padStart(12, '0');
      fake = `00000000-0000-4000-8000-${n}`;
      this.uuids.set(key, fake);
    }
    return fake;
  }

  private fakeRunId(real: string): string {
    const key = real.toLowerCase();
    let fake = this.runIds.get(key);
    if (!fake) {
      const n = (this.runIds.size + 1).toString(16).padStart(8, '0');
      fake = `flash-1700000000-${n}`;
      this.runIds.set(key, fake);
    }
    return fake;
  }

  text(input: string): string {
    let out = input;
    out = out.replace(SIGNED_URL, '$1?[SCRUBBED_QUERY]');
    out = out.replace(KEY_LIKE, 'fslo_[SCRUBBED]');
    out = out.replace(JWT, '[SCRUBBED_JWT]');
    out = out.replace(BEARER, '$1 [SCRUBBED]');
    out = out.replace(EMAIL, 'user@example.com');
    for (const [pattern, replacement] of this.identity) out = out.replace(pattern, replacement);
    out = out.replace(UUID, (match) => this.fakeUuid(match));
    out = out.replace(RUN_ID, (match) => this.fakeRunId(match));
    return out;
  }

  value<T>(input: T): T {
    const walk = (node: unknown, key?: string): unknown => {
      if (typeof node === 'string') {
        if (key && LONG_SECRET_FIELD.test(key) && node.length >= 8) return '[SCRUBBED]';
        return this.text(node);
      }
      if (Array.isArray(node)) return node.map((item) => walk(item, key));
      if (node && typeof node === 'object') {
        return Object.fromEntries(
          Object.entries(node as Record<string, unknown>).map(([k, v]) => [
            this.text(k),
            walk(v, k),
          ]),
        );
      }
      return node;
    };
    return walk(input) as T;
  }

  /** How many distinct real ids were replaced. For the probe report. */
  get stats(): { uuids: number; runIds: number; identityStrings: number } {
    return {
      uuids: this.uuids.size,
      runIds: this.runIds.size,
      identityStrings: this.identity.length,
    };
  }
}

/** Final safety check run on every fixture before it is written. Returns the problems found. */
export function auditScrubbed(text: string): string[] {
  const problems: string[] = [];
  if (/fslo_(?!\[SCRUBBED\])/.test(text)) problems.push('key-like string');
  if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(text)) problems.push('JWT');
  const emails = text.match(EMAIL) ?? [];
  if (emails.some((email) => email.toLowerCase() !== 'user@example.com'))
    problems.push('email address');
  return problems;
}
