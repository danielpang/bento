/**
 * Token buckets keyed by grant or connection. A bucket is dropped only once
 * it has refilled to full: dropping it earlier resets the limit. The sweep
 * runs from `take`, so there is no timer.
 */

export interface TokenBucketOptions {
  /** Burst size, and the level a bucket refills to. */
  capacity: number;
  /** Tokens added per millisecond of idleness. */
  refillPerMs: number;
  /** How often the map is swept for buckets that have refilled. */
  sweepIntervalMs?: number;
  /** Injectable clock, so the tests do not sleep. */
  now?: () => number;
}

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private lastSweep: number;

  constructor(options: TokenBucketOptions) {
    this.capacity = options.capacity;
    this.refillPerMs = options.refillPerMs;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.lastSweep = this.now();
  }

  take(key: string): boolean {
    const now = this.now();
    if (now - this.lastSweep >= this.sweepIntervalMs) this.sweep(now);

    const existing = this.buckets.get(key);
    const tokens = existing
      ? Math.min(this.capacity, existing.tokens + (now - existing.at) * this.refillPerMs)
      : this.capacity;

    if (tokens < 1) {
      // Kept, not dropped: an empty bucket's state must survive to the next
      // request.
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }

  sweep(at = this.now()): void {
    this.lastSweep = at;
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (at - bucket.at) * this.refillPerMs >= this.capacity) {
        this.buckets.delete(key);
      }
    }
  }

  /** For the tests only. */
  get size(): number {
    return this.buckets.size;
  }
}
