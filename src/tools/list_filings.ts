import { z } from "zod";
import { KV_TTL_SECONDS } from "../edgar/config";
import { padCik10 } from "../edgar/cik";
import { EntityNotFound, QueryInvalid, UpstreamUnavailable } from "../edgar/errors";
import { paramsHash } from "../util/ids";
import { decodeSignedCursor, encodeSignedCursor } from "../util/cursor";
import { filingCitationUrl } from "./citation";
import type { ToolContext } from "./context";

/**
 * Tool: list_filings — list a company's SEC filings, filtered by form type and date range,
 * with a citation per filing (docs/tool-manifest.md).
 *
 * Transport-agnostic pure tool logic + Zod schemas, exercised by vitest-pool-workers and a
 * dev-only Hono route now; mounts under /mcp only after the invariant-#6 connector spike.
 * Read-only, idempotent, keyless.
 *
 * Fan-out (invariant #10): exactly ONE uncached fetch — the KV-cached `/submissions` doc.
 * We read only `filings.recent` (the latest ~1000 filings) and page within it via the
 * cursor; the older `filings.files` history pages are a deliberate v0.5 non-goal (a wider
 * fan-out that would need its own bounded fetch), recorded for a later slice.
 */
export const listFilingsInput = z.object({
  cik: z.string().regex(/^\d{1,10}$/, "cik must be 1–10 digits"),
  forms: z.array(z.string()).optional(),
  date_from: z.string().date().optional(),
  date_to: z.string().date().optional(),
  limit: z.number().int().positive().max(100).default(20),
  cursor: z.string().optional(),
});
export type ListFilingsInput = z.input<typeof listFilingsInput>;

export interface FilingRef {
  accession_no: string;
  form: string;
  filing_date: string;
  report_date: string | null;
  primary_document: string | null;
  description: string | null;
  size: number | null;
  is_xbrl: boolean;
  citation: { accession_no: string; url: string };
}

export interface ListFilingsOutput {
  cik: string;
  name: string;
  filings: FilingRef[];
  cursor: string | null;
  /** How many filings in the recent slice matched the filters (not just this page). */
  total_matched: number;
  cache_hit: boolean;
}

/**
 * Signed continuation cursor. Carries the pagination offset AND the filter snapshot it
 * belongs to, plus the cik it was minted for — so a page cannot silently shift filters and
 * a cursor cannot be replayed against a different company (verified below). See util/cursor.
 */
const cursorShape = z.object({
  cik: z.string().regex(/^\d{10}$/),
  offset: z.number().int().nonnegative(),
  forms: z.array(z.string()).nullable(),
  date_from: z.string().nullable(),
  date_to: z.string().nullable(),
});

/** `/submissions` shape we consume (parse-don't-validate the untrusted upstream). */
const submissionsSchema = z.object({
  name: z.string(),
  filings: z.object({
    recent: z.object({
      accessionNumber: z.array(z.string()),
      filingDate: z.array(z.string()),
      reportDate: z.array(z.string()).default([]),
      form: z.array(z.string()),
      primaryDocument: z.array(z.string()).default([]),
      primaryDocDescription: z.array(z.string()).default([]),
      size: z.array(z.number()).default([]),
      isXBRL: z.array(z.number()).default([]),
    }),
  }),
});

function submissionsUrl(cik10: string): URL {
  return new URL(`https://data.sec.gov/submissions/CIK${cik10}.json`);
}

interface Filters {
  offset: number;
  forms: string[] | null;
  dateFrom: string | null;
  dateTo: string | null;
}

export async function listFilings(
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ output: ListFilingsOutput; cacheHit: boolean; upstreamCount: number }> {
  const parsed = listFilingsInput.safeParse(rawInput);
  if (!parsed.success) throw new QueryInvalid(parsed.error.issues[0]?.message ?? "invalid params");
  const input = parsed.data;
  const cik10 = padCik10(input.cik);

  // A valid cursor is authoritative for offset + filters (keeps a paged sequence stable);
  // its cik must match this request's, or the cursor belongs to a different company.
  let filters: Filters = {
    offset: 0,
    forms: input.forms ?? null,
    dateFrom: input.date_from ?? null,
    dateTo: input.date_to ?? null,
  };
  if (input.cursor) {
    const cur = await decodeSignedCursor(ctx.cursorSecret, input.cursor, cursorShape);
    if (cur.cik !== cik10) throw new QueryInvalid("cursor does not belong to this cik");
    filters = { offset: cur.offset, forms: cur.forms, dateFrom: cur.date_from, dateTo: cur.date_to };
  }

  const sub = await ctx.client.fetchHotJson(submissionsUrl(cik10), {
    kvKey: `sub:CIK${cik10}`,
    ttlSeconds: KV_TTL_SECONDS.submissions,
    notFound: () => new EntityNotFound(`no EDGAR entity for CIK ${cik10}`),
  });
  const parsedSub = submissionsSchema.safeParse(sub.json);
  if (!parsedSub.success) throw new UpstreamUnavailable("submissions has unexpected shape");
  const recent = parsedSub.data.filings.recent;
  const cikInt = Number(cik10);

  const formSet = filters.forms ? new Set(filters.forms.map((f) => f.toUpperCase())) : null;
  const matched: FilingRef[] = [];
  for (let i = 0; i < recent.accessionNumber.length; i++) {
    const accession = recent.accessionNumber[i]!;
    const form = recent.form[i];
    const filingDate = recent.filingDate[i];
    // Parallel-array desync (never happens in real SEC data) → skip rather than mis-zip.
    if (form === undefined || filingDate === undefined) continue;
    if (formSet && !formSet.has(form.toUpperCase())) continue;
    if (filters.dateFrom && filingDate < filters.dateFrom) continue;
    if (filters.dateTo && filingDate > filters.dateTo) continue;

    const primaryDocument = recent.primaryDocument[i] || null;
    matched.push({
      accession_no: accession,
      form,
      filing_date: filingDate,
      report_date: recent.reportDate[i] || null,
      primary_document: primaryDocument,
      description: recent.primaryDocDescription[i] || null,
      size: recent.size[i] ?? null,
      is_xbrl: recent.isXBRL[i] === 1,
      citation: { accession_no: accession, url: filingCitationUrl(cikInt, accession, primaryDocument) },
    });
  }

  const page = matched.slice(filters.offset, filters.offset + input.limit);
  const nextOffset = filters.offset + page.length;
  const cursor =
    nextOffset < matched.length
      ? await encodeSignedCursor(ctx.cursorSecret, {
          cik: cik10,
          offset: nextOffset,
          forms: filters.forms,
          date_from: filters.dateFrom,
          date_to: filters.dateTo,
        })
      : null;

  const output: ListFilingsOutput = {
    cik: cik10,
    name: parsedSub.data.name,
    filings: page,
    cursor,
    total_matched: matched.length,
    cache_hit: sub.cacheHit,
  };
  return { output, cacheHit: sub.cacheHit, upstreamCount: sub.upstreamCount };
}

/** Canonical params projection for the audit hash (invariant #3) — no query text stored raw. */
export async function auditParamsHash(rawInput: unknown): Promise<string> {
  const p = listFilingsInput.safeParse(rawInput);
  const base = p.success
    ? {
        cik: p.data.cik,
        forms: p.data.forms ?? null,
        date_from: p.data.date_from ?? null,
        date_to: p.data.date_to ?? null,
        limit: p.data.limit,
        has_cursor: p.data.cursor !== undefined,
      }
    : { invalid: true };
  return paramsHash(base);
}
