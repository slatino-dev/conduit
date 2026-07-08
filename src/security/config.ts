import { z } from "zod";
import { MAX_UPSTREAM_REQS_PER_SEC } from "../edgar/config";
import type { Env } from "../env";

/**
 * [SECURITY/Opus] — v0.5 security-posture constants (ARCHITECTURE "Security posture").
 *
 * Every value here is a security control's tuning knob. Production defaults are baked in;
 * a small set is env-overridable ONLY so vitest-pool-workers can trip a limit
 * deterministically (small window) — the overrides are NOT secrets and NOT the dev-tool
 * flag, so they may live in test bindings. The HMAC salt is the one true secret and is
 * NEVER defaulted here (see resolveHashSalt): a missing salt fails closed.
 */

/** The single coordinator DO instance name (global serialization point). */
export const COORDINATOR_INSTANCE = "global";

/**
 * Inbound request-body cap for the tool surface (ARCHITECTURE "Inbound hygiene").
 * Tool inputs are tiny JSON; anything larger is rejected with 413 before the handler
 * ever parses it. Kept small on purpose — this is a keyless endpoint.
 */
export const MAX_INBOUND_BODY_BYTES = 16 * 1024;

/**
 * Site-wide security headers (ARCHITECTURE "Inbound hygiene"). Conservative defaults for
 * a JSON/MCP API with no first-party browser origin yet. The SPA/playground (Phase 2)
 * will layer its own CSP; until then default-src 'none' is correct for every response.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  // Harmless over plain HTTP (local dev); meaningful once served over HTTPS.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
});

/** Resolved, validated security configuration derived from the environment. */
export interface SecurityConfig {
  /** Global EDGAR fair-access token bucket: burst capacity. */
  edgarCapacity: number;
  /** Global EDGAR fair-access token bucket: sustained refill (tokens/sec). */
  edgarRefillPerSec: number;
  /** Inbound per-caller sliding-window request ceiling. */
  callerMax: number;
  /** Inbound per-caller sliding-window length (ms). */
  callerWindowMs: number;
}

const intFromEnv = z.coerce.number().int().nonnegative();

/**
 * [FLAGGED DEFAULT — RATIFY WITH THE POSTURE] Per-caller inbound sliding-window ceiling.
 * Tightened from 60 to 30 req/min (charter review finding: the audit write is a D1
 * free-tier DoS amplifier, and the per-IP ceiling is the cap on audited writes a single
 * IP can force). 30/min (0.5 req/s) still comfortably covers an interactive research
 * session paging filing sections while halving a single IP's worst-case daily write
 * pressure; the global 10 req/s EDGAR budget remains the real ceiling on upstream work.
 */
export const DEFAULT_CALLER_MAX = 30;

/**
 * Parse-don't-validate the env-overridable knobs. Production leaves them unset and gets
 * the SEC-fair-access default (10 req/s) plus a {@link DEFAULT_CALLER_MAX}-req/min
 * per-caller inbound ceiling.
 */
export function securityConfigFromEnv(env: Env): SecurityConfig {
  const cap = env.EDGAR_BUDGET_CAPACITY;
  const refill = env.EDGAR_BUDGET_REFILL_PER_SEC;
  const cmax = env.RL_CALLER_MAX;
  const cwin = env.RL_CALLER_WINDOW_MS;
  return {
    edgarCapacity: cap !== undefined ? intFromEnv.parse(cap) : MAX_UPSTREAM_REQS_PER_SEC,
    edgarRefillPerSec:
      refill !== undefined ? intFromEnv.parse(refill) : MAX_UPSTREAM_REQS_PER_SEC,
    callerMax: cmax !== undefined ? intFromEnv.parse(cmax) : DEFAULT_CALLER_MAX,
    callerWindowMs: cwin !== undefined ? intFromEnv.parse(cwin) : 60_000,
  };
}

/**
 * The HMAC salt for client-id hashing (ARCHITECTURE "Client identification" + "Secrets").
 * A real Worker secret in production (`wrangler secret put HASH_SALT`); a local value in
 * `.dev.vars`. There is NO default: a missing salt is a misconfiguration and MUST fail
 * closed rather than silently hashing with an empty/guessable salt.
 */
const saltSchema = z.string().trim().min(16, "HASH_SALT must be >=16 chars of entropy");
export function resolveHashSalt(env: Env): string {
  return saltSchema.parse(env.HASH_SALT);
}
