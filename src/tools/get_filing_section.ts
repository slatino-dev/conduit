import { z } from "zod";
import {
  ACCESSION_RE,
  CIK_RE,
  DEFAULT_SECTION,
  DOC_NAME_RE,
  MAX_SECTION,
  WINDOW_BYTES,
} from "../edgar/config";
import { EdgarClient } from "../edgar/client";
import { FilingNotFound, PayloadTooLarge, QueryInvalid, SectionNotFound } from "../edgar/errors";
import { extractSection } from "../extraction/section";
import { hmacHex, paramsHash, timingSafeEqualHex } from "../util/ids";

/**
 * Tool: get_filing_section — fetch one bounded section of a filing as markdown with a
 * citation (docs/tool-manifest.md; ARCHITECTURE invariant #11).
 *
 * Transport-agnostic: this module is pure tool logic + Zod schemas. It is exercised by
 * vitest-pool-workers and a dev-only Hono route now; it mounts under /mcp only after the
 * invariant-#6 connector spike + [SECURITY/Opus] posture. Read-only, idempotent, keyless.
 *
 * KNOWN SLICE LIMITATION (documented, deferred): the folder CIK is derived from the
 * accession prefix. That is the FILER's CIK — correct for self-filers (Apple:
 * 0000320193-… → 320193 ✓) but NOT for agent-filed companies (Microsoft's 10-K is
 * 0000950170-… while its archive lives under company CIK 789019), which therefore 404 →
 * FilingNotFound here. Full CIK resolution arrives with list_filings/resolve_company in
 * a later slice (confirmed live 2026-07-08).
 */

export const getFilingSectionInput = z.object({
  accession_no: z.string().regex(ACCESSION_RE, "accession must match \\d{10}-\\d{2}-\\d{6}"),
  document: z.string().regex(DOC_NAME_RE).optional(),
  section: z.string().min(1).max(64).optional(),
  max_chars: z.number().int().positive().max(MAX_SECTION).default(DEFAULT_SECTION),
  cursor: z.string().optional(),
});
export type GetFilingSectionInput = z.input<typeof getFilingSectionInput>;

export interface GetFilingSectionOutput {
  accession_no: string;
  document: string;
  section_label: string | null;
  window_descriptor: string | null;
  content_markdown: string;
  citation: { accession_no: string; url: string };
  cursor: string | null;
  window: { start_byte: number; end_byte: number; total_bytes: number | null };
  cache_hit: boolean;
}

/** Opaque continuation cursor: carries the resolved document so warm pages skip index.json. */
interface CursorState {
  byte_offset: number;
  window_bytes: number;
  document: string;
}

const cursorShape = z.object({
  byte_offset: z.number().int().nonnegative(),
  window_bytes: z.number().int().positive().max(WINDOW_BYTES),
  document: z.string().regex(DOC_NAME_RE),
});

/**
 * Cursors are HMAC-SIGNED with the per-deployment secret (the client-id HASH_SALT) and
 * carry the format `base64(payload).hexSig`. This is an INTEGRITY boundary, not just an
 * opaque encoding: a caller cannot forge or tamper a cursor, so `byte_offset` is only
 * ever a value the server itself minted (offset + windowBytes, emitted only while the
 * real document has more bytes). Without this, a crafted cursor carrying a huge
 * `byte_offset` would make the client stream-and-discard the entire document (one
 * full-doc SEC download per request) — a per-request amplification that drains the
 * shared 10 req/s EDGAR budget the posture protects. The signature closes that: a forged
 * or mutated cursor fails verification and is rejected as QueryInvalid BEFORE any fetch.
 */
export async function encodeCursor(secret: string, s: CursorState): Promise<string> {
  const payload = btoa(JSON.stringify(s));
  const sig = await hmacHex(secret, payload);
  return `${payload}.${sig}`;
}
async function decodeCursor(secret: string, raw: string): Promise<CursorState> {
  const dot = raw.lastIndexOf(".");
  if (dot <= 0 || dot === raw.length - 1) throw new QueryInvalid("cursor is malformed");
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = await hmacHex(secret, payload);
  // Reject forged/tampered cursors before any work — verify signature first.
  if (!timingSafeEqualHex(sig, expected)) throw new QueryInvalid("cursor signature invalid");
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(payload));
  } catch {
    throw new QueryInvalid("cursor is not decodable");
  }
  const r = cursorShape.safeParse(parsed);
  if (!r.success) throw new QueryInvalid("cursor payload is invalid");
  return r.data;
}

const CIK_FROM_ACCESSION = (accession: string): number => {
  const cik = accession.slice(0, 10);
  // Defense-in-depth (invariant #2): a path segment must pass the CIK charset gate. The
  // accession is already ACCESSION_RE-validated, so this is unreachable here — it is the
  // guard the caller-supplied-CIK tools will rely on.
  if (!CIK_RE.test(cik)) throw new QueryInvalid("CIK segment failed charset gate");
  return Number(cik);
};
const accNoDash = (accession: string): string => accession.replace(/-/g, "");

function archivesDocUrl(accession: string, document: string): URL {
  const cik = CIK_FROM_ACCESSION(accession);
  return new URL(`https://www.sec.gov/Archives/edgar/data/${cik}/${accNoDash(accession)}/${document}`);
}
function indexJsonUrl(accession: string): URL {
  const cik = CIK_FROM_ACCESSION(accession);
  return new URL(`https://www.sec.gov/Archives/edgar/data/${cik}/${accNoDash(accession)}/index.json`);
}

/** index.json directory shape (only the fields we use). */
const indexJsonSchema = z.object({
  directory: z.object({
    item: z.array(z.object({ name: z.string(), size: z.union([z.string(), z.number()]).optional() })),
  }),
});

/**
 * Pick the primary filing document from the accession folder listing: the largest
 * `.htm`/`.html` that is not the filing index, an XBRL viewer file (R\d+.htm), or a
 * financial-report render. Falls back to the first `.htm`.
 */
export function pickPrimaryDocument(indexJson: unknown): string {
  const parsed = indexJsonSchema.safeParse(indexJson);
  if (!parsed.success) throw new FilingNotFound("accession index has unexpected shape");
  const items = parsed.data.directory.item
    .filter((it) => /\.html?$/i.test(it.name))
    .filter((it) => !/-index\.html?$/i.test(it.name))
    .filter((it) => !/^R\d+\.htm/i.test(it.name))
    .filter((it) => !/^Financial_Report/i.test(it.name))
    .filter((it) => DOC_NAME_RE.test(it.name));
  if (items.length === 0) throw new FilingNotFound("no primary HTML document in accession folder");
  items.sort((a, b) => Number(b.size ?? 0) - Number(a.size ?? 0));
  return items[0]!.name;
}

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
   * Secret used to HMAC-sign continuation cursors (the deployment HASH_SALT). Required:
   * the tool can always emit a continuation cursor, so it always needs signing capability.
   * The dev route / /mcp pass the resolved salt; the same secret verifies cursors on the
   * next page. See {@link encodeCursor}.
   */
  cursorSecret: string;
}

/**
 * Run the tool. Throws typed {@link import("../edgar/errors").ConduitError}s; the caller
 * maps them (problem+json on the dev route). Writes exactly one audit row either way —
 * that write is done by the caller wrapper so both success and error paths are covered.
 */
export async function getFilingSection(
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ output: GetFilingSectionOutput; cacheHit: boolean; upstreamCount: number }> {
  const parsed = getFilingSectionInput.safeParse(rawInput);
  if (!parsed.success) throw new QueryInvalid(parsed.error.issues[0]?.message ?? "invalid params");
  const input = parsed.data;

  let offset = 0;
  let windowBytes = WINDOW_BYTES;
  let document = input.document;
  let indexUpstream = 0;

  if (input.cursor) {
    const cur = await decodeCursor(ctx.cursorSecret, input.cursor);
    offset = cur.byte_offset;
    windowBytes = cur.window_bytes;
    document = cur.document; // resolved on the first page — warm pages skip index.json
  }

  // Resolve the primary document if the caller did not name one (first page only).
  if (!document) {
    const idx = await ctx.client.fetchIndexJson(indexJsonUrl(input.accession_no));
    document = pickPrimaryDocument(idx.json);
    indexUpstream = idx.upstreamCount;
  }

  const docUrl = archivesDocUrl(input.accession_no, document);
  const win = await ctx.client.fetchWindow(docUrl, offset, windowBytes);

  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(win.bytes);
  const extracted = extractSection(text, { maxChars: input.max_chars, section: input.section });

  const startByte = offset;
  const endByte = offset + win.bytes.length - 1;
  const total = win.totalBytes;

  // More content? A full window means we likely didn't reach the end.
  const hasMore = win.bytes.length === windowBytes && (total === null || endByte + 1 < total);
  const nextCursor = hasMore
    ? await encodeCursor(ctx.cursorSecret, {
        byte_offset: offset + windowBytes,
        window_bytes: windowBytes,
        document,
      })
    : null;

  if (input.section && extracted.sectionMissing) {
    // Not an internal failure — tell the caller continuation via cursor is possible.
    throw new SectionNotFound(
      nextCursor
        ? `section "${input.section}" not in bytes ${startByte}–${endByte}; follow the cursor to continue`
        : `section "${input.section}" not found in this filing document`,
    );
  }

  // Defensive result cap (invariant #5) — extractSection already caps, this is belt-and-braces.
  if (extracted.markdown.length > input.max_chars) {
    throw new PayloadTooLarge(`section content exceeded max_chars=${input.max_chars}`);
  }

  const output: GetFilingSectionOutput = {
    accession_no: input.accession_no,
    document,
    section_label: extracted.sectionLabel,
    window_descriptor: input.section
      ? null
      : `bytes ${startByte}–${endByte}${total !== null ? ` of ${total}` : ""}`,
    content_markdown: extracted.markdown,
    citation: { accession_no: input.accession_no, url: docUrl.toString() },
    cursor: nextCursor,
    window: { start_byte: startByte, end_byte: endByte, total_bytes: total },
    // Reflects the document-window fetch (the dominant cost). Index-resolution cache
    // state is folded into upstreamCount, not here.
    cache_hit: win.cacheHit,
  };

  return {
    output,
    cacheHit: win.cacheHit,
    upstreamCount: indexUpstream + win.upstreamCount,
  };
}

/** Canonical params projection for the audit hash (invariant #3) — no PII, no bodies. */
export async function auditParamsHash(rawInput: unknown): Promise<string> {
  const p = getFilingSectionInput.safeParse(rawInput);
  const base = p.success
    ? {
        accession_no: p.data.accession_no,
        document: p.data.document ?? null,
        section: p.data.section ?? null,
        max_chars: p.data.max_chars,
        has_cursor: p.data.cursor !== undefined,
      }
    : { invalid: true };
  return paramsHash(base);
}
