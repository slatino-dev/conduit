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
