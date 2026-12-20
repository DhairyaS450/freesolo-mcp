/**
 * In-memory guard for real starts (PRD 9.3 and 9.5).
 *
 * A quote token is a signed statement, so by itself it can be shown twice. The gate
 * remembers which quotes were already used and lets only one real start per API key run at
 * a time. Within one gate two things follow:
 *
 *  1. One quote and one yes can send at most one real start.
 *  2. Two starts for the same key cannot both read "the free run is available" and then
 *     both send. The second one does its price check after the first one has finished.
 *
 * One gate lives in one place: a local server process has one for its whole life, and a
 * hosted instance has one. Both rules hold per process and per instance. They do not span
 * processes or instances, because those share no memory. A second local process with the
 * same key, a second hosted instance, or a start from the dashboard can take the free run
 * between the last price check and the start request. That job is then charged its list
 * price, and the user is told only after the start. A second instance also accepts the same
 * token until the first start's job shows in the job list. The start tool reads the job
 * list before it sends to narrow these gaps (see tools/jobs-write.ts), but it cannot close
 * them.
 *
 * The gate never holds an API key. Callers pass a quote id and a scope that are built from
 * hashes.
 */

/**
 * How long a used quote is remembered after its expiry. Covers a clock that is a little
 * off. A clock that jumps further and then back is covered by `sweptThroughMs` below.
 */
const KEEP_AFTER_EXPIRY_MS = 60_000;

/** Expired quotes are cleared at most this often, so a claim stays cheap. */
const SWEEP_EVERY_MS = 30_000;

/** Upper bound on remembered quotes. A quote lives ten minutes, so this is far above real use. */
export const MAX_REMEMBERED_QUOTES = 50_000;

export interface StartGate {
  /**
   * Mark a quote as used. Returns true the first time and false on every later call with
   * the same id. Synchronous on purpose: between the check and the mark nothing else runs.
   * Also returns false when the gate is full, because a start it cannot track must not run,
   * and for a quote that expires no later than one the gate has already forgotten.
   */
  claim(quoteId: string, expiresAtMs: number, nowMs: number): boolean;
  /** Run `task` alone within `scope`. Calls with the same scope run one after another, in order. */
  exclusive<T>(scope: string, task: () => Promise<T>): Promise<T>;
  /** Number of quotes remembered right now. For tests and health output. */
  readonly size: number;
}

export function createStartGate(): StartGate {
  const used = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();

  let nextSweepAtMs = Number.NEGATIVE_INFINITY;
  // The latest expiry of any quote the gate has forgotten. A token that expires no later
  // than this can only verify again because the clock went back, and it may be one that
  // was used, so it is never claimed.
  let sweptThroughMs = Number.NEGATIVE_INFINITY;

  function forgetExpired(nowMs: number, force: boolean): void {
    // A clock that went backwards must not stop the sweeps.
    const recent = nowMs < nextSweepAtMs && nowMs > nextSweepAtMs - 2 * SWEEP_EVERY_MS;
    if (recent && !force) return;
    nextSweepAtMs = nowMs + SWEEP_EVERY_MS;
    for (const [id, expiresAtMs] of used) {
      if (expiresAtMs + KEEP_AFTER_EXPIRY_MS <= nowMs) {
        used.delete(id);
        if (expiresAtMs > sweptThroughMs) sweptThroughMs = expiresAtMs;
      }
    }
  }

  return {
    claim(quoteId, expiresAtMs, nowMs) {
      if (used.has(quoteId)) return false;
      // When the gate is full, look for expired quotes before refusing.
      forgetExpired(nowMs, used.size >= MAX_REMEMBERED_QUOTES);
      if (expiresAtMs <= sweptThroughMs) return false;
      if (used.size >= MAX_REMEMBERED_QUOTES) return false;
      used.set(quoteId, expiresAtMs);
      return true;
    },

    async exclusive<T>(scope: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(scope) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      // `previous` and `mine` only ever resolve, so the chain cannot reject.
      const tail = previous.then(() => mine);
      tails.set(scope, tail);
      await previous;
      try {
        return await task();
      } finally {
        release();
        if (tails.get(scope) === tail) tails.delete(scope);
      }
    },

    get size() {
      return used.size;
    },
  };
}
