import { createMiddleware } from "hono/factory";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "../env";
import { ClientBudgetExceeded, PayloadTooLarge } from "../edgar/errors";
import { callerBucket, clientHash } from "./client-id";
import {
  COORDINATOR_INSTANCE,
  MAX_INBOUND_BODY_BYTES,
  SECURITY_HEADERS,
  resolveHashSalt,
} from "./config";
import { problemResponse } from "./problem";

/**
 * [SECURITY/Opus] — the inbound security middleware stack (ARCHITECTURE "Security posture":
 * inbound abuse control, client identification, inbound hygiene). Applied to the tool
 * surface; the same chain protects /mcp once it mounts.
 */

/** Hono typing: bindings + the per-request security vars set by this stack. */
export type AppEnv = {
  Bindings: Env;
  Variables: {
    /** Authoritative per-IP (/64) counting bucket set by {@link inboundRateLimit}. */
    callerKey: string;
    /** Non-reversible audit id set by {@link clientIdentify}; null if unresolved. */
    clientHash: string | null;
  };
};

/** Site-wide security headers on EVERY response (including /healthz and error bodies). */
export const securityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
});

/**
 * Conservative CORS baseline (ARCHITECTURE "Inbound hygiene"; full tuning is Phase 2).
 * Remote MCP connectors are server-to-server and need NO CORS grant; we therefore emit
 * NO `Access-Control-Allow-Origin`, so browsers block cross-origin calls to the keyless
 * API by default. A preflight gets 204 with no permissive grant.
 */
export const corsBaseline = createMiddleware<AppEnv>(async (c, next) => {
  c.header("Vary", "Origin");
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }
  await next();
});

/** Request body-size cap → 413 problem+json before the handler parses anything. */
export const inboundBodyLimit = bodyLimit({
  maxSize: MAX_INBOUND_BODY_BYTES,
  onError: (c) =>
    problemResponse(
      c,
      new PayloadTooLarge(`request body exceeds ${MAX_INBOUND_BODY_BYTES} bytes`),
    ),
});

/**
 * Dev-route flag gate (scoped to /dev/*). Registered BEFORE the rate limiter so a
 * flag-off request 404s immediately WITHOUT consuming a caller budget slot — a route
 * behind an unasserted flag is exactly how an unreviewed endpoint ships (first-slice
 * finding). The flag is read only from `.dev.vars` (never wrangler.toml [vars]).
 */
export const devFlagGate = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.env.DEV_TOOL_ROUTES) return c.notFound();
  await next();
});

/**
 * Inbound abuse control (ARCHITECTURE "Inbound abuse control"). Per-IP (/64) sliding
 * window in the coordinator DO; emits RateLimit-* on the way through and 429 +
 * Retry-After + RateLimit-* on trip. FAILS CLOSED if the coordinator is unreachable.
 */
export const inboundRateLimit = createMiddleware<AppEnv>(async (c, next) => {
  const key = callerBucket(c.req.header("CF-Connecting-IP"));
  c.set("callerKey", key);

  let decision;
  try {
    const stub = c.env.COORDINATOR.get(c.env.COORDINATOR.idFromName(COORDINATOR_INSTANCE));
    decision = await stub.checkCaller(key);
  } catch {
    return problemResponse(
      c,
      new ClientBudgetExceeded("rate-limit coordinator unavailable", 5, {
        limit: 0,
        remaining: 0,
        resetSeconds: 5,
      }),
    );
  }

  if (!decision.ok) {
    return problemResponse(
      c,
      new ClientBudgetExceeded("inbound request budget exceeded", decision.retryAfterSeconds, {
        limit: decision.limit,
        remaining: 0,
        resetSeconds: decision.resetSeconds,
      }),
    );
  }

  c.header("RateLimit-Limit", String(decision.limit));
  c.header("RateLimit-Remaining", String(decision.remaining));
  c.header("RateLimit-Reset", String(decision.resetSeconds));
  await next();
});

/**
 * Client identification (ARCHITECTURE "Client identification"). Computes a keyed,
 * non-reversible HMAC over the best-effort client signal (a client id header when
 * present, else the per-IP bucket) and stashes it for the audit write. Zero PII: the
 * signal is never stored, only its hash. FAILS CLOSED if the HMAC salt is missing.
 */
export const clientIdentify = createMiddleware<AppEnv>(async (c, next) => {
  const salt = resolveHashSalt(c.env); // throws (→ 500) if secret unset — fail closed
  const signal =
    c.req.header("MCP-Client-Id") ?? c.req.header("X-Client-Id") ?? c.get("callerKey");
  c.set("clientHash", await clientHash(salt, signal));
  await next();
});
