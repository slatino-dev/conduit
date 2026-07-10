import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { auditLog } from "../src/db/schema";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget } from "../src/edgar/budget";
import { runGetFilingSection } from "../src/tools/runner";
import { auditParamsHash, encodeCursor, getFilingSection } from "../src/tools/get_filing_section";

/**
 * get_filing_section integration — the real workerd runtime, the real global fetch
 * (mocked via fetchMock so we never hammer SEC), the real Cache API, and the real local
 * D1 with the shipped migrations applied. Exercises the whole Backend Loop VERIFY path
 * short of a live SEC call (that is done separately against wrangler dev).
 */
const SEC = "https://www.sec.gov";
const client = () => EdgarClient.fromEnv(env, noopBudget, caches.default);
// cursorSecret is the deployment HASH_SALT (test binding) — cursors are HMAC-signed, so
// the tool must be handed the same secret it will verify the next page's cursor against.
const ctx = () => ({ client: client(), db: env.DB, cursorSecret: env.HASH_SALT! });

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
    // a signed small-window cursor lets the test page a tiny synthetic body
    // deterministically — minted with the same HMAC secret the tool verifies against).
    const page1Cursor = await encodeCursor(env.HASH_SALT!, { byte_offset: 0, window_bytes: win, document: doc });
    const first = await getFilingSection({ accession_no: "0000320193-25-000104", document: doc, cursor: page1Cursor }, ctx());
    expect(first.output.cursor).not.toBeNull();
    expect(first.output.window.start_byte).toBe(0);

    const second = await getFilingSection({ accession_no: "0000320193-25-000104", document: doc, cursor: first.output.cursor! }, ctx());
    expect(second.output.window.start_byte).toBe(win);
    expect(second.output.content_markdown).toContain("SECOND_WINDOW_MARKER");
  });

  it("rejects a forged cursor (bad signature) as QueryInvalid before any fetch", async () => {
    // A hand-crafted cursor carrying a huge byte_offset — the amplification an attacker
    // would use to force a full-document SEC download. Unsigned/mis-signed → rejected with
    // NO upstream fetch (no interceptor registered here; a fetch would throw).
    const forged = btoa(JSON.stringify({ byte_offset: 9_000_000, window_bytes: 64, document: "aapl.htm" }));
    const res = await runGetFilingSection(
      { accession_no: "0000320193-25-000106", document: "aapl.htm", cursor: forged },
      ctx(),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");

    // Tampering with the payload of a genuinely signed cursor also fails verification:
    // the original signature no longer matches the swapped-in high-offset payload.
    const good = await encodeCursor(env.HASH_SALT!, { byte_offset: 0, window_bytes: 64, document: "aapl.htm" });
    const sig = good.slice(good.lastIndexOf(".") + 1);
    const tampered = `${btoa(JSON.stringify({ byte_offset: 9_000_000, window_bytes: 64, document: "aapl.htm" }))}.${sig}`;
    const res2 = await runGetFilingSection(
      { accession_no: "0000320193-25-000106", document: "aapl.htm", cursor: tampered },
      ctx(),
    );
    expect(res2.ok).toBe(false);
    if (res2.ok) return;
    expect(res2.error.code).toBe("QueryInvalid");
  });

  it("404s an agent-filed accession under accession-prefix derivation (no cik)", async () => {
    // Microsoft's 10-K is agent-filed: accession prefix 0000950170 is the FILER's CIK, but
    // the archive folder lives under the SUBJECT company CIK 789019. With no cik supplied the
    // tool derives the folder from the prefix (950170) and 404s (documented baseline of the bug).
    const accNoDash = "000095017025100236";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/950170/${accNoDash}/index.json`, method: "GET" }).reply(404, "");
    const res = await runGetFilingSection({ accession_no: "0000950170-25-100236" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("FilingNotFound");
  });

  it("resolves an agent-filed accession when the correct cik is supplied", async () => {
    // The fix: an explicit cik (as list_filings/search_filings surface it) is authoritative
    // for the archive folder, so the tool reaches the SUBJECT folder 789019, never the
    // prefix-derived 950170. No 950170 interceptor is registered — a fetch there would throw.
    const accession = "0000950170-25-100235";
    const accNoDash = "000095017025100235";
    const doc = "msft.htm";
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/789019/${accNoDash}/index.json`, method: "GET" }).reply(200, indexFor(doc));
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/789019/${accNoDash}/${doc}`, method: "GET" }).reply(200, DOC_HTML);

    const res = await runGetFilingSection({ accession_no: accession, cik: "789019" }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.document).toBe(doc);
    expect(res.output.citation.url).toBe(`${SEC}/Archives/edgar/data/789019/${accNoDash}/${doc}`);
    expect(res.output.content_markdown).toContain("we make things");
  });

  it("carries the resolved cik through the continuation cursor (paged calls skip re-passing it)", async () => {
    // Page 2 must stay under the SAME folder as page 1 without the caller re-supplying cik:
    // the resolved folder cik rides the signed cursor. Body larger than one small window so a
    // cursor is emitted; both windows are fetched from the 789019 folder only.
    const accNoDash = "000095017025100237";
    const doc = "msft.htm";
    const win = 64;
    const body = "P1".repeat(40) + "SECOND_WINDOW_MARKER" + "P2".repeat(200);
    fetchMock.get(SEC).intercept({ path: `/Archives/edgar/data/789019/${accNoDash}/${doc}`, method: "GET" }).reply(200, body).times(2);

    const page1Cursor = await encodeCursor(env.HASH_SALT!, { byte_offset: 0, window_bytes: win, document: doc, folder_cik: 789019 });
    const first = await getFilingSection({ accession_no: "0000950170-25-100237", document: doc, cursor: page1Cursor }, ctx());
    expect(first.output.cursor).not.toBeNull();
    const second = await getFilingSection({ accession_no: "0000950170-25-100237", document: doc, cursor: first.output.cursor! }, ctx());
    expect(second.output.window.start_byte).toBe(win);
    expect(second.output.content_markdown).toContain("SECOND_WINDOW_MARKER");
    expect(second.output.citation.url).toBe(`${SEC}/Archives/edgar/data/789019/${accNoDash}/${doc}`);
  });

  it("rejects a signed cursor carrying an over-long folder_cik as QueryInvalid before any fetch", async () => {
    // The cursor is HMAC-signed so only server-minted values arrive, but the folder CIK still
    // passes the charset gate (invariant #2) before it can reach a path — a 12-digit value
    // (valid nonneg int, but not a CIK) is rejected with no upstream fetch (no interceptor here).
    const cursor = await encodeCursor(env.HASH_SALT!, {
      byte_offset: 0,
      window_bytes: 64,
      document: "msft.htm",
      folder_cik: 123456789012,
    });
    const res = await runGetFilingSection(
      { accession_no: "0000950170-25-100238", document: "msft.htm", cursor },
      ctx(),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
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
