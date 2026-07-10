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
 * Table-of-contents discrimination (see {@link markTocEntries}).
 *
 * A real 10-K/10-Q lists its items twice in the leading byte window: once in the
 * table of contents (a tight run of "Item N — Title — page-number" rows) and once as the
 * actual section headings, each followed by the section body. Keying on the FIRST "Item 1A"
 * match returns the TOC entry sliced to the next TOC item — a ~25-char stub — instead of
 * the section prose. The distinguishing structural signal that survives real filings: TOC
 * entries appear as a LONG run of item headings packed tightly together, whereas a real
 * heading is separated from the next item heading by the section's body text.
 *
 * `TOC_MAX_GAP` — two adjacent item headings closer than this (in stripped-markdown chars)
 * are "linked". Sized above the longest observed TOC title-row gap (Apple's longest is
 * ~123 chars) with margin; real section bodies are thousands of chars, far above it.
 * `TOC_MIN_RUN` — a linked run at least this long is a table of contents, not a handful of
 * genuinely short consecutive sections. A real 10-K TOC lists ~15–20 items in one run; a
 * body region rarely chains this many short sections. Both are deliberately generous: the
 * run-length requirement, not the gap, is what prevents a few short real sections (e.g.
 * "Item 1B. None.") from being misread as a TOC.
 */
const TOC_MAX_GAP = 300;
const TOC_MIN_RUN = 6;

/**
 * Flag which item-heading matches belong to a table-of-contents cluster: any maximal run of
 * `TOC_MIN_RUN`+ consecutive headings each within `TOC_MAX_GAP` of the next. The last match
 * has no successor, so it is treated as isolated (gap = ∞) and never flagged on its own.
 */
function markTocEntries(matches: { idx: number; label: string }[]): boolean[] {
  const toc = new Array<boolean>(matches.length).fill(false);
  const gapAfter = (k: number): number =>
    k + 1 < matches.length ? matches[k + 1]!.idx - matches[k]!.idx : Infinity;
  let i = 0;
  while (i < matches.length) {
    let j = i;
    while (j + 1 < matches.length && gapAfter(j) <= TOC_MAX_GAP) j++;
    if (j - i + 1 >= TOC_MIN_RUN) for (let k = i; k <= j; k++) toc[k] = true;
    i = j + 1;
  }
  return toc;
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
  const matches: { idx: number; label: string }[] = [];
  while ((m = ITEM_HEADING_RE.exec(md)) !== null) {
    matches.push({ idx: m.index, label: m[1]!.trim() });
  }
  // Skip table-of-contents entries (a tight run of item headings) and anchor on the real
  // section heading, whose body text separates it from the next item heading. If only TOC
  // entries for the wanted label are present, the real heading is beyond this window — report
  // it missing so the caller pages forward via the continuation cursor.
  const isToc = markTocEntries(matches);
  for (let k = 0; k < matches.length; k++) {
    const mk = matches[k]!;
    if (isToc[k]) continue;
    if (mk.label.toLowerCase().replace(/\s+/g, " ") === wanted) {
      start = mk.idx;
      startLabel = mk.label;
      nextStart = k + 1 < matches.length ? matches[k + 1]!.idx : md.length;
      break;
    }
  }

  if (start === -1) {
    return { markdown: "", sectionLabel: null, sectionMissing: true };
  }
  const body = md.slice(start, nextStart).trim().slice(0, maxChars);
  return { markdown: body, sectionLabel: startLabel, sectionMissing: false };
}
