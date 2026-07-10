import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { auditLog } from "../src/db/schema";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget } from "../src/edgar/budget";
import { runResolveCompany } from "../src/tools/runner";
import { auditParamsHash } from "../src/tools/resolve_company";
import tickersFixture from "./fixtures/company-tickers.json";
import subFixture from "./fixtures/submissions-aapl.json";

/**
 * resolve_company integration — real workerd, real KV (miniflare), real D1, global fetch
 * mocked (fetchMock) so we never hit SEC. Exercises the whole Backend Loop VERIFY path:
 * ticker/name/CIK resolution, the hot-JSON KV read-through, citation, and the audit row.
 */
const SEC = "https://www.sec.gov";
const DATA = "https://data.sec.gov";
const client = () => EdgarClient.fromEnv(env, noopBudget, caches.default);
const ctx = () => ({ client: client(), db: env.DB, cursorSecret: env.HASH_SALT! });

const TICKERS = JSON.stringify(tickersFixture);
const SUB = JSON.stringify(subFixture);
const TICKER_PATH = "/files/company_tickers.json";
const AAPL_SUB_PATH = "/submissions/CIK0000320193.json";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  // Hot JSON lives in KV under fixed keys (tickers:all, sub:CIK…). Clear it between tests
  // so cache-hit state is deterministic and never leaks across `it` blocks in this file.
  const list = await env.CACHE_KV.list();
  for (const k of list.keys) await env.CACHE_KV.delete(k.name);
});

describe("resolve_company tool", () => {
  it("resolves a ticker to the EDGAR entity record with a citation and audit row", async () => {
    fetchMock.get(SEC).intercept({ path: TICKER_PATH, method: "GET" }).reply(200, TICKERS);
    fetchMock.get(DATA).intercept({ path: AAPL_SUB_PATH, method: "GET" }).reply(200, SUB);

    const input = { query: "AAPL" };
    const res = await runResolveCompany(input, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.cik).toBe("0000320193");
    expect(res.output.name).toBe("Apple Inc.");
    expect(res.output.tickers).toContain("AAPL");
    expect(res.output.exchanges).toContain("Nasdaq");
    expect(res.output.matched_on).toBe("ticker");
    expect(res.output.citation.url).toContain("CIK=0000320193");
    expect(res.output.cache_hit).toBe(false);

    const db = drizzle(env.DB);
    const hash = await auditParamsHash(input);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, hash));
    expect(rows.length).toBe(1);
    expect(rows[0]!.tool).toBe("resolve_company");
    expect(rows[0]!.outcome).toBe("ok");
    expect(rows[0]!.upstreamCount).toBe(2); // ticker map + submissions
    expect(rows[0]!.clientHash).toBeNull();
  });

  it("resolves a raw CIK with a single submissions fetch (no ticker map)", async () => {
    // No ticker-map interceptor: a digit query must skip it entirely (fan-out = 1).
    fetchMock.get(DATA).intercept({ path: AAPL_SUB_PATH, method: "GET" }).reply(200, SUB);
    const input = { query: "320193" };
    const res = await runResolveCompany(input, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.matched_on).toBe("cik");
    expect(res.output.cik).toBe("0000320193");

    const db = drizzle(env.DB);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, await auditParamsHash(input)));
    expect(rows[0]!.upstreamCount).toBe(1);
  });

  it("resolves a company name case-insensitively via the ticker map", async () => {
    fetchMock.get(SEC).intercept({ path: TICKER_PATH, method: "GET" }).reply(200, TICKERS);
    fetchMock.get(DATA).intercept({ path: AAPL_SUB_PATH, method: "GET" }).reply(200, SUB);
    const res = await runResolveCompany({ query: "apple" }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.matched_on).toBe("name");
    expect(res.output.cik).toBe("0000320193");
  });

  it("returns EntityNotFound for an unknown ticker/name (ticker map fetched, no submissions)", async () => {
    fetchMock.get(SEC).intercept({ path: TICKER_PATH, method: "GET" }).reply(200, TICKERS);
    const res = await runResolveCompany({ query: "ZZZZNOPE" }, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("EntityNotFound");
  });

  it("serves a repeat resolve from KV cache (cache_hit=true, 0 upstream on the second call)", async () => {
    fetchMock.get(SEC).intercept({ path: TICKER_PATH, method: "GET" }).reply(200, TICKERS);
    fetchMock.get(DATA).intercept({ path: AAPL_SUB_PATH, method: "GET" }).reply(200, SUB);
    const first = await runResolveCompany({ query: "AAPL" }, ctx());
    const second = await runResolveCompany({ query: "AAPL" }, ctx());
    expect(first.ok && first.output.cache_hit).toBe(false);
    expect(second.ok && second.output.cache_hit).toBe(true);
  });

  it("rejects an empty query as QueryInvalid before any fetch (not audited)", async () => {
    const input = { query: "" };
    const res = await runResolveCompany(input, ctx());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("QueryInvalid");
    const db = drizzle(env.DB);
    const rows = await db.select().from(auditLog).where(eq(auditLog.paramsHash, await auditParamsHash(input)));
    expect(rows.length).toBe(0);
  });
});
