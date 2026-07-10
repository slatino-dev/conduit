import { z } from "zod";
import { ACCESSION_RE, KV_TTL_SECONDS } from "../edgar/config";
import { QueryInvalid, UpstreamUnavailable } from "../edgar/errors";
import { paramsHash } from "../util/ids";
import { decodeSignedCursor, encodeSignedCursor } from "../util/cursor";
import { filingCitationUrl } from "./citation";
import type { ToolContext } from "./context";

/**
 * Tool: search_filings — full-text search across EDGAR filings by phrase, form, and date,
 * with a citation per hit (docs/tool-manifest.md). Upstream is efts.sec.gov ONLY.
 *
 * Transport-agnostic pure tool logic + Zod schemas, exercised by vitest-pool-workers and a
 * dev-only Hono route now; mounts under /mcp only after the invariant-#6 connector spike.
 * Read-only, idempotent, keyless.
 *
 * Fan-out (invariant #10): exactly ONE uncached fetch — a single efts result page. The URL
 * is built server-side from validated inputs (no client string reaches an upstream path
 * unchecked): the query rides efts's `q` param, forms pass a strict uppercase charset gate,
 * dates are ISO. Each page is one efts `from`-offset window; we return up to `limit` hits and
 * page via a signed cursor whose `from` is bound to a hash of the filter set, so a cursor
 * cannot be replayed against a different query/forms/dates (verified below). See util/cursor.
 *
 * A `limit` above efts's page size still yields at most one page's worth per call plus a
 * continuation cursor (invariant #10: exactly one fetch/call) — so a caller must treat a
 * non-null cursor as authoritative and NOT read a short page as end-of-results.
 */
const FORM_RE = /^[A-Za-z0-9/-]{1,20}$/;

export const searchFilingsInput = z.object({
  query: z.string().min(1),
  forms: z.array(z.string().regex(FORM_RE, "form has invalid characters")).optional(),
  date_from: z.string().date().optional(),
  date_to: z.string().date().optional(),
  limit: z.number().int().positive().max(100).default(20),
  cursor: z.string().optional(),
});
export type SearchFilingsInput = z.input<typeof searchFilingsInput>;

export interface SearchHit {
  accession_no: string;
  form: string;
  filing_date: string;
  cik: string;
  company: string | null;
  file_type: string | null;
  file_description: string | null;
  /** The specific matched document within the filing (from the efts hit `_id`). */
  document: string | null;
  period_ending: string | null;
  citation: { accession_no: string; url: string };
}

export interface SearchFilingsOutput {
  query: string;
  hits: SearchHit[];
  cursor: string | null;
  /** efts's estimate of the total matching set (caps at 10000). */
  total_estimated: number | null;
  /** 'eq' (exact) or 'gte' (a floor — efts clamps large sets). */
  total_relation: string | null;
  cache_hit: boolean;
}

/**
 * Signed continuation cursor. Carries the efts `from` offset AND a hash of the filter set it
 * belongs to — so a page cannot silently shift filters and a cursor cannot be replayed
 * against a different query/forms/dates (verified below). See util/cursor.
 */
const cursorShape = z.object({
  fhash: z.string(),
  from: z.number().int().nonnegative(),
});

/** The efts (Elasticsearch-shaped) response we consume (parse-don't-validate the upstream). */
const eftsSchema = z.object({
  hits: z.object({
    total: z.object({ value: z.number(), relation: z.string() }).nullish(),
    hits: z.array(
      z.object({
        _id: z.string(),
        _source: z.object({
          ciks: z.array(z.string()).default([]),
          display_names: z.array(z.string()).default([]),
          form: z.string(),
          file_date: z.string(),
          file_type: z.string().nullish(),
          file_description: z.string().nullish(),
          period_ending: z.string().nullish(),
          adsh: z.string(),
        }),
      }),
    ),
  }),
});

/** Build the efts search URL from validated inputs only (invariant #2). */
function searchUrl(query: string, forms: string[] | null, from: number, dateFrom: string | null, dateTo: string | null): URL {
  const url = new URL("https://efts.sec.gov/LATEST/search-index");
  url.searchParams.set("q", query);
  if (forms && forms.length > 0) url.searchParams.set("forms", forms.map((f) => f.toUpperCase()).join(","));
  if (dateFrom) url.searchParams.set("startdt", dateFrom);
  if (dateTo) url.searchParams.set("enddt", dateTo);
  url.searchParams.set("from", String(from));
  return url;
}

interface Filters {
  forms: string[] | null;
  dateFrom: string | null;
  dateTo: string | null;
}

/** Deterministic hash binding a cursor's `from` to the filter set that minted it. */
function filterHash(query: string, filters: Filters): Promise<string> {
  return paramsHash({
    query,
    forms: filters.forms,
    date_from: filters.dateFrom,
    date_to: filters.dateTo,
  });
}

export async function searchFilings(
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ output: SearchFilingsOutput; cacheHit: boolean; upstreamCount: number }> {
  const parsed = searchFilingsInput.safeParse(rawInput);
  if (!parsed.success) throw new QueryInvalid(parsed.error.issues[0]?.message ?? "invalid params");
  const input = parsed.data;
  const query = input.query.trim();
  if (query.length === 0) throw new QueryInvalid("query must not be blank");

  const filters: Filters = {
    forms: input.forms ?? null,
    dateFrom: input.date_from ?? null,
    dateTo: input.date_to ?? null,
  };
  const fhash = await filterHash(query, filters);

  // A valid cursor is authoritative for the offset only; its filter hash must match this
  // request's filters, or the cursor was minted for a different search (replay guard).
  let from = 0;
  if (input.cursor) {
    const cur = await decodeSignedCursor(ctx.cursorSecret, input.cursor, cursorShape);
    if (cur.fhash !== fhash) throw new QueryInvalid("cursor does not belong to these filters");
    from = cur.from;
  }

  const url = searchUrl(query, filters.forms, from, filters.dateFrom, filters.dateTo);
  const page = await ctx.client.fetchHotJson(url, {
    kvKey: `fts:${fhash}:${from}`,
    ttlSeconds: KV_TTL_SECONDS.fts,
  });
  const parsedPage = eftsSchema.safeParse(page.json);
  if (!parsedPage.success) throw new UpstreamUnavailable("efts response has unexpected shape");
  const body = parsedPage.data.hits;

  // `consumed` counts RAW hits walked past (emitted OR citation-filtered), because efts's
  // `from` is a global offset over the raw result list — the next page's offset must advance
  // by consumed, not by emitted, or a dropped hit would be re-emitted (dupe) on the next page
  // and a fully-filtered page would falsely read as end-of-results (silent truncation).
  const hits: SearchHit[] = [];
  let consumed = 0;
  for (const raw of body.hits) {
    if (hits.length >= input.limit) break;
    consumed++;
    const s = raw._source;
    const accession = s.adsh;
    const cik = s.ciks[0];
    // Skip a hit we cannot cite safely (upstream desync never happens in real efts data).
    if (!ACCESSION_RE.test(accession) || cik === undefined || !/^\d{1,10}$/.test(cik)) continue;

    // `_id` is `<accession>:<document>` — take the matched document for the citation.
    const colon = raw._id.indexOf(":");
    const document = colon !== -1 ? raw._id.slice(colon + 1) : null;
    hits.push({
      accession_no: accession,
      form: s.form,
      filing_date: s.file_date,
      cik,
      company: s.display_names[0] ?? null,
      file_type: s.file_type ?? null,
      file_description: s.file_description ?? null,
      document,
      period_ending: s.period_ending ?? null,
      citation: { accession_no: accession, url: filingCitationUrl(Number(cik), accession, document) },
    });
  }

  const total = body.total ?? null;
  const nextFrom = from + consumed;
  const hasMore = total !== null && consumed > 0 && nextFrom < total.value;
  const cursor = hasMore
    ? await encodeSignedCursor(ctx.cursorSecret, { fhash, from: nextFrom })
    : null;

  const output: SearchFilingsOutput = {
    query,
    hits,
    cursor,
    total_estimated: total?.value ?? null,
    total_relation: total?.relation ?? null,
    cache_hit: page.cacheHit,
  };
  return { output, cacheHit: page.cacheHit, upstreamCount: page.upstreamCount };
}

/** Canonical params projection for the audit hash (invariant #3) — hashed, never stored raw. */
export async function auditParamsHash(rawInput: unknown): Promise<string> {
  const p = searchFilingsInput.safeParse(rawInput);
  const base = p.success
    ? {
        query: p.data.query.trim(),
        forms: p.data.forms ?? null,
        date_from: p.data.date_from ?? null,
        date_to: p.data.date_to ?? null,
        limit: p.data.limit,
        has_cursor: p.data.cursor !== undefined,
      }
    : { invalid: true };
  return paramsHash(base);
}
