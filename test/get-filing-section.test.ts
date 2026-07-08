import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { auditLog } from "../src/db/schema";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget } from "../src/edgar/budget";
import { runGetFilingSection } from "../src/tools/runner";
import { auditParamsHash, getFilingSection } from "../src/tools/get_filing_section";

/**
 * get_filing_section integration — the real workerd runtime, the real global fetch
 * (mocked via fetchMock so we never hammer SEC), the real Cache API, and the real local
 * D1 with the shipped migrations applied. Exercises the whole Backend Loop VERIFY path
 * short of a live SEC call (that is done separately against wrangler dev).
 */
const SEC = "https://www.sec.gov";
const client = () => EdgarClient.fromEnv(env, noopBudget, caches.default);
const ctx = () => ({ client: client(), db: env.DB });

// A tiny synthetic filing document with a locatable section.
const DOC_HTML =
  "<html><body><h2>Item 1. Business</h2><p>we make things</p>" +
  "<h2>Item 1A. Risk Factors</h2><p>the market is risky</p><p>competition is fierce</p>" +
  "<h2>Item 1B. Unresolved Staff Comments</h2><p>none</p></body></html>";

function indexFor(doc: string) {
  return JSON.stringify({ directory: { item: [{ name: doc, size: 90000 }, { name: `${doc}-index.htm`, size: 10 }] } });
}

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

describe("get_filing_section tool", () => {
  it("resolves the primary document, returns a citation, and writes an audit row", async () => {
    const accession = "0000320193-25-000101";
    const accNoDash = "000032019325000101";
    const doc = "aapl.htm";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/index.json`, method: "GET" }).reply(200, indexFor(doc));
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/${doc}`, method: "GET" }).reply(200, DOC_HTML);

    const input = { accession_no: accession };
    const res = await runGetFilingSection(input, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.document).toBe(doc);
    expect(res.output.citation.url).toBe(`${SEC}/Archives/edgar/data/320193/${accNoDash}/${doc}`);
    expect(res.output.content_markdown).toContain("we make things");
    expect(res.output.cache_hit).toBe(false);

    const db = drizzle(env.DB);
    const hash = await auditParamsHash(input);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, hash));
    expect(rows.length).toBe(1);
    expect(rows[0]!.tool).toBe("get_filing_section");
    expect(rows[0]!.outcome).toBe("ok");
    expect(rows[0]!.upstreamCount).toBe(2); // index.json + document
    expect(rows[0]!.resultBytes).toBeGreaterThan(0);
    expect(rows[0]!.clientHash).toBeNull(); // [SECURITY/Opus]-owned
  });

  it("serves a repeat call from cache (cache_hit=true, second audit row) ", async () => {
    const accNoDash = "000032019325000102";
    const doc = "aapl.htm";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/index.json`, method: "GET" }).reply(200, indexFor(doc));
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/${doc}`, method: "GET" }).reply(200, DOC_HTML);
    // NOTE: exactly ONE interceptor per URL — a second network hit would throw (no
    // pending interceptor), so the cache-hit path is asserted by the absence of a fetch.

    const input = { accession_no: "0000320193-25-000102" };
    const first = await runGetFilingSection(input, ctx());
    const second = await runGetFilingSection(input, ctx());
    expect(first.ok && !first.output.cache_hit).toBe(true);
    expect(second.ok && second.output.cache_hit).toBe(true);

    const db = drizzle(env.DB);
    const hash = await auditParamsHash(input);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, hash));
    expect(rows.length).toBe(2);
    expect(rows.map((r) => r.cacheHit).sort()).toEqual([0, 1]);
  });

  it("bounds a named section and caps content to max_chars", async () => {
    const accNoDash = "000032019325000103";
    const doc = "aapl.htm";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/index.json`, method: "GET" }).reply(200, indexFor(doc));
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/${doc}`, method: "GET" }).reply(200, DOC_HTML);

    const res = await getFilingSection({ accession_no: "0000320193-25-000103", section: "Item 1A", max_chars: 60 }, ctx());
    expect(res.output.section_label?.toLowerCase()).toBe("item 1a");
    expect(res.output.content_markdown).toContain("the market is risky");
    expect(res.output.content_markdown).not.toContain("none"); // Item 1B excluded
    expect(res.output.content_markdown.length).toBeLessThanOrEqual(60);
  });

  it("round-trips a cursor to page the next window", async () => {
    const accNoDash = "000032019325000104";
    const doc = "aapl.htm";
    const win = 64; // small window so page 1 is full and a cursor is emitted
    // Body larger than one window; the tool reads a bounded window client-side (200-fallback).
    const body = "P1".repeat(40) + "SECOND_WINDOW_MARKER" + "P2".repeat(200);
    // `document` is supplied, so no index.json fetch — only the doc is intercepted, twice
    // (offset 0 and offset `win` are distinct cache keys, so both are real fetches).
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/${doc}`, method: "GET" }).reply(200, body).times(2);

    // Page 1 via an explicit small-window cursor (the public default window is 512 KiB;
    // a crafted cursor lets the test page a tiny synthetic body deterministically).
    const first = await getFilingSection({ accession_no: "0000320193-25-000104", document: doc, cursor: btoa(JSON.stringify({ byte_offset: 0, window_bytes: win, document: doc })) }, ctx());
    expect(first.output.cursor).not.toBeNull();
    expect(first.output.window.start_byte).toBe(0);

    const second = await getFilingSection({ accession_no: "0000320193-25-000104", document: doc, cursor: first.output.cursor! }, ctx());
    expect(second.output.window.start_byte).toBe(win);
    expect(second.output.content_markdown).toContain("SECOND_WINDOW_MARKER");
  });

  it("maps an index 404 to FilingNotFound (audited as an error outcome)", async () => {
    const accNoDash = "000099999925000105";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/999999/${accNoDash}/index.json`, method: "GET" }).reply(404, "");

    const input = { accession_no: "0000999999-25-000105" };
    const res = await runGetFilingSection(input, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("FilingNotFound");

    const db = drizzle(env.DB);
    const hash = await auditParamsHash(input);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, hash));
    expect(rows.length).toBe(1);
    expect(rows[0]!.outcome).toBe("FilingNotFound");
  });

  it("rejects a malformed accession as QueryInvalid before any fetch", async () => {
    const res = await runGetFilingSection({ accession_no: "not-an-accession" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });
});
