/**
 * In-memory token bucket rate limiter.
 *
 * This is best effort and per server instance. A serverless host can run several instances
 * and can restart any of them, and nothing shares these counters between instances. So a
 * caller can go over the limit. It slows down runaway loops. It is not a hard quota and it
 * does not protect money. The quote step and the spend cap in core do that.
 *
 * The maps hold only ids and counters. The ids are salted hashes made by the app,
 * never a key or an address.
 */

export type RateDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface TokenBucketOptions {
  /** Calls allowed per minute. This is also the size of a burst. */
  perMinute: number;
  /** Most ids kept at once. The id that was used longest ago is dropped first. */
  maxKeys?: number;
  now?: () => number;
}

interface Bucket {
  tokens: number;
  at: number;
}

const DEFAULT_MAX_KEYS = 10_000;

export class TokenBuckets {
  readonly perMinute: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: TokenBucketOptions) {
    if (!Number.isFinite(options.perMinute) || options.perMinute < 1) {
      throw new RangeError('perMinute must be 1 or more');
    }
    this.perMinute = Math.floor(options.perMinute);
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_KEYS));
    this.now = options.now ?? Date.now;
  }

  /** Number of ids tracked right now. */
  get size(): number {
    return this.buckets.size;
  }

  /** Take one call from the bucket for this id. The update is synchronous, so two requests cannot race it. */
  take(id: string): RateDecision {
    const time = this.now();
    const available = this.available(id, time);
    const ok = available >= 1;
    const tokens = ok ? available - 1 : available;
    this.store(id, tokens, time);

    if (ok) return { ok: true };
    // Seconds until one whole token is back. A bucket in debt (see `charge`) waits longer.
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil(((1 - tokens) * 60) / this.perMinute)),
    };
  }

  /**
   * Take one call for something that has already happened, even when the bucket is empty.
   * The bucket then goes below zero, so later calls wait longer. It never goes below minus
   * `perMinute`, which is one minute of refill.
   */
  charge(id: string): void {
    const time = this.now();
    this.store(id, Math.max(-this.perMinute, this.available(id, time) - 1), time);
  }

  /** Tokens in the bucket for this id at this time, after the refill since its last use. */
  private available(id: string, time: number): number {
    const previous = this.buckets.get(id);
    if (!previous) return this.perMinute;
    // A clock that jumps backwards must not hand out or take away tokens.
    const elapsed = Math.max(0, time - previous.at);
    return Math.min(this.perMinute, previous.tokens + (elapsed * this.perMinute) / 60_000);
  }

  private store(id: string, tokens: number, time: number): void {
    // Delete and insert again so the Map order is also the least-recently-used order.
    this.buckets.delete(id);
    this.buckets.set(id, { tokens, at: time });
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  /**
   * Put back one call that `take` handed out and that was not used. The bucket never holds
   * more than its limit. An id that is no longer tracked has a full bucket already, so
   * there is nothing to do for it.
   */
  give(id: string): void {
    const bucket = this.buckets.get(id);
    if (bucket) bucket.tokens = Math.min(this.perMinute, bucket.tokens + 1);
  }
}

/** A bounded set of ids. When it is full, the id that was added or seen longest ago is dropped. */
export class RecentIds {
  private readonly maxIds: number;
  private readonly ids = new Set<string>();

  constructor(maxIds: number = DEFAULT_MAX_KEYS) {
    this.maxIds = Math.max(1, Math.floor(maxIds));
  }

  /** Number of ids kept right now. */
  get size(): number {
    return this.ids.size;
  }

  /** True when the id is in the set. A hit also marks the id as just seen. */
  has(id: string): boolean {
    if (!this.ids.delete(id)) return false;
    this.ids.add(id);
    return true;
  }

  add(id: string): void {
    // Delete and insert again so the Set order is also the least-recently-seen order.
    this.ids.delete(id);
    this.ids.add(id);
    while (this.ids.size > this.maxIds) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }

  delete(id: string): void {
    this.ids.delete(id);
  }
}
