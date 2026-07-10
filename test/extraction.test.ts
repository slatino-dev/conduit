import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { extractSection, htmlWindowToMarkdown } from "../src/extraction/section";

// The ~1MiB real Apple 10-K fixture, injected as a binding (workerd has no fs at runtime).
const aapl10kFixture = env.AAPL_10K_FIXTURE;
// A 300KB head slice of the same filing: cover + full TOC + real Item 1A heading + Item 1B.
const aapl10kHead = env.AAPL_10K_HEAD_FIXTURE;

/**
 * Extractor unit tests — pure, no network. Also the WORKERD EXECUTION PROOF: the same
 * extractor runs over the committed 1MiB real-filing fixture inside the workerd runtime
 * (this whole suite runs in vitest-pool-workers), proving the code path executes end to
 * end in the real runtime. In-runtime timing is NOT authoritative (workerd freezes
 * timers during CPU; local dev doesn't enforce the 10ms kill) — the authoritative CPU
 * numbers are scripts/bench-extract.ts. This asserts correctness + executability only.
 */
describe("htmlWindowToMarkdown", () => {
  it("strips tags, drops script/style, and decodes entities", () => {
    const html =
      "<div>Hello <b>world</b><script>var x=1;</script> &amp; <span>more</span></div><style>.a{}</style>";
    const md = htmlWindowToMarkdown(html);
    expect(md).toContain("Hello world");
    expect(md).toContain("&");
    expect(md).toContain("more");
    expect(md).not.toContain("var x=1");
    expect(md).not.toContain(".a{}");
    expect(md).not.toContain("<");
  });

  it("early-stops once stopAt chars are produced", () => {
    const html = "<p>" + "a".repeat(100000) + "</p>";
    const md = htmlWindowToMarkdown(html, 500);
    expect(md.length).toBeLessThanOrEqual(600); // bounded near stopAt (post-trim)
  });

  it("does not emit a truncated tag at the window edge", () => {
    const md = htmlWindowToMarkdown("<p>ok</p><div class=\"x");
    expect(md).toContain("ok");
    expect(md).not.toContain("<div");
  });
});

describe("extractSection", () => {
  it("returns leading window content capped to maxChars when no section given", () => {
    const html = "<p>" + "x".repeat(50000) + "</p>";
    const r = extractSection(html, { maxChars: 1000 });
    expect(r.sectionMissing).toBe(false);
    expect(r.sectionLabel).toBeNull();
    expect(r.markdown.length).toBeLessThanOrEqual(1000);
  });

  it("bounds a named Item section to the next Item heading", () => {
    const html = `
      <h2>Item 1. Business</h2><p>bus text</p>
      <h2>Item 1A. Risk Factors</h2><p>the risks are these</p><p>and more risk</p>
      <h2>Item 1B. Unresolved</h2><p>next section</p>`;
    const r = extractSection(html, { maxChars: 10000, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.sectionLabel?.toLowerCase()).toBe("item 1a");
    expect(r.markdown).toContain("the risks are these");
    expect(r.markdown).toContain("and more risk");
    expect(r.markdown).not.toContain("next section");
    expect(r.markdown).not.toContain("bus text");
  });

  it("accepts natural section-label aliases equivalently to the canonical label", () => {
    const html = `
      <h2>Item 1. Business</h2><p>bus text</p>
      <h2>Item 1A. Risk Factors</h2><p>the risks are these</p><p>and more risk</p>
      <h2>Item 1B. Unresolved</h2><p>next section</p>`;
    // Every one of these is a natural way a model or user names Item 1A; all must resolve to
    // the same section as the canonical short label — the live eval failed because only the
    // exact "Item 1A" was accepted (S02 passed "Item 1A. Risk Factors" and got SectionNotFound).
    for (const label of ["Item 1A", "item 1a", "Item 1A. Risk Factors", "ITEM 1A", " 1A "]) {
      const r = extractSection(html, { maxChars: 10000, section: label });
      expect(r.sectionMissing, `label=${JSON.stringify(label)}`).toBe(false);
      expect(r.sectionLabel?.toLowerCase(), `label=${JSON.stringify(label)}`).toBe("item 1a");
      expect(r.markdown, `label=${JSON.stringify(label)}`).toContain("the risks are these");
      expect(r.markdown).not.toContain("next section");
    }
  });

  it("does not coerce a non-item label into a section (garbage stays unmatched)", () => {
    const html = `<h2>Item 1A. Risk Factors</h2><p>the risks are these</p><h2>Item 1B. x</h2><p>n</p>`;
    // A label that does not lead with an item reference must not normalize onto a real
    // section — it simply fails to match (no injection path, no wrong-section content).
    for (const junk of ["definitely not a section", "'; DROP TABLE filings;--", "Risk Factors"]) {
      const r = extractSection(html, { maxChars: 10000, section: junk });
      expect(r.sectionMissing, `junk=${JSON.stringify(junk)}`).toBe(true);
    }
  });

  it("flags a section missing from the window", () => {
    const html = "<h2>Item 1. Business</h2><p>only business here</p>";
    const r = extractSection(html, { maxChars: 10000, section: "Item 7A" });
    expect(r.sectionMissing).toBe(true);
    expect(r.markdown).toBe("");
  });

  it("skips the table-of-contents entry and returns the REAL Item 1A body (regression: TOC stub)", () => {
    // Over the real Apple 10-K, "Item 1A" appears three times in the byte window: the TOC
    // entry (a tight run of item headings with page numbers), a mid-sentence prose
    // cross-reference, and the real "Item 1A. Risk Factors" body heading. The old extractor
    // keyed on the FIRST match — the TOC entry — and sliced to the very next TOC item,
    // returning a ~25-char stub ("Item 1A.\n\nRisk Factors\n\n5"). The fix must anchor on the
    // real heading and return substantive body prose bounded to the next section (Item 1B).
    const r = extractSection(aapl10kHead, { maxChars: 32 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.sectionLabel?.toLowerCase()).toBe("item 1a");
    // Real body prose, not the TOC stub.
    expect(r.markdown).toContain("The following summarizes");
    expect(r.markdown.length).toBeGreaterThan(1000); // stub was ~25 chars
    // Bounded to the section: the next heading's title (Item 1B) must NOT bleed in.
    expect(r.markdown).not.toContain("Unresolved Staff Comments");
    // And it is emphatically not the sliced-TOC stub the bug produced.
    expect(r.markdown).not.toBe("Item 1A.\n\nRisk Factors\n\n5");
  });

  it("executes over the committed 1MiB real Apple 10-K fixture (workerd proof)", () => {
    const text = aapl10kFixture;
    const t0 = performance.now();
    const r = extractSection(text, { maxChars: 32 * 1024 });
    const elapsed = performance.now() - t0;
    expect(r.markdown.length).toBeGreaterThan(100);
    expect(r.markdown.length).toBeLessThanOrEqual(32 * 1024);
    // Non-authoritative sanity log; the binding number is the bench + deployed Workers Logs.
    console.log(JSON.stringify({ workerd_extract_1mib_ms: Number(elapsed.toFixed(3)) }));
  });
});

/**
 * TOC discrimination — the four realistic shapes a fresh-context review reproduced against
 * the first TOC heuristic (run-length flagging), each of which either returned a TOC row as
 * body (wrong content behind an authoritative citation — the worst failure) or hid a real
 * section. The anchor test is a POSITIVE body signal + direct TOC-entry-shape detection, so
 * these are independent of run length and gaps. Principle: when in doubt, fail toward missing
 * (the caller pages via cursor), never toward returning a TOC row.
 */
describe("extractSection TOC discrimination", () => {
  it("shape 1 — a short (<6-entry) dot-leader TOC does not become the body", () => {
    // BLOCKER: a 10-Q Part I or a per-Part mini-TOC has ~4 entries; run-length never flags it.
    const html = `
      <div>TABLE OF CONTENTS</div>
      <div>Item 1. Business ................ 1</div>
      <div>Item 2. Properties ............. 10</div>
      <div>Item 3. Legal Proceedings ...... 12</div>
      <div>Item 7. MD&A ................... 28</div>
      <p>${"front matter ".repeat(40)}</p>
      <h2>Item 1. Business</h2><p>${"REAL_BUSINESS_BODY ".repeat(50)}</p>
      <h2>Item 2. Properties</h2><p>real props</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_BUSINESS_BODY");
    expect(r.markdown).not.toContain("................"); // not the dot-leader TOC row
  });

  it("shape 2 — a verbose-title TOC row (>300-char row) does not become the body", () => {
    // BLOCKER: long titles split the run below the flag threshold, so the TOC row itself was
    // returned. It is still a TOC entry: one line, no body prose, ends in a page number.
    const html = `
      <div>Item 1. Business ${"and subsidiaries and operations ".repeat(12)} 1</div>
      <div>Item 1A. Risk Factors ${"including market and credit conditions ".repeat(12)} 14</div>
      <div>Item 2. Properties ${"owned and leased worldwide ".repeat(12)} 26</div>
      <h2>Item 1A. Risk Factors</h2><p>${"REAL_RISK_BODY ".repeat(50)}</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_RISK_BODY");
    expect(r.markdown).not.toContain("including market and credit"); // not the verbose TOC row
  });

  it("shape 3 — a real heading within 300 chars of the TOC tail is NOT hidden", () => {
    // MAJOR regression the run-length code introduced: the real Item 1 (Business!) got absorbed
    // into the TOC run and reported missing. The body signal anchors it regardless of proximity.
    const html = `
      <div>Item 1. Business 1</div><div>Item 1A. Risk 5</div><div>Item 2. Props 20</div>
      <div>Item 3. Legal 25</div><div>Item 4. Mine 26</div><div>Item 5. Market 27</div>
      <h2>Item 1. Business</h2><p>${"REAL_BUSINESS_BODY ".repeat(80)}</p>
      <h2>Item 1A. Risk Factors</h2><p>real risk</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_BUSINESS_BODY");
  });

  it("shape 4 — a run of 6-7 genuine short one-liner sections is NOT flagged as a TOC", () => {
    // MAJOR: 10-Q Part II is 6-7 real one-liners ("Item 4. Mine Safety… Not applicable."). The
    // run-length code flagged the whole run and hid every section. Each has real (short) prose.
    const html = `
      <h2>Item 1. Legal Proceedings.</h2><p>PROSE_LEGAL no material changes.</p>
      <h2>Item 1A. Risk Factors.</h2><p>PROSE_RISK no material changes from the Annual Report.</p>
      <h2>Item 2. Unregistered Sales of Equity Securities.</h2><p>PROSE_SALES none this quarter.</p>
      <h2>Item 3. Defaults Upon Senior Securities.</h2><p>PROSE_DEFAULTS none.</p>
      <h2>Item 4. Mine Safety Disclosures.</h2><p>PROSE_MINE not applicable.</p>
      <h2>Item 5. Other Information.</h2><p>PROSE_OTHER none.</p>
      <h2>Item 6. Exhibits.</h2><p>PROSE_EXHIBITS see the exhibit index.</p>`;
    const r2 = extractSection(html, { maxChars: 64 * 1024, section: "Item 2" });
    expect(r2.sectionMissing).toBe(false);
    expect(r2.markdown).toContain("PROSE_SALES");
    const r5 = extractSection(html, { maxChars: 64 * 1024, section: "Item 5" });
    expect(r5.sectionMissing).toBe(false);
    expect(r5.markdown).toContain("PROSE_OTHER");
    const r4 = extractSection(html, { maxChars: 64 * 1024, section: "Item 4" });
    expect(r4.markdown).toContain("not applicable"); // "Not applicable." one-liner anchors
  });

  it("a TOC-only window (no real heading yet) reports missing so the caller pages forward", () => {
    // Wrong content is worse than SectionNotFound: if only TOC entries are present, the real
    // heading is beyond this window — report it missing rather than return a TOC row.
    const html = `
      <div>Item 1. Business ................ 1</div>
      <div>Item 1A. Risk Factors .......... 14</div>
      <div>Item 2. Properties ............. 26</div>
      <div>Item 3. Legal Proceedings ...... 30</div>
      <div>Item 7. MD&A ................... 40</div>
      <div>Item 8. Financial Statements ... 60</div>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(true);
    expect(r.markdown).toBe("");
  });

  it("shape 5 — a hyperlink-only TOC (no dot leaders, no page column) does not become the body", () => {
    // BLOCKER: modern iXBRL TOCs are linked titles with no page column. After stripping, the
    // <a> tags vanish and the row is exactly "Item N. Title" — locally identical to a real
    // heading. The comparative signal resolves it: the TOC label precedes the real heading,
    // and only the real occurrence carries a substantive between-body.
    const html = `
      <table>
      <tr><td><a href="#i1">Item 1. Business</a></td></tr>
      <tr><td><a href="#i1a">Item 1A. Risk Factors</a></td></tr>
      <tr><td><a href="#i2">Item 2. Properties</a></td></tr>
      <tr><td><a href="#i3">Item 3. Legal Proceedings</a></td></tr>
      </table>
      <h2>Item 1. Business</h2><p>${"REAL_BUSINESS_BODY ".repeat(50)}</p>
      <h2>Item 1A. Risk Factors</h2><p>${"REAL_RISK_BODY ".repeat(50)}</p>`;
    const r1 = extractSection(html, { maxChars: 64 * 1024, section: "Item 1" });
    expect(r1.sectionMissing).toBe(false);
    expect(r1.markdown).toContain("REAL_BUSINESS_BODY");
    const r1a = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r1a.sectionMissing).toBe(false);
    expect(r1a.markdown).toContain("REAL_RISK_BODY");
  });

  it("shape 6 — a bare no-dot no-page list TOC does not become the body", () => {
    const html = `
      <div>Item 1. Business</div>
      <div>Item 1A. Risk Factors</div>
      <div>Item 2. Properties</div>
      <div>Item 3. Legal Proceedings</div>
      <p>${"front matter ".repeat(40)}</p>
      <h2>Item 1A. Risk Factors</h2><p>${"REAL_RISK_BODY ".repeat(50)}</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_RISK_BODY");
  });

  it("shape 7 — a >90-char multi-line page-numbered TOC row with no real body reports missing", () => {
    // MAJOR: a verbose TOC row that wraps (>90 chars, contains a newline) with a page number
    // escaped the earlier title-only clauses. Here the requested Item has ONLY a TOC row (its
    // real body is not in the window) — return missing, never the TOC row.
    const html = `
      <div>Item 1. Business<br>${"and its many global operations ".repeat(6)}<br>4</div>
      <div>Item 1A. Risk Factors<br>${"including market and credit risks ".repeat(6)}<br>14</div>
      <h2>Item 1A. Risk Factors</h2><p>${"REAL_RISK_BODY ".repeat(50)}</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1" });
    expect(r.sectionMissing).toBe(true);
    expect(r.markdown).toBe("");
  });

  it("does NOT over-reject a real section whose body legitimately ends in a number", () => {
    // The sharper page-number gate keys on a bare number ALONE on the final line (a page
    // column), not a number inside a sentence — so real bodies ending in a year or a page
    // reference still anchor.
    const singleLine = `
      <h2>Item 5. Market Information.</h2><p>Our common stock has traded on the Nasdaq Global Select Market under the symbol AAPL since 1980</p>
      <h2>Item 6. Reserved.</h2><p>none</p>`;
    const r5 = extractSection(singleLine, { maxChars: 64 * 1024, section: "Item 5" });
    expect(r5.sectionMissing).toBe(false);
    expect(r5.markdown).toContain("Nasdaq Global Select Market");
    const incorp = `
      <h2>Item 11. Executive Compensation.</h2><p>The information required by this item is incorporated by reference to the Proxy Statement, see page 27</p>
      <h2>Item 12. Security Ownership.</h2><p>incorporated by reference</p>`;
    const r11 = extractSection(incorp, { maxChars: 64 * 1024, section: "Item 11" });
    expect(r11.sectionMissing).toBe(false);
    expect(r11.markdown).toContain("incorporated by reference to the Proxy Statement");
  });

  it("shape 8 — a last-listed TOC entry does not out-rank a SHORT real section", () => {
    // Round-4 attack: the last row of a TOC absorbs the post-TOC front matter as its "body",
    // which would out-SCORE a short real section. Item 3 is the last TOC row; its real section
    // is a one-liner. Selection must take the LAST (real) match, not the highest-scoring one.
    const html = `
      <div><a href="#i1">Item 1. Business</a></div>
      <div><a href="#i2">Item 2. Properties</a></div>
      <div><a href="#i3">Item 3. Legal Proceedings</a></div>
      <p>${"FORWARD_LOOKING_BOILERPLATE this report contains forward looking statements and results may differ materially ".repeat(6)}</p>
      <h2>Item 1. Business</h2><p>${"real business ".repeat(30)}</p>
      <h2>Item 2. Properties</h2><p>${"real properties ".repeat(30)}</p>
      <h2>Item 3. Legal Proceedings.</h2><p>PROSE_LEGAL none pending.</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 3" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("PROSE_LEGAL");
    expect(r.markdown).not.toContain("FORWARD_LOOKING_BOILERPLATE"); // not the absorbed front matter
  });

  it("shape 9 — a last-listed TOC entry whose real section is beyond the window reports missing", () => {
    // Same front-matter-absorbing last TOC row, but now the real sections are NOT in this
    // window (they page in later). The lone TOC entry for the requested item must degrade to
    // missing+cursor, never return the boilerplate it absorbed behind an authoritative citation.
    const html = `
      <div><a href="#i1">Item 1. Business</a></div>
      <div><a href="#i2">Item 2. Properties</a></div>
      <div><a href="#i3">Item 3. Legal Proceedings</a></div>
      <div><a href="#i4">Item 4. Mine Safety</a></div>
      <div><a href="#i5">Item 5. Market</a></div>
      <div><a href="#i6">Item 6. Exhibits</a></div>
      <p>${"FORWARD_LOOKING_BOILERPLATE this report contains forward looking statements and results may differ materially ".repeat(6)}</p>`;
    const rLast = extractSection(html, { maxChars: 64 * 1024, section: "Item 6" }); // last TOC row
    expect(rLast.sectionMissing).toBe(true);
    expect(rLast.markdown).toBe("");
    const rMid = extractSection(html, { maxChars: 64 * 1024, section: "Item 3" }); // middle TOC row
    expect(rMid.sectionMissing).toBe(true);
  });

  it("shape 10 — a section paged with (continued) running headers returns head-to-tail", () => {
    // Round-5 regression: large-cap Risk Factors is paged across pages with "Item 1A. Risk
    // Factors (continued)" running headers ((continued) is stripped by the normalizer, so
    // every header shares the label). Selecting the LAST occurrence returned only the final
    // tail fragment. The whole section — first paragraph through the tail — must come back.
    const head = "RISK_PARA_ONE the most important risk is disclosed first ".repeat(40);
    const html = `
      <div>Item 1A. Risk Factors ........ 5</div>
      <div>Item 1B. Comments ........... 17</div>
      <p>front matter here that is not a heading indeed</p>
      <h2>Item 1A. Risk Factors</h2><p>${head}</p>
      <h2>Item 1A. Risk Factors (continued)</h2><p>RISK_PARA_TWO second page continuation text</p>
      <h2>Item 1A. Risk Factors (continued)</h2><p>RISK_PARA_THREE third page tail text</p>
      <h2>Item 1B. Unresolved Staff Comments</h2><p>none</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown.indexOf("RISK_PARA_ONE")).toBeGreaterThanOrEqual(0);
    // Head appears before the continuation pages, and all pages are present.
    expect(r.markdown).toContain("RISK_PARA_TWO");
    expect(r.markdown).toContain("RISK_PARA_THREE");
    expect(r.markdown.indexOf("RISK_PARA_ONE")).toBeLessThan(r.markdown.indexOf("RISK_PARA_THREE"));
    expect(r.markdown).not.toContain("front matter here"); // not the pre-section front matter
    expect(r.markdown).not.toContain("none"); // bounded before the real Item 1B
  });

  it("shape 11 — a body cross-reference beginning with the item label does not hide the section", () => {
    // The real Item 1A body contains a line-start "Item 1A above should be read together…"
    // cross-reference, which the heading regex matches as a spurious later duplicate. Selecting
    // the last occurrence made that reference (a title-only line) the pick → false not-found.
    const head = "REAL_RISK_BODY_HEAD important content ".repeat(20);
    const html = `
      <div>Item 1A. Risk Factors ..... 5</div>
      <p>front matter not a heading</p>
      <h2>Item 1A. Risk Factors</h2>
      <p>${head}</p>
      <p>Item 1A above should be read together with our forward-looking statements.</p>
      <h2>Item 1B. x</h2><p>n</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1A" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_RISK_BODY_HEAD");
  });

  it("a two-column table TOC does not become the body", () => {
    const html = `
      <table>
      <tr><td>Item 1. Business</td><td>1</td><td>Item 5. Market for Stock</td><td>26</td></tr>
      <tr><td>Item 2. Properties</td><td>10</td><td>Item 6. Reserved</td><td>27</td></tr>
      <tr><td>Item 3. Legal Proceedings</td><td>12</td><td>Item 7. MD&A</td><td>28</td></tr>
      </table>
      <h2>Item 1. Business</h2><p>${"REAL_BUSINESS_BODY ".repeat(60)}</p>
      <h2>Item 2. Properties</h2><p>real properties</p>`;
    const r = extractSection(html, { maxChars: 64 * 1024, section: "Item 1" });
    expect(r.sectionMissing).toBe(false);
    expect(r.markdown).toContain("REAL_BUSINESS_BODY");
  });
});
