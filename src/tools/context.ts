import type { EdgarClient } from "../edgar/client";

/**
 * The shared execution context every tool receives (docs/tool-manifest.md tool surface).
 * Transport-agnostic: the dev route and (later) /mcp build it; tests build it inline. The
 * EDGAR client owns all upstream access + caching (Cache API for documents, KV for hot
 * JSON), so a tool never touches fetch, the cache, or KV directly.
 */
export interface ToolContext {
  client: EdgarClient;
  db: D1Database;
  now?: () => number;
  /**
   * Non-reversible caller hash for the audit row (invariant #3; [SECURITY/Opus] client
   * identification). Null when unresolved (e.g. direct unit-test calls). Never a raw id.
   */
  clientHash?: string | null;
  /**
   * Secret used to HMAC-sign continuation cursors (the deployment HASH_SALT). Present on
   * every context because any list/section tool may emit a continuation cursor and the
   * same secret verifies the next page's cursor. Tools that never paginate (resolve_company)
   * simply do not read it. See {@link import("../util/cursor").encodeSignedCursor}.
   */
  cursorSecret: string;
}
