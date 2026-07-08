import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { auditLog } from "../src/db/schema";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget } from "../src/edgar/budget";
import { encodeSignedCursor } from "../src/util/cursor";
import { runListFilings } from "../src/tools/runner";
import { auditParamsHash } from "../src/tools/list_filings";
import subFixture from "./fixtures/submissions-aapl.json";

/**
 * list_filings integration — real workerd, real KV (submissions hot JSON), real D1, global
 * fetch mocked. Exercises form/date filtering, HMAC-signed cursor pagination over the
 * `filings.recent` slice, citations, and the audit row. The fixture is 6 real Apple filings
 * (newest-first): [4, 4, 10-Q, 8-K, 10-Q, 10-K].
 */
const DATA = "https://data.sec.gov";
const client = () => EdgarClient.fromEnv(env, noopBudget, caches.default);
const ctx = () => ({ client: client(), db: env.DB, cursorSecret: env.HASH_SALT! });

const SUB = JSON.stringify(subFixture);
const AAPL_SUB_PATH = "/submissions/CIK0000320193.json";
const CIK = "320193";
const interceptSub = () =>
  fetchMock.get(DATA).intercept({ path: AAPL_SUB_PATH, method: "GET" }).reply(200, SUB);

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  const list = await env.CACHE_KV.list();
  for (const k of list.keys) await env.CACHE_KV.delete(k.name);
});

describe("list_filings tool", () => {
  it("lists a company's filings with citations and writes an audit row", async () => {
    interceptSub();
    const input = { cik: CIK };
    const res = await runListFilings(input, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.cik).toBe("0000320193");
    expect(res.output.name).toBe("Apple Inc.");
    expect(res.output.filings.length).toBe(6);
    expect(res.output.total_matched).toBe(6);
    expect(res.output.cursor).toBeNull();
    // Newest first: row 0 is the most recent Form 4.
    expect(res.output.filings[0]!.accession_no).toBe("0001140361-26-025622");
    expect(res.output.filings[0]!.form).toBe("4");
    // Form 4 primary doc is an XBRL viewer path (has a slash) → folder citation URL.
    expect(res.output.filings[0]!.citation.url).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000114036126025622/",
    );
    // The 10-K primary doc is a simple filename → direct document citation URL.
    const tenK = res.output.filings.find((f) => f.form === "10-K")!;
    expect(tenK.citation.url).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm",
    );
    expect(tenK.is_xbrl).toBe(true);

    const db = drizzle(env.DB);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, await auditParamsHash(input)));
    expect(rows.length).toBe(1);
    expect(rows[0]!.tool).toBe("list_filings");
    expect(rows[0]!.outcome).toBe("ok");
    expect(rows[0]!.upstreamCount).toBe(1);
  });

  it("accepts a zero-padded CIK identically to a raw one", async () => {
    interceptSub();
    const res = await runListFilings({ cik: "0000320193" }, ctx());
    expect(res.ok && res.output.filings.length).toBe(6);
  });

  it("filters by form type", async () => {
    interceptSub();
    const res = await runListFilings({ cik: CIK, forms: ["10-Q"] }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.filings.map((f) => f.form)).toEqual(["10-Q", "10-Q"]);
    expect(res.output.total_matched).toBe(2);
  });

  it("filters by multiple form types (case-insensitive)", async () => {
    interceptSub();
    const res = await runListFilings({ cik: CIK, forms: ["10-k", "10-Q"] }, ctx());
    expect(res.ok && res.output.total_matched).toBe(3);
  });

  it("filters by date range (filingDate inclusive)", async () => {
    interceptSub();
    const res = await runListFilings({ cik: CIK, date_from: "2026-05-01" }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // filingDate >= 2026-05-01 → the two 2026-06-17 Form 4s + the 2026-05-01 10-Q.
    expect(res.output.total_matched).toBe(3);
  });

  it("pages via a signed cursor (limit=2)", async () => {
    // ONE interceptor: page 1 fetches + caches submissions in KV; page 2 reads that KV
    // entry (no second upstream fetch), so a second interceptor would stay pending.
    interceptSub();
    const page1 = await runListFilings({ cik: CIK, limit: 2 }, ctx());
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.output.filings.length).toBe(2);
    expect(page1.output.cursor).not.toBeNull();
    expect(page1.output.filings[0]!.accession_no).toBe("0001140361-26-025622");

    const page2 = await runListFilings({ cik: CIK, limit: 2, cursor: page1.output.cursor! }, ctx());
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.output.filings.length).toBe(2);
    // Row 2 (10-Q) and row 3 (8-K) come after the two Form 4s.
    expect(page2.output.filings[0]!.accession_no).toBe("0000320193-26-000013");
    expect(page2.output.filings[1]!.accession_no).toBe("0000320193-26-000011");
  });

  it("rejects a garbage cursor as QueryInvalid before any fetch", async () => {
    const res = await runListFilings({ cik: CIK, cursor: "not.a.valid.cursor" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a validly-signed cursor minted for a different CIK (binding check)", async () => {
    const foreign = await encodeSignedCursor(env.HASH_SALT!, {
      cik: "0000000001",
      offset: 0,
      forms: null,
      date_from: null,
      date_to: null,
    });
    const res = await runListFilings({ cik: CIK, cursor: foreign }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a non-numeric CIK as QueryInvalid before any fetch", async () => {
    const res = await runListFilings({ cik: "abc" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });
});
