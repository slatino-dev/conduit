import { z } from "zod";

/**
 * THE single EDGAR configuration module (ARCHITECTURE invariant #1 + #2).
 *
 * The declared User-Agent contact and the sec.gov host allow-list live here and
 * NOWHERE else. Every outbound EDGAR request (added with the first slice's
 * edgar/client.ts) must derive its `User-Agent` from `resolveUaContact()` so the
 * fair-access identity has exactly one source of truth.
 *
 * [RATIFIED BY SAM 2026-07-09 — contact identity approved as proposed]
 * The DEFAULT contact identity below was ratified by Sam on 2026-07-09 exactly as
 * proposed. SEC's fair-access policy (sec.gov/os/webmaster-faq) requires a declared
 * User-Agent carrying real contact info; an undeclared tool gets a 403. The contact
 * string stays env-configurable (EDGAR_UA_CONTACT) so it is never hardcoded outside
 * this module, and a deployment may still override it without a code change.
 *
 * NOTE: this ratification covers ONLY the UA contact string. It does NOT ratify the
 * v0.5 security posture, which gates deploy separately (README "No deploy yet",
 * docs/security-posture.md) and remains unratified.
 */
export const DEFAULT_UA_CONTACT =
  "Conduit/0.1 (+https://conduit.samlatino.dev) latinosammy22@gmail.com";

/**
 * Fair-access ceiling (invariant #1). Declared here as the shared constant the
 * global-budget Durable Object ([SECURITY/Opus]-owned) will enforce. This module
 * does NOT implement rate limiting — it only names the number.
 */
export const MAX_UPSTREAM_REQS_PER_SEC = 10;

/**
 * Outbound host allow-list (invariant #2, SSRF-closed-by-construction). The EDGAR
 * client may only ever fetch these origins; URLs are built from validated
 * accession numbers / CIKs, never from client- or model-supplied URLs.
 */
export const ALLOWED_EDGAR_HOSTS = Object.freeze([
  "data.sec.gov", // submissions / XBRL REST JSON
  "efts.sec.gov", // full-text search (Elasticsearch-shaped)
  "www.sec.gov", // /Archives filing documents (Range-served)
] as const);

export type AllowedEdgarHost = (typeof ALLOWED_EDGAR_HOSTS)[number];

/** A declared UA contact must be non-empty and contain a contact token (@ or http). */
const uaContactSchema = z
  .string()
  .trim()
  .min(1)
  .refine((s) => s.includes("@") || s.includes("http"), {
    message:
      "EDGAR_UA_CONTACT must declare contact info (an email and/or a URL) per SEC fair access",
  });

/**
 * Resolve the declared User-Agent contact from the environment, falling back to the
 * flagged default. Parsed through Zod (parse-don't-validate) so a malformed override
 * fails fast rather than silently sending a fair-access-violating UA.
 */
export function resolveUaContact(env: { EDGAR_UA_CONTACT?: string }): string {
  const raw = env.EDGAR_UA_CONTACT ?? DEFAULT_UA_CONTACT;
  return uaContactSchema.parse(raw);
}

/** True if `host` is an allow-listed sec.gov origin. */
export function isAllowedEdgarHost(host: string): host is AllowedEdgarHost {
  return (ALLOWED_EDGAR_HOSTS as readonly string[]).includes(host);
}

// ─── Boundary charset gates (invariant #2, transcribed from tool-manifest.md) ────
// These are the [SECURITY/Opus]-specified allow-charset gates, transcribed at this
// tool's SPEC step — NOT new security design. No client-supplied string reaches a
// sec.gov path without passing one of these. Host allow-list + charset gates together
// mean a crafted segment can only ever reach public SEC paths (no internal SSRF).

/** SEC accession format `\d{10}-\d{2}-\d{6}`, e.g. 0000320193-25-000079. */
export const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;

/**
 * CIK charset gate (1–10 digits; SEC CIKs are numeric, zero-padded to 10 in paths). No
 * client string reaches an `/Archives/edgar/data/<CIK>/…` path segment without matching
 * this. In this slice the CIK is DERIVED from the already-regex-validated accession, so a
 * violation is unreachable — the assertion is defense-in-depth for the tools (list_filings,
 * resolve_company) that will accept a caller-supplied CIK directly. (BUILD-PLAN item 16.)
 */
export const CIK_RE = /^\d{1,10}$/;

/**
 * Strict filing-document filename charset. Rejects `/`, `..`, `%`, whitespace, and
 * any encoded traversal — a `document` argument is only ever a bare filename inside
 * one accession folder.
 */
export const DOC_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

// ─── Result-size caps (invariant #5 — "default in the 32KB range, per-tool override") ─
// [FLAGGED DEFAULT] Pinned here at SPEC. A raw 10-K never enters a context window:
// content is section-bounded markdown capped at max_chars before leaving the Worker.
/** Default per-response markdown character cap (~32KB). */
export const DEFAULT_SECTION = 32 * 1024;
/** Hard ceiling a caller may request via `max_chars`. */
export const MAX_SECTION = 64 * 1024;

// ─── Byte-window scan cap (invariant #11 — bounds per-request CPU + bytes buffered) ──
// [FLAGGED DEFAULT] The document is read in windows of this many bytes; extraction only
// ever decodes + scans one window, regardless of filer/document size. The bench pass
// bar is p95 ≤5ms extraction at 512 KiB (50% headroom under the 10ms cap); if the bench
// busts it, this shrinks to 256 KiB (see scripts/bench-extract.ts + ARCHITECTURE #11).
//
// LIVE FINDING 2026-07-08: www.sec.gov/Archives does NOT honor HTTP Range (returns 200 +
// Transfer-Encoding: chunked, no Accept-Ranges — S3-fronted). So this window is enforced
// CLIENT-SIDE by stream-reading at most WINDOW_BYTES then cancelling the body — never
// buffering a full document. That preserves invariant #11's CPU/memory bound (the actual
// 10ms-cap killer) even though the Range byte-reduction premise did not hold upstream.
export const WINDOW_BYTES = 512 * 1024;

/** [FLAGGED DEFAULT] Per outbound fetch timeout (invariant #7). */
export const UPSTREAM_TIMEOUT_MS = 8_000;

// ─── Hot-JSON KV cache TTLs (ARCHITECTURE data model — per-family TTLs) ──────────────
// Immutable filing documents use the free Cache API; only SMALL hot JSON uses KV, under
// the 1,000-writes/day budget (write-on-miss, degrade on write failure). TTLs are per
// family: submissions/FTS are short because EDGAR updates them <1s behind; the ticker map
// is refreshed nightly by cron in steady state, so a day-long read-through TTL is safe.
export const KV_TTL_SECONDS = Object.freeze({
  /** SEC ticker→CIK mapping file (`sub:`-adjacent, but its own key). */
  tickerMap: 24 * 60 * 60,
  /** `/submissions` — short: EDGAR updates it within ~1s of a new filing. */
  submissions: 60,
  /** efts full-text search pages — short (result sets shift as new filings land). */
  fts: 60,
} as const);

/** Bounded backoff on retryable upstream status (429/503). attempt caps + jitter. */
export const BACKOFF = Object.freeze({ maxAttempts: 3, baseMs: 200, maxMs: 1_500 } as const);
