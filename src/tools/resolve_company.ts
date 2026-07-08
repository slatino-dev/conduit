import { z } from "zod";
import { CIK_RE, KV_TTL_SECONDS } from "../edgar/config";
import { EntityNotFound, QueryInvalid, UpstreamUnavailable } from "../edgar/errors";
import { paramsHash } from "../util/ids";
import type { ToolContext } from "./context";

/**
 * Tool: resolve_company — resolve a ticker, company name, or CIK to its EDGAR entity
 * record with a citation (docs/tool-manifest.md). The head of every citation path: an
 * agent turns a human name into the CIK the other tools key on.
 *
 * Transport-agnostic pure tool logic + Zod schemas, exercised by vitest-pool-workers and a
 * dev-only Hono route now; mounts under /mcp only after the invariant-#6 connector spike.
 * Read-only, idempotent, keyless. Single record (no cursor) — the pagination-exempt tool.
 *
 * Fan-out (invariant #10): a raw-CIK query is ONE fetch (submissions). A ticker/name query
 * is at most TWO (ticker map + submissions), both KV-cached hot JSON. Well under the ≤5 cap.
 */
export const resolveCompanyInput = z.object({
  query: z.string().min(1).max(200),
});
export type ResolveCompanyInput = z.input<typeof resolveCompanyInput>;

export type MatchedOn = "cik" | "ticker" | "name";

export interface ResolveCompanyOutput {
  /** Zero-padded 10-digit CIK (the form every other tool + Archives path uses). */
  cik: string;
  name: string;
  tickers: string[];
  exchanges: string[];
  sic: string | null;
  sic_description: string | null;
  entity_type: string | null;
  fiscal_year_end: string | null;
  state_of_incorporation: string | null;
  former_names: { name: string; from: string | null; to: string | null }[];
  /** How the query resolved: raw CIK, exact ticker, or a company-name match. */
  matched_on: MatchedOn;
  /**
   * For ambiguous NAME queries, other companies whose name also matched (from the ticker
   * map, no extra fetch) so a client can disambiguate. Empty for ticker/CIK queries.
   */
  alternates: { cik: string; ticker: string; name: string }[];
  /** Entity-level citation: the EDGAR company page (a company record has no accession). */
  citation: { cik: string; url: string };
  cache_hit: boolean;
}

/** One row of the SEC ticker→CIK mapping file (company_tickers.json values). */
const tickerEntrySchema = z.object({
  cik_str: z.number().int().nonnegative(),
  ticker: z.string(),
  title: z.string(),
});
type TickerEntry = z.infer<typeof tickerEntrySchema>;

/**
 * The `/submissions` entity header we surface (parse-don't-validate the untrusted upstream;
 * `filings` and the many other fields are intentionally ignored here — list_filings owns them).
 */
const submissionsHeaderSchema = z.object({
  name: z.string(),
  tickers: z.array(z.string()).default([]),
  exchanges: z.array(z.string()).default([]),
  sic: z.string().optional(),
  sicDescription: z.string().optional(),
  entityType: z.string().optional(),
  fiscalYearEnd: z.string().optional(),
  stateOfIncorporation: z.string().optional(),
  formerNames: z
    .array(z.object({ name: z.string(), from: z.string().nullish(), to: z.string().nullish() }))
    .default([]),
});

/** Zero-pad a numeric CIK to the 10-digit form used in every SEC path. */
function pad10(cik: string | number): string {
  const digits = String(cik);
  // Defense-in-depth (invariant #2): must pass the CIK charset gate before it reaches a URL.
  if (!CIK_RE.test(digits)) throw new QueryInvalid("CIK segment failed charset gate");
  return digits.padStart(10, "0");
}

function tickerMapUrl(): URL {
  return new URL("https://www.sec.gov/files/company_tickers.json");
}
function submissionsUrl(cik10: string): URL {
  return new URL(`https://data.sec.gov/submissions/CIK${cik10}.json`);
}
function companyPageUrl(cik10: string): string {
  return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik10}&type=&dateb=&owner=include&count=40`;
}

/** Extract the usable ticker rows from the mapping file, skipping any non-conforming values. */
function parseTickerEntries(raw: unknown): TickerEntry[] {
  if (typeof raw !== "object" || raw === null) {
    throw new UpstreamUnavailable("ticker map has unexpected shape");
  }
  const out: TickerEntry[] = [];
  for (const v of Object.values(raw as Record<string, unknown>)) {
    const r = tickerEntrySchema.safeParse(v);
    if (r.success) out.push(r.data);
  }
  if (out.length === 0) throw new UpstreamUnavailable("ticker map had no usable entries");
  return out;
}

interface Match {
  cik10: string;
  matchedOn: MatchedOn;
  alternates: { cik: string; ticker: string; name: string }[];
  /** Upstream fetches spent resolving the CIK (ticker-map fetch, or 0 for a raw CIK). */
  upstreamCount: number;
}

/** Resolve the query to a CIK, fetching the ticker map only for non-CIK queries. */
async function resolveToCik(query: string, ctx: ToolContext): Promise<Match> {
  if (CIK_RE.test(query)) {
    return { cik10: pad10(query), matchedOn: "cik", alternates: [], upstreamCount: 0 };
  }

  const map = await ctx.client.fetchHotJson(tickerMapUrl(), {
    kvKey: "tickers:all",
    ttlSeconds: KV_TTL_SECONDS.tickerMap,
    notFound: () => new UpstreamUnavailable("ticker map not found upstream"),
  });
  const entries = parseTickerEntries(map.json);

  const upper = query.toUpperCase();
  const tickerHit = entries.find((e) => e.ticker.toUpperCase() === upper);
  if (tickerHit) {
    return { cik10: pad10(tickerHit.cik_str), matchedOn: "ticker", alternates: [], upstreamCount: map.upstreamCount };
  }

  const lower = query.toLowerCase();
  const nameHits = entries.filter((e) => e.title.toLowerCase().includes(lower));
  // Prefer an exact title match, else the first (highest-ranked) partial match.
  const primary = nameHits.find((e) => e.title.toLowerCase() === lower) ?? nameHits[0];
  if (!primary) throw new EntityNotFound(`no company matches "${query}"`);

  const alternates = nameHits
    .filter((e) => e.cik_str !== primary.cik_str)
    .slice(0, 5)
    .map((e) => ({ cik: pad10(e.cik_str), ticker: e.ticker, name: e.title }));

  return { cik10: pad10(primary.cik_str), matchedOn: "name", alternates, upstreamCount: map.upstreamCount };
}

export async function resolveCompany(
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ output: ResolveCompanyOutput; cacheHit: boolean; upstreamCount: number }> {
  const parsed = resolveCompanyInput.safeParse(rawInput);
  if (!parsed.success) throw new QueryInvalid(parsed.error.issues[0]?.message ?? "invalid params");
  const query = parsed.data.query.trim();
  if (query.length === 0) throw new QueryInvalid("query must not be blank");

  const match = await resolveToCik(query, ctx);

  const sub = await ctx.client.fetchHotJson(submissionsUrl(match.cik10), {
    kvKey: `sub:CIK${match.cik10}`,
    ttlSeconds: KV_TTL_SECONDS.submissions,
    notFound: () => new EntityNotFound(`no EDGAR entity for CIK ${match.cik10}`),
  });

  const header = submissionsHeaderSchema.safeParse(sub.json);
  if (!header.success) throw new UpstreamUnavailable("submissions header has unexpected shape");
  const h = header.data;

  const output: ResolveCompanyOutput = {
    cik: match.cik10,
    name: h.name,
    tickers: h.tickers,
    exchanges: h.exchanges,
    sic: h.sic ?? null,
    sic_description: h.sicDescription ?? null,
    entity_type: h.entityType ?? null,
    fiscal_year_end: h.fiscalYearEnd ?? null,
    state_of_incorporation: h.stateOfIncorporation ?? null,
    former_names: h.formerNames.map((f) => ({ name: f.name, from: f.from ?? null, to: f.to ?? null })),
    matched_on: match.matchedOn,
    alternates: match.alternates,
    citation: { cik: match.cik10, url: companyPageUrl(match.cik10) },
    // Reflects the authoritative entity-record (submissions) fetch, matching how
    // get_filing_section reflects its dominant document-window fetch.
    cache_hit: sub.cacheHit,
  };

  return { output, cacheHit: sub.cacheHit, upstreamCount: match.upstreamCount + sub.upstreamCount };
}

/** Canonical params projection for the audit hash (invariant #3) — hashed, never stored raw. */
export async function auditParamsHash(rawInput: unknown): Promise<string> {
  const p = resolveCompanyInput.safeParse(rawInput);
  const base = p.success ? { query: p.data.query.trim() } : { invalid: true };
  return paramsHash(base);
}
