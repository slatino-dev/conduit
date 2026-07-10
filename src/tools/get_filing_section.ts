import { z } from "zod";
import {
  ACCESSION_RE,
  CIK_RE,
  DEFAULT_SECTION,
  DOC_NAME_RE,
  MAX_SECTION,
  WINDOW_BYTES,
} from "../edgar/config";
import { FilingNotFound, PayloadTooLarge, QueryInvalid, SectionNotFound } from "../edgar/errors";
import { padCik10 } from "../edgar/cik";
import { extractSection } from "../extraction/section";
import { paramsHash } from "../util/ids";
import { decodeSignedCursor, encodeSignedCursor } from "../util/cursor";
import type { ToolContext } from "./context";

/**
 * Tool: get_filing_section — fetch one bounded section of a filing as markdown with a
 * citation (docs/tool-manifest.md; ARCHITECTURE invariant #11).
 *
 * Transport-agnostic: this module is pure tool logic + Zod schemas. It is exercised by
 * vitest-pool-workers and a dev-only Hono route now; it mounts under /mcp only after the
 * invariant-#6 connector spike + [SECURITY/Opus] posture. Read-only, idempotent, keyless.
 *
 * ARCHIVE FOLDER CIK: SEC stores a filing under the SUBJECT company's CIK, which equals
 * the accession-number prefix only for self-filers (Apple: 0000320193-… → 320193 ✓). For
 * agent-filed companies the prefix is the FILER/agent CIK, not the folder (Microsoft's 10-K
 * is 0000950170-… while its archive lives under company CIK 789019) — deriving the folder
 * from the prefix there 404s. The caller therefore supplies the authoritative `cik`, which
 * list_filings and search_filings already surface on every result (their citation URL is
 * built from the resolved company CIK). When `cik` is omitted the tool falls back to the
 * accession-prefix derivation, which remains correct for self-filers. The resolved folder
 * CIK rides the continuation cursor so paged calls need not re-supply it.
 */

export const getFilingSectionInput = z.object({
  accession_no: z.string().regex(ACCESSION_RE, "accession must match \\d{10}-\\d{2}-\\d{6}"),
  // Authoritative archive-folder CIK (as surfaced by list_filings/search_filings). Charset-
  // gated (invariant #2) before it can reach a /Archives path; optional so self-filer callers
  // may still pass only an accession. See the ARCHIVE FOLDER CIK note above.
  cik: z.string().regex(CIK_RE, "cik must be 1–10 digits").optional(),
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

/**
 * Opaque continuation cursor: carries the resolved document so warm pages skip index.json,
 * and the resolved archive-folder CIK so paged calls stay under the correct folder without
 * the caller re-supplying `cik`. `folder_cik` is optional for backward compatibility — a
 * cursor minted without it (self-filer path) falls back to accession-prefix derivation.
 */
interface CursorState {
  byte_offset: number;
  window_bytes: number;
  document: string;
  folder_cik?: number;
}

const cursorShape = z.object({
  byte_offset: z.number().int().nonnegative(),
  window_bytes: z.number().int().positive().max(WINDOW_BYTES),
  document: z.string().regex(DOC_NAME_RE),
  folder_cik: z.number().int().nonnegative().optional(),
});

/**
 * Continuation cursors are HMAC-signed (shared {@link encodeSignedCursor}). This is an
 * INTEGRITY boundary: `byte_offset` is only ever a value the server itself minted (offset
 * + windowBytes, emitted only while the real document has more bytes). Without the
 * signature a crafted cursor carrying a huge `byte_offset` would make the client
 * stream-and-discard the whole document (one full-doc SEC download per request) — a
 * per-request amplification against the shared 10 req/s budget. A forged/mutated cursor
 * fails verification and is rejected as QueryInvalid BEFORE any fetch. `encodeCursor` is
 * kept as this tool's named wrapper (its signature is part of the test surface).
 */
export function encodeCursor(secret: string, s: CursorState): Promise<string> {
  return encodeSignedCursor(secret, s);
}
function decodeCursor(secret: string, raw: string): Promise<CursorState> {
  return decodeSignedCursor(secret, raw, cursorShape);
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

/**
 * Resolve the archive-folder CIK: an explicit caller-supplied `cik` is authoritative
 * (charset-gated via {@link padCik10} before it can reach a path); otherwise derive it from
 * the accession prefix (correct for self-filers). Returned unpadded, as SEC /Archives paths use.
 */
function resolveFolderCik(accession: string, cik: string | undefined): number {
  return cik !== undefined ? Number(padCik10(cik)) : CIK_FROM_ACCESSION(accession);
}

function archivesDocUrl(cik: number, accession: string, document: string): URL {
  return new URL(`https://www.sec.gov/Archives/edgar/data/${cik}/${accNoDash(accession)}/${document}`);
}
function indexJsonUrl(cik: number, accession: string): URL {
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

export type { ToolContext };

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
  // Folder CIK: explicit `cik` (or, on a paged call, the one the cursor carried) is
  // authoritative; else derive from the accession prefix. Resolved before any fetch so both
  // index.json and the document window are read from the same archive folder.
  let folderCik = resolveFolderCik(input.accession_no, input.cik);
  let indexUpstream = 0;

  if (input.cursor) {
    const cur = await decodeCursor(ctx.cursorSecret, input.cursor);
    offset = cur.byte_offset;
    windowBytes = cur.window_bytes;
    document = cur.document; // resolved on the first page — warm pages skip index.json
    // Stay under the same folder. The cursor is HMAC-signed (server-minted), but re-run the
    // CIK charset gate uniformly (invariant #2) before it reaches a path segment.
    if (cur.folder_cik !== undefined) folderCik = Number(padCik10(cur.folder_cik));
  }

  // Resolve the primary document if the caller did not name one (first page only).
  if (!document) {
    const idx = await ctx.client.fetchIndexJson(indexJsonUrl(folderCik, input.accession_no));
    document = pickPrimaryDocument(idx.json);
    indexUpstream = idx.upstreamCount;
  }

  const docUrl = archivesDocUrl(folderCik, input.accession_no, document);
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
        folder_cik: folderCik,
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
        cik: p.data.cik ?? null,
        document: p.data.document ?? null,
        section: p.data.section ?? null,
        max_chars: p.data.max_chars,
        has_cursor: p.data.cursor !== undefined,
      }
    : { invalid: true };
  return paramsHash(base);
}
