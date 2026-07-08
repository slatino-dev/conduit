import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { extractSection, htmlWindowToMarkdown } from "../src/extraction/section";

// The ~1MiB real Apple 10-K fixture, injected as a binding (workerd has no fs at runtime).
const aapl10kFixture = env.AAPL_10K_FIXTURE;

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

  it("flags a section missing from the window", () => {
    const html = "<h2>Item 1. Business</h2><p>only business here</p>";
    const r = extractSection(html, { maxChars: 10000, section: "Item 7A" });
    expect(r.sectionMissing).toBe(true);
    expect(r.markdown).toBe("");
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
