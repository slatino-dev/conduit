/**
 * Portable, pure-TS, single-pass HTML → markdown extractor over a bounded byte window.
 *
 * WHY BUILT, not forked (docs/research/oss-decisions.md): turndown / node-html-markdown
 * need a DOM (jsdom/DOMParser) — unavailable and non-portable on workerd. html-to-text
 * buffers the whole document. HTMLRewriter is workerd-native but NOT runnable in the Node
 * bench, so it cannot be the code path we measure. This extractor is deliberately
 * dependency-free and O(n) over exactly one window so the IDENTICAL bytes run in Node
 * (scripts/bench-extract.ts) and in workerd (tests + Worker). HTMLRewriter stays the
 * recorded Phase-1 swap option if deployed numbers ever demand it.
 *
 * Invariant #11: extraction only ever decodes + scans ONE window (≤ WINDOW_BYTES). It
 * never parses a full document and never scans past the window it was handed.
 */

/** Tags whose entire content is dropped (never markdown). */
const DROP_BLOCKS = ["script", "style", "head"];

/**
 * Item-heading detector for 10-K/10-Q sections, e.g. "Item 1A.", "ITEM 7A". Tolerates a
 * leading markdown heading prefix ("## ") since <h1-6> open tags become "## " in the
 * stripped markdown. Group 1 is the normalized label.
 */
const ITEM_HEADING_RE = /(?:^|\n)[ \t]*#{0,6}[ \t]*(item\s+\d{1,2}[a-z]?)\b/gi;

/**
 * Table-of-contents discrimination — a COMPARATIVE mechanism.
 *
 * A real 10-K/10-Q lists its items twice in the leading byte window: once in the table of
 * contents and once as the actual section headings, each followed by the section body.
 * Keying on the FIRST "Item 1A" match returns the TOC entry — a title/page-number stub —
 * instead of the section prose.
 *
 * No purely LOCAL shape gate can split a TOC row from a real heading: a modern iXBRL TOC is
 * linked titles with no page column, so after stripping the row is exactly "Item 1A. Risk
 * Factors" — byte-identical to the real heading. The surviving signal is ORDER: the TOC lists
 * the label BEFORE the real heading, so the real occurrence comes after any TOC copy.
 *
 * Selection bounds the section to the LAST CONSECUTIVE SAME-LABEL RUN of the wanted label (see
 * the run loop at the call site). A run is a maximal block of adjacent same-label matches, so:
 *   - "Item 1A. Risk Factors (continued)" running headers paging a section across pages share
 *     the label (the normalizer drops "(continued)") and MERGE into one run — the whole section
 *     is returned head-to-tail, not just the last page (a naive last-occurrence pick truncated
 *     to the tail fragment). Within the run the anchor is its first floor-clearing member, so a
 *     leading title-only row or a trailing body cross-reference ("Item 1A above should be read
 *     together…") never hijacks the bound.
 *   - a TOC copy is a SEPARATE earlier run: it is either split off by the different-label TOC
 *     rows that follow it, or — when it is the lone last TOC row that absorbed the post-TOC
 *     front matter as a spurious body — demoted below the floor by the effective-score rule.
 * Local shape detection (dot leaders, or a page number alone on the final line) still hard-
 * demotes a shape-y row to a zero body score. When no run qualifies the section is reported
 * missing so the caller pages forward via the cursor — never a TOC row behind a citation.
 *
 * Accepted residuals (documented; the roadmap fix is a style-aware stripper that emits a
 * heading marker only for font-weight≥700 headings — real section heads are bold, TOC entries
 * are normal-weight links — gated on the p95≤5ms/512KB extraction bench; see BUILD-PLAN Phase 2):
 *   1. Same-label-later (WRONG CONTENT, narrow). A LINE-START "Item N …" reference inside a
 *      LATER section — e.g. an exhibit-index or incorporation-by-reference row — forms a
 *      separate later run that, being last, wins and returns that later section's text under
 *      the wanted label. Inherited from the order premise (the real heading is normally the
 *      last run). Narrow: requires the reference to begin a line (not a mid-line "see Item 7")
 *      and to clear the body floor; most exposed are Item 1A / Item 7 referenced from Item 8
 *      or Part III. Fails toward WRONG content, unlike the others.
 *   2. Different-label truncation (SAFE, pre-existing). A LINE-START different-label reference
 *      inside a body ("Item 7 of this report contains…") ends the run early, so the section
 *      returns a correct head but a truncated tail. Safe direction — never another section's
 *      prose, and the omitted tail pages in via the cursor.
 *   3. Single lone TOC entry. A window containing ONE item heading (a TOC entry whose real
 *      heading is beyond the window, with no sibling TOC rows before it) is byte-identical to
 *      a lone real heading reached by paging, so it is left anchoring rather than risk hiding a
 *      real paged section. Does not occur in real filings, whose windows carry a multi-row TOC
 *      plus front matter (handled) — see the tests.
 */
/** Minimum body-prose length (chars after the heading's title line) for a confident anchor. */
const MIN_ANCHOR_BODY = 3;
/** Dot leaders connecting a TOC title to its page number, e.g. "....." or ". . .". */
const DOT_LEADER_RE = /\.{3,}|(?:\.\s+){2,}\./;
/** A page number ALONE on the final line — the TOC page column after stripping (not an
 *  in-sentence number, which has no preceding line break). */
const PAGE_ON_OWN_LINE_RE = /\n[ \t]*\d{1,4}[ \t]*$/;

/**
 * Body-prose score for a heading match: the length of the text AFTER the heading's own title
 * line, up to the next item heading. A real section (even a one-liner like "Not applicable.")
 * has body text on a following line; a TOC row is a single title line (score 0). A shape-y
 * row — dot leaders, or a page number alone on the final line — is hard-demoted to 0 so it
 * stays below the anchor floor even if a wrapped title inflates its raw length. The score
 * also marks a heading as "title-only" (0), which the isTocCopy rule uses to spot the tail of
 * a table-of-contents run.
 */
function bodyProseScore(between: string): number {
  const trimmed = between.trim();
  if (DOT_LEADER_RE.test(trimmed) || PAGE_ON_OWN_LINE_RE.test(trimmed)) return 0;
  const nl = trimmed.indexOf("\n");
  return nl === -1 ? 0 : trimmed.slice(nl + 1).trim().length;
}

/**
 * Leading item reference in a caller-supplied section label: an optional "item" prefix
 * followed by the item number ("1", "1A", "7A"). Anchored at the start so trailing section
 * title text ("Item 1A. Risk Factors") and a bare number ("1A") both reduce to the number.
 */
const ITEM_LABEL_RE = /^\s*(?:item\s+)?(\d{1,2}[a-z]?)\b/i;

/**
 * Normalize a caller's `section` label to the canonical `item N[a-z]?` form used to match
 * extracted headings: case-insensitive, whitespace-collapsed, with any trailing section
 * title or punctuation dropped — so "Item 1A. Risk Factors", "ITEM 1A", and bare "1A" all
 * become "item 1a". A label that does not lead with an item reference (e.g. "cover",
 * "Risk Factors", or junk) is returned cleaned-but-unchanged so it simply fails to match a
 * heading — normalization never coerces a non-item string onto a real section. The output
 * is only ever compared for string equality against extracted heading labels; it is never
 * interpolated into a URL path or a constructed regex, so there is no injection surface.
 */
export function canonicalizeSectionLabel(section: string): string {
  const cleaned = section.trim().toLowerCase().replace(/\s+/g, " ");
  const m = ITEM_LABEL_RE.exec(cleaned);
  return m ? `item ${m[1]!.toLowerCase()}` : cleaned;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#160": " ",
  "#8217": "’",
  "#8216": "‘",
  "#8220": "“",
  "#8221": "”",
  "#8212": "—",
  "#8211": "–",
  "#38": "&",
  "#39": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#?\w+);/g, (m, name: string) => {
    const hit = ENTITIES[name.toLowerCase()];
    if (hit !== undefined) return hit;
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code < 0x110000) return String.fromCodePoint(code);
    }
    return m;
  });
}

/**
 * Strip one HTML window to markdown-ish text in a single pass. Block tags become
 * newlines; inline tags are dropped; script/style/head content is skipped. Stops early
 * once `stopAt` chars have been produced (used when no section search is needed).
 */
export function htmlWindowToMarkdown(html: string, stopAt = Infinity): string {
  const out: string[] = [];
  let produced = 0;
  let i = 0;
  const n = html.length;

  const push = (text: string) => {
    if (produced >= stopAt) return;
    // Truncate the chunk to the remaining budget so one big text node can't blow past
    // stopAt (the no-section early-stop path). Section search passes stopAt=Infinity.
    if (produced + text.length > stopAt) text = text.slice(0, stopAt - produced);
    out.push(text);
    produced += text.length;
  };

  while (i < n && produced < stopAt) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      push(decodeEntities(html.slice(i)));
      break;
    }
    if (lt > i) push(decodeEntities(html.slice(i, lt)));

    // Comment?
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }

    const gt = html.indexOf(">", lt);
    if (gt === -1) {
      // Truncated tag at the window edge — drop the remainder rather than emit markup.
      break;
    }
    const rawTag = html.slice(lt + 1, gt);
    const tagName = rawTag.replace(/^\//, "").split(/[\s/>]/, 1)[0]!.toLowerCase();

    if (DROP_BLOCKS.includes(tagName) && rawTag[0] !== "/") {
      // Skip to the matching close tag (or window end).
      const close = html.toLowerCase().indexOf(`</${tagName}`, gt);
      const closeGt = close === -1 ? -1 : html.indexOf(">", close);
      i = closeGt === -1 ? n : closeGt + 1;
      continue;
    }

    // Block-ish tags → newline; headings get a markdown prefix on open.
    if (/^h[1-6]$/.test(tagName)) {
      push(rawTag[0] === "/" ? "\n" : "\n## ");
    } else if (["p", "div", "br", "tr", "li", "table", "thead", "tbody", "section", "article"].includes(tagName)) {
      push("\n");
    } else if (["td", "th"].includes(tagName) && rawTag[0] !== "/") {
      push(" ");
    }
    // All other inline tags: dropped (emit nothing).
    i = gt + 1;
  }

  // Normalise whitespace without a global regex over the whole buffer per char:
  return out
    .join("")
    .replace(/[ \t\u00a0]+/g, " ") // collapse spaces (incl. non-breaking)
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ExtractResult {
  /** Section-bounded (or window) markdown, already capped to maxChars. */
  markdown: string;
  /** The heading matched when a section was requested and found. */
  sectionLabel: string | null;
  /** True when a section was requested but not present in this window. */
  sectionMissing: boolean;
}

/**
 * Extract a section (if requested) or the leading window content, capped to maxChars.
 *
 * - No `section`: convert the window and return the first `maxChars` chars (early-stops
 *   the strip pass — cheapest path).
 * - `section` requested: convert the FULL window (worst case — the bench's measured
 *   path), locate the item heading, slice from it to the next item heading, cap to
 *   maxChars. Not found → sectionMissing (the tool raises SectionNotFound, telling the
 *   caller continuation via cursor is possible).
 */
export function extractSection(
  html: string,
  opts: { maxChars: number; section?: string | undefined },
): ExtractResult {
  const { maxChars, section } = opts;

  if (!section) {
    const md = htmlWindowToMarkdown(html, maxChars);
    return { markdown: md.slice(0, maxChars), sectionLabel: null, sectionMissing: false };
  }

  const md = htmlWindowToMarkdown(html); // full window scan — worst case
  const wanted = canonicalizeSectionLabel(section);

  ITEM_HEADING_RE.lastIndex = 0;
  let start = -1;
  let startLabel: string | null = null;
  let nextStart = md.length;
  let m: RegExpExecArray | null;
  // `end` is the offset just past the matched label, so the between-heading span used for the
  // TOC/anchor test excludes the "Item N" token itself (its title + body remain). `score` is
  // the body-prose length; `norm` is the lowercased label for equality against `wanted`.
  interface Span {
    idx: number;
    end: number;
    label: string;
    norm: string;
    spanEnd: number;
    score: number;
  }
  const rawMatches: { idx: number; end: number; label: string }[] = [];
  while ((m = ITEM_HEADING_RE.exec(md)) !== null) {
    rawMatches.push({ idx: m.index, end: m.index + m[0].length, label: m[1]!.trim() });
  }
  const spans: Span[] = rawMatches.map((mk, k) => {
    const spanEnd = k + 1 < rawMatches.length ? rawMatches[k + 1]!.idx : md.length;
    return {
      ...mk,
      norm: mk.label.toLowerCase().replace(/\s+/g, " "),
      spanEnd,
      score: bodyProseScore(md.slice(mk.end, spanEnd)),
    };
  });

  // Occurrence counts per label — a lone occurrence is the only signal that can distinguish a
  // beyond-window TOC row from a real section (see the effective-score rule below).
  const labelCount = new Map<string, number>();
  for (const s of spans) labelCount.set(s.norm, (labelCount.get(s.norm) ?? 0) + 1);

  // Effective score demotes the last TOC row whose real heading is beyond the window: a LONE
  // occurrence that tails a title-only run (its predecessor heading scored 0 — a TOC row sat
  // directly before it) is a TOC entry whose "body" is absorbed front matter, not section
  // prose. Duplicated labels are never demoted here (their real heading is in the window and is
  // resolved by run selection), so continuation headers and cross-references are unaffected.
  const effScore = (k: number): number => {
    const s = spans[k]!;
    if (labelCount.get(s.norm) === 1 && k > 0 && spans[k - 1]!.score === 0) return 0;
    return s.score;
  };

  // Bound the section to the LAST CONSECUTIVE SAME-LABEL RUN of the wanted label. A run is a
  // maximal block of adjacent same-label matches — any different-label heading breaks it — so
  // "(continued)" running headers (the normalizer drops "(continued)") merge into one run and
  // the whole multi-page section is returned head-to-tail, while a TOC copy (always separated
  // from the real heading by other TOC rows, or demoted below the floor when it is the lone
  // last row) forms an earlier, separate run. Within the chosen run the anchor is its FIRST
  // member that clears the floor, so leading title-only rows and a trailing body cross-reference
  // never hijack the bound. The LAST run with a qualifying member wins; none → missing.
  for (let k = 0; k < spans.length; ) {
    if (spans[k]!.norm !== wanted) {
      k++;
      continue;
    }
    let j = k;
    while (j + 1 < spans.length && spans[j + 1]!.norm === wanted) j++;
    for (let t = k; t <= j; t++) {
      if (effScore(t) >= MIN_ANCHOR_BODY) {
        start = spans[t]!.idx;
        startLabel = spans[t]!.label;
        nextStart = j + 1 < spans.length ? spans[j + 1]!.idx : md.length;
        break;
      }
    }
    k = j + 1;
  }

  if (start === -1) {
    return { markdown: "", sectionLabel: null, sectionMissing: true };
  }
  const body = md.slice(start, nextStart).trim().slice(0, maxChars);
  return { markdown: body, sectionLabel: startLabel, sectionMissing: false };
}
