import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ClientBudgetExceeded, ConduitError } from "../edgar/errors";

/**
 * [SECURITY/Opus] — the ONE place a typed error becomes an HTTP response. Uniform RFC 9457
 * problem+json across every /api surface (JSON-RPC data mapping on /mcp reuses the same
 * error objects later). Sets Retry-After on rate/deferred errors and IETF RateLimit-*
 * headers on ClientBudgetExceeded. Stack traces never leave the Worker.
 */
export function problemResponse(c: Context, err: ConduitError): Response {
  const body = err.toProblem();
  c.header("Content-Type", "application/problem+json");
  if (err.retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(err.retryAfterSeconds));
  }
  if (err instanceof ClientBudgetExceeded) {
    c.header("RateLimit-Limit", String(err.rateLimit.limit));
    c.header("RateLimit-Remaining", String(err.rateLimit.remaining));
    c.header("RateLimit-Reset", String(err.rateLimit.resetSeconds));
  }
  return c.body(JSON.stringify(body), err.httpStatus as ContentfulStatusCode);
}

/** 500 for a non-Conduit (unexpected) error — no internals, no stack. */
export function internalErrorResponse(c: Context): Response {
  c.header("Content-Type", "application/problem+json");
  return c.body(
    JSON.stringify({
      type: "about:blank",
      title: "InternalError",
      status: 500,
      code: "InternalError",
      detail: "internal error",
    }),
    500,
  );
}
