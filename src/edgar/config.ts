import { z } from "zod";

/**
 * THE single EDGAR configuration module (ARCHITECTURE invariant #1 + #2).
 *
 * The declared User-Agent contact and the sec.gov host allow-list live here and
 * NOWHERE else. Every outbound EDGAR request (added with the first slice's
 * edgar/client.ts) must derive its `User-Agent` from `resolveUaContact()` so the
 * fair-access identity has exactly one source of truth.
 *
 * [FLAGGED FOR SAM — RATIFY BEFORE ANY NON-LOCAL TRAFFIC]
 * The DEFAULT contact identity below is PROPOSED, not ratified. SEC's fair-access
 * policy (sec.gov/os/webmaster-faq) requires a declared User-Agent carrying real
 * contact info; an undeclared tool gets a 403. The contact string is intentionally
 * env-configurable (EDGAR_UA_CONTACT) so it is never hardcoded outside this module.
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
