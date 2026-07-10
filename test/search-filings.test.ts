import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { auditLog } from "../src/db/schema";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget } from "../src/edgar/budget";
import { encodeSignedCursor } from "../src/util/cursor";
import { runSearchFilings } from "../src/tools/runner";
import { auditParamsHash } from "../src/tools/search_filings";
import eftsFixture from "./fixtures/efts-search.json";

/**
 * search_filings integration — real workerd, real KV (efts hot JSON, family `fts:`), real
 * D1, global fetch mocked. Exercises the efts full-text surface: form/date filters passed
 * through to the query string server-side, HMAC-signed `from`-offset cursor pagination with
 * filter-set binding, per-hit citations, the audit row, and upstream error mapping. The
 * fixture is 5 real Bunge 10-K EX-21 hits (newest-first, total.value=10000 relation 'gte').
 */
const EFTS = "https://efts.sec.gov";
const SEARCH_PATH = "/LATEST/search-index";
const client = () => EdgarClient.fromEnv(env, noopBudget, caches.default);
const ctx = () => ({ client: client(), db: env.DB, cursorSecret: env.HASH_SALT! });

const ALL_HITS = eftsFixture.hits.hits;

/** An efts page as the upstream would return it starting at global offset `from`. */
function pageAt(from: number): string {
  return JSON.stringify({
    ...eftsFixture,
    hits: { total: eftsFixture.hits.total, hits: ALL_HITS.slice(from) },
  });
}

/**
 * Intercept an efts search-index GET whose query string satisfies `match`. undici hands the
 * full path (with query) to the function matcher, so we assert the server-built URL here.
 */
function interceptSearch(match: (path: string) => boolean, body: string) {
  fetchMock
    .get(EFTS)
    .intercept({ path: (p) => p.startsWith(SEARCH_PATH) && match(p), method: "GET" })
    .reply(200, body);
}

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  const list = await env.CACHE_KV.list();
  for (const k of list.keys) await env.CACHE_KV.delete(k.name);
});

describe("search_filings tool", () => {
  it("searches full text, returns hits with citations, and writes an audit row", async () => {
    interceptSearch((p) => p.includes("from=0"), pageAt(0));
    const input = { query: "climate change" };
    const res = await runSearchFilings(input, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.query).toBe("climate change");
    expect(res.output.hits.length).toBe(5);
    expect(res.output.total_estimated).toBe(10000);
    expect(res.output.total_relation).toBe("gte");
    // Newest-first, first hit is the 2018 Bunge EX-21.1.
    const h0 = res.output.hits[0]!;
    expect(h0.accession_no).toBe("0001144519-18-000008");
    expect(h0.form).toBe("10-K");
    expect(h0.filing_date).toBe("2018-02-23");
    expect(h0.company).toBe("Bunge LTD  (CIK 0001144519)");
    expect(h0.document).toBe("listofbungesubsidiaries-ex.htm");
    // Citation: filer CIK (from ciks[0], zero-stripped) + accession folder + matched doc.
    expect(h0.citation.accession_no).toBe("0001144519-18-000008");
    expect(h0.citation.url).toBe(
      "https://www.sec.gov/Archives/edgar/data/1144519/000114451918000008/listofbungesubsidiaries-ex.htm",
    );
    // total_estimated (10000, 'gte') exceeds the page → a continuation cursor is emitted.
    expect(res.output.cursor).not.toBeNull();

    const db = drizzle(env.DB);
    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.paramsHash, await auditParamsHash(input)));
    expect(rows.length).toBe(1);
    expect(rows[0]!.tool).toBe("search_filings");
    expect(rows[0]!.outcome).toBe("ok");
    expect(rows[0]!.upstreamCount).toBe(1);
  });

  it("passes form and date filters through to the efts query string", async () => {
    // The interceptor only fires when the server-built URL carries all three filters, so a
    // match IS the assertion that filters reach efts (a miss → pending interceptor → fail).
    interceptSearch(
      (p) =>
        p.includes("forms=10-K") &&
        p.includes("startdt=2020-01-01") &&
        p.includes("enddt=2020-12-31"),
      pageAt(0),
    );
    const res = await runSearchFilings(
      { query: "climate change", forms: ["10-K"], date_from: "2020-01-01", date_to: "2020-12-31" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.hits.length).toBe(5);
  });

  it("caps results at limit and returns a signed cursor when more remain", async () => {
    interceptSearch((p) => p.includes("from=0"), pageAt(0));
    const res = await runSearchFilings({ query: "climate change", limit: 2 }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.hits.length).toBe(2);
    expect(res.output.cursor).not.toBeNull();
    expect(res.output.hits[0]!.accession_no).toBe("0001144519-18-000008");
    expect(res.output.hits[1]!.accession_no).toBe("0001144519-19-000006");
  });

  it("pages to the next window via the signed from-offset cursor", async () => {
    // Page 1 fetches from=0 and caches it; page 2 fetches a DIFFERENT key (from=2), so both
    // interceptors are consumed exactly once.
    interceptSearch((p) => p.includes("from=0"), pageAt(0));
    interceptSearch((p) => p.includes("from=2"), pageAt(2));

    const page1 = await runSearchFilings({ query: "climate change", limit: 2 }, ctx());
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.output.cursor).not.toBeNull();

    const page2 = await runSearchFilings(
      { query: "climate change", limit: 2, cursor: page1.output.cursor! },
      ctx(),
    );
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.output.hits.length).toBe(2);
    // Offset 2 → the 2020 and 2016 Bunge hits.
    expect(page2.output.hits[0]!.accession_no).toBe("0001144519-20-000004");
    expect(page2.output.hits[1]!.accession_no).toBe("0001047469-16-010442");
  });

  it("advances the offset over citation-filtered hits so the next page never dupes", async () => {
    // Malform hit index 1 (non-numeric cik) so it is dropped by the citation-safety filter.
    // With limit=2 the page emits h0 + h2 but CONSUMES 3 raw hits, so the next page must
    // start at from=3 (not from=2, which would re-emit h2).
    const malformed = structuredClone(eftsFixture) as typeof eftsFixture;
    malformed.hits.hits[1]!._source.ciks = ["not-a-cik"];
    interceptSearch((p) => p.includes("from=0"), JSON.stringify(malformed));
    interceptSearch((p) => p.includes("from=3"), pageAt(3));

    const page1 = await runSearchFilings({ query: "climate change", limit: 2 }, ctx());
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.output.hits.map((h) => h.accession_no)).toEqual([
      "0001144519-18-000008", // h0
      "0001144519-20-000004", // h2 (h1 filtered out)
    ]);
    expect(page1.output.cursor).not.toBeNull();

    const page2 = await runSearchFilings(
      { query: "climate change", limit: 2, cursor: page1.output.cursor! },
      ctx(),
    );
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    // Offset advanced by 3 (2 emitted + 1 filtered) → page 2 starts at h3, no dupe of h2.
    expect(page2.output.hits[0]!.accession_no).toBe("0001047469-16-010442");
  });

  it("serves an identical repeat call from KV with zero upstream fetches", async () => {
    // ONE interceptor: the first call fetches + caches the fts page in KV under `fts:…`; the
    // identical second call reads that entry, so a second interceptor would stay pending.
    interceptSearch((p) => p.includes("from=0"), pageAt(0));
    const first = await runSearchFilings({ query: "climate change" }, ctx());
    expect(first.ok && first.output.cache_hit).toBe(false);

    const second = await runSearchFilings({ query: "climate change" }, ctx());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.output.cache_hit).toBe(true);
  });

  it("rejects a validly-signed cursor minted for a different filter set (binding check)", async () => {
    const foreign = await encodeSignedCursor(env.HASH_SALT!, { fhash: "deadbeef", from: 0 });
    const res = await runSearchFilings({ query: "climate change", cursor: foreign }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a garbage cursor as QueryInvalid before any fetch", async () => {
    const res = await runSearchFilings({ query: "climate change", cursor: "not.a.cursor" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects an empty query as QueryInvalid before any fetch", async () => {
    const res = await runSearchFilings({ query: "" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a form outside the strict charset as QueryInvalid before any fetch", async () => {
    const res = await runSearchFilings({ query: "climate", forms: ["10&K"] }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a non-ISO date as QueryInvalid before any fetch", async () => {
    const res = await runSearchFilings({ query: "climate", date_from: "07/09/2026" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("rejects a limit above the cap as QueryInvalid before any fetch", async () => {
    const res = await runSearchFilings({ query: "climate", limit: 500 }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
  });

  it("maps an efts 403 to UpstreamUnavailable", async () => {
    fetchMock
      .get(EFTS)
      .intercept({ path: (p) => p.startsWith(SEARCH_PATH), method: "GET" })
      .reply(403, "Undeclared Automated Tool");
    const res = await runSearchFilings({ query: "climate change" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("UpstreamUnavailable");
  });
});
