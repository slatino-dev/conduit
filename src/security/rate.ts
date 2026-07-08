/**
 * [SECURITY/Opus] — pure rate-limiting primitives (clock-injected, no I/O).
 *
 * These are deliberately transport- and platform-agnostic so they are unit-tested
 * deterministically with a fake clock, and the Durable Object (the coordination point)
 * merely holds instances of them. No timers, no storage, no randomness.
 */

/**
 * A token bucket for the GLOBAL SEC fair-access budget (ARCHITECTURE invariant #1).
 * Capacity = burst; refillPerSec = the sustained ≤10 req/s ceiling. One authoritative
 * instance lives in the coordinator DO so the rate is honored across every isolate/colo.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = now();
  }

  private refill(): void {
    const t = this.now();
    const elapsedSec = Math.max(0, t - this.lastRefillMs) / 1000;
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
      this.lastRefillMs = t;
    }
  }

  /**
   * Take one token if available. `retryAfterSeconds` is 0 when allowed; when denied it is
   * the whole seconds until the next token (capped at 60, and 60 when refill is disabled).
   */
  tryAcquire(): { ok: boolean; retryAfterSeconds: number } {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true, retryAfterSeconds: 0 };
    }
    const deficit = 1 - this.tokens;
    const seconds = this.refillPerSec > 0 ? deficit / this.refillPerSec : Number.POSITIVE_INFINITY;
    const retry = Number.isFinite(seconds) ? Math.min(60, Math.max(1, Math.ceil(seconds))) : 60;
    return { ok: false, retryAfterSeconds: retry };
  }
}

/** Outcome of an inbound rate-limit decision — carries IETF RateLimit-* header values. */
export interface RateDecision {
  ok: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window frees up (RateLimit-Reset). */
  resetSeconds: number;
  /** Retry-After seconds; 0 when allowed. */
  retryAfterSeconds: number;
}

/**
 * An exact sliding-window log for INBOUND per-caller abuse control (ARCHITECTURE
 * "Inbound abuse control"). Memory is bounded by `limit` timestamps per caller. Exact
 * (not fixed-window) so it has no window-boundary burst; simple enough to reason about
 * on a keyless endpoint where correctness beats cleverness.
 */
export class SlidingWindowLog {
  private hits: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True when this caller has no live hits — used by the DO to evict idle entries. */
  isIdle(now: number): boolean {
    return this.hits.length === 0 || this.hits[this.hits.length - 1]! <= now - this.windowMs;
  }

  hit(now: number): RateDecision {
    const cutoff = now - this.windowMs;
    while (this.hits.length > 0 && this.hits[0]! <= cutoff) this.hits.shift();

    if (this.hits.length >= this.limit) {
      const oldest = this.hits[0]!;
      const retryMs = Math.max(0, oldest + this.windowMs - now);
      const retrySec = Math.max(1, Math.ceil(retryMs / 1000));
      return {
        ok: false,
        limit: this.limit,
        remaining: 0,
        resetSeconds: retrySec,
        retryAfterSeconds: retrySec,
      };
    }

    this.hits.push(now);
    return {
      ok: true,
      limit: this.limit,
      remaining: Math.max(0, this.limit - this.hits.length),
      resetSeconds: Math.ceil(this.windowMs / 1000),
      retryAfterSeconds: 0,
    };
  }
}
