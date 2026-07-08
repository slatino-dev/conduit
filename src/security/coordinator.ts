import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { securityConfigFromEnv, type SecurityConfig } from "./config";
import { SlidingWindowLog, TokenBucket, type RateDecision } from "./rate";

/**
 * [SECURITY/Opus] — ConduitCoordinator: the single global serialization point
 * (ARCHITECTURE "Security posture").
 *
 * ONE instance (idFromName "global") is authoritative for two things a per-isolate
 * limiter cannot honor:
 *   1. the global ≤10 req/s SEC fair-access budget (invariant #1), via a TokenBucket;
 *   2. per-caller inbound abuse control (per-IP /64), via a SlidingWindowLog per caller.
 *
 * Both counters live in THIS DO's in-memory state — NOT KV — so their high-churn writes
 * never touch the 1,000-writes/day KV budget (ARCHITECTURE Data model / KV limits note).
 * State is intentionally in-memory: on hibernation/eviction (only after inactivity) the
 * bucket refills to full and caller windows reset — both fail-safe, because eviction
 * implies no recent traffic. No storage writes ⇒ trivially under the 10ms CPU budget.
 *
 * SQLite-backed DO class (free-plan requirement) — see wrangler.toml new_sqlite_classes.
 */
export class ConduitCoordinator extends DurableObject<Env> {
  private readonly cfg: SecurityConfig;
  private bucket?: TokenBucket;
  private readonly windows = new Map<string, SlidingWindowLog>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.cfg = securityConfigFromEnv(env);
  }

  /**
   * Acquire ONE global upstream (SEC) fetch slot. Callers MUST treat a non-ok result as
   * a hard stop and surface UpstreamRateDeferred — the server never queues past the
   * budget (invariant #1). RPC method: called by the EDGAR client's budget adapter.
   */
  acquireUpstream(): { ok: boolean; retryAfterSeconds: number } {
    this.bucket ??= new TokenBucket(this.cfg.edgarCapacity, this.cfg.edgarRefillPerSec);
    return this.bucket.tryAcquire();
  }

  /**
   * Register one inbound request for `callerKey` and return the sliding-window decision
   * (used to emit RateLimit-* headers and, on deny, ClientBudgetExceeded + Retry-After).
   * RPC method: called by the inbound rate-limit middleware.
   */
  checkCaller(callerKey: string): RateDecision {
    const now = Date.now();
    let win = this.windows.get(callerKey);
    if (!win) {
      win = new SlidingWindowLog(this.cfg.callerMax, this.cfg.callerWindowMs);
      this.windows.set(callerKey, win);
    }
    const decision = win.hit(now);
    // Opportunistic bound on the map: evict idle callers when it grows. Cheap and keeps
    // the DO's memory flat under a spike of distinct (rotating) source addresses.
    if (this.windows.size > 10_000) {
      for (const [k, w] of this.windows) {
        if (w.isIdle(now)) this.windows.delete(k);
      }
    }
    return decision;
  }
}
