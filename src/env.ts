/**
 * Worker binding + var types.
 *
 * Zod-at-the-boundary policy (backend system): runtime values that drive logic are
 * parsed through Zod at first use, not read as bare strings scattered across the
 * codebase. `EDGAR_UA_CONTACT` is parsed in src/edgar/config.ts (its single owner).
 * This interface is the shape the platform injects; it is not the trust boundary.
 */
export interface Env {
  /** D1: audit_log + reference + rollups (see ARCHITECTURE data model). */
  DB: D1Database;
  /** KV: small hot JSON cache under the 1,000-writes/day budget. */
  CACHE_KV: KVNamespace;

  /**
   * Declared SEC EDGAR User-Agent contact (invariant #1). Env-configurable;
   * default owned by src/edgar/config.ts. Set locally via .dev.vars.
   */
  EDGAR_UA_CONTACT?: string;

  /**
   * Dev-only tool-route flag. Read ONLY from .dev.vars (never wrangler.toml [vars]).
   * Unset in every committed config. The first slice asserts the dev route is dead
   * (404) when this is unset.
   */
  DEV_TOOL_ROUTES?: string;
}
