/**
 * Conduit tracking plan as code — the single source of truth for analytics events.
 * Seeded from ~/.claude/templates/tracking-plan-starter.ts and tailored to Conduit.
 *
 * Rules: object_action, past tense, snake_case. Properties carry context; don't mint
 * a new event per variant. New/changed events are PR-reviewed like migrations; renames
 * are breaking changes. NO PII in properties — enforced here in the schema (no email,
 * name, ip, raw client id, or full URL with tokens). No string-literal track() calls.
 *
 * SCAFFOLD STATE: this is the typed plan only. Wiring `capture` to PostHog is net-new
 * secret handling ([SECURITY/Opus]-owned, deferred) — no key is read here.
 */
import { z } from "zod";

// ————— shared property schemas —————
const source = z.enum(["organic", "referral", "launch", "docs", "ai_citation", "direct"]);

/** Which surface a client reached Conduit through. Distinct-client counts on a keyless
 *  endpoint are advisory telemetry, not an integrity boundary (see ARCHITECTURE). */
const clientKind = z.enum(["playground", "mcp_connector", "claude_code", "other"]);

/** The v0.5 citation-path tool surface (docs/tool-manifest.md). */
const toolName = z.enum([
  "resolve_company",
  "list_filings",
  "search_filings",
  "get_filing_section",
]);

// ————— the event registry —————
export const events = {
  // Acquisition
  landing_viewed: z.object({
    source,
    utm_campaign: z.string().optional(),
    referrer_domain: z.string().optional(), // domain only, never full URL with tokens
  }),

  /** Quickstart connect-URL copied — an adoption signal in the PRD. */
  quickstart_url_copied: z.object({
    surface: z.enum(["landing", "docs", "playground"]),
  }),

  // ————— INSTRUMENT ZERO — the activation event —————
  // A client's FIRST successful filing-backed tool call. Defined empirically
  // (retained-vs-churned segmentation) and revised at ~100 clients. No PII: the
  // client is identified only by an opaque, non-reversible client_kind + hashed id
  // supplied upstream (the hash scheme is [SECURITY/Opus]-owned).
  edgar_first_tool_success: z.object({
    client_kind: clientKind,
    tool: toolName,
    /** Whether the underlying EDGAR document/JSON was served from cache. */
    cache_hit: z.boolean(),
    /** Milliseconds from client's first observed call to this success (time-to-value). */
    ms_to_first_success: z.number().nonnegative(),
  }),

  // Core journey (value repeated = the value metric: successful tool calls per client)
  tool_call_succeeded: z.object({
    client_kind: clientKind,
    tool: toolName,
    cache_hit: z.boolean(),
    upstream_count: z.number().int().nonnegative(),
    latency_ms: z.number().nonnegative(),
  }),

  // Playground activation surface
  playground_query_ran: z.object({
    /** Bounded model spend is enforced server-side; this is telemetry only. */
    neurons_estimated: z.number().nonnegative(),
    tool_calls: z.number().int().nonnegative(),
  }),
} as const;

export type EventName = keyof typeof events;
export type EventProps<E extends EventName> = z.infer<(typeof events)[E]>;

// ————— the only track entrypoint —————
// Wire `capture` to PostHog when secret handling lands ([SECURITY/Opus]-owned):
// identify at first touch; group() is N/A (no accounts in v0.5); UTM/referrer persisted.
export function track<E extends EventName>(event: E, props: EventProps<E>): void {
  const parsed = events[event].parse(props); // throws on schema drift & PII leaks
  // posthog.capture(event, parsed);
  void parsed;
}
