/**
 * Worker binding + var types.
 *
 * Zod-at-the-boundary policy (backend system): runtime values that drive logic are
 * parsed through Zod at first use, not read as bare strings scattered across the
 * codebase. `EDGAR_UA_CONTACT` is parsed in src/edgar/config.ts (its single owner).
 * This interface is the shape the platform injects; it is not the trust boundary.
 */
import type { ConduitCoordinator } from "./security/coordinator";

export interface Env {
  /** D1: audit_log + reference + rollups (see ARCHITECTURE data model). */
  DB: D1Database;
  /** KV: small hot JSON cache under the 1,000-writes/day budget. */
  CACHE_KV: KVNamespace;

  /**
   * [SECURITY/Opus] The single coordinator Durable Object: authoritative global ≤10 req/s
   * SEC fair-access budget (invariant #1) AND per-caller inbound abuse counters. Its
   * high-churn writes are DO state, deliberately OFF the KV write budget.
   */
  COORDINATOR: DurableObjectNamespace<ConduitCoordinator>;

  /**
   * Declared SEC EDGAR User-Agent contact (invariant #1). Env-configurable;
   * default owned by src/edgar/config.ts. Set locally via .dev.vars.
   */
  EDGAR_UA_CONTACT?: string;

  /**
   * [SECURITY/Opus] HMAC salt for client-id hashing ("Client identification" + "Secrets").
   * A Worker SECRET in production (`wrangler secret put HASH_SALT`), a local value in
   * `.dev.vars`. NEVER in wrangler.toml [vars] or git. Missing salt fails closed.
   */
  HASH_SALT?: string;

  /**
   * Dev-only tool-route flag. Read ONLY from .dev.vars (never wrangler.toml [vars]).
   * Unset in every committed config. The first slice asserts the dev route is dead
   * (404) when this is unset.
   */
  DEV_TOOL_ROUTES?: string;

  // ─── Security-tuning overrides (NOT secrets; unset in prod → SEC-fair-access defaults).
  //     Present ONLY so vitest-pool-workers can trip a limit deterministically with a
  //     small window. See src/security/config.ts.
  /** Global EDGAR token-bucket burst capacity (default 10). */
  EDGAR_BUDGET_CAPACITY?: string;
  /** Global EDGAR token-bucket refill tokens/sec (default 10). */
  EDGAR_BUDGET_REFILL_PER_SEC?: string;
  /** Inbound per-caller sliding-window ceiling (default 30 — DEFAULT_CALLER_MAX). */
  RL_CALLER_MAX?: string;
  /** Inbound per-caller sliding-window length in ms (default 60000). */
  RL_CALLER_WINDOW_MS?: string;
}
