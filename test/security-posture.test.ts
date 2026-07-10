import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import app from "../src/index";
import { auditLog } from "../src/db/schema";
import { callerBucket, clientHash } from "../src/security/client-id";

// SEC is mocked so this suite never touches the network. Most tests here use invalid
// inputs that trip a control BEFORE any fetch (so they register no interceptor); only the
// audited-outcome test below registers one, which it then consumes.
const SEC = "https://www.sec.gov";
beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

/**
 * [SECURITY/Opus] — v0.5 inbound posture, exercised end-to-end through the Worker in the
 * REAL workerd runtime with the REAL coordinator DO and REAL local D1 (vitest-pool-workers).
 * One test per control. Each rate-limit-relevant test uses a UNIQUE CF-Connecting-IP so the
 * single shared coordinator instance never cross-contaminates.
 *
 * RL_CALLER_MAX is 5 in the test env (vitest.config.ts); tool inputs here are intentionally
 * invalid so no test ever touches SEC — the controls all trip before (or instead of) a fetch.
 */
const TOOL = "/api/dev/tools/get_filing_section";
const flagOn = { ...env, DEV_TOOL_ROUTES: "1" };

function post(ip: string, body: unknown, e: typeof flagOn = flagOn) {
  return app.request(
    TOOL,
    {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    },
    e,
  );
}

describe("site-wide security headers", () => {
  it("sets hardening headers on /healthz (200)", async () => {
    const res = await app.request("/healthz", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  });

  it("sets the same headers on an error (problem+json) response", async () => {
    const res = await post("198.51.100.1", { accession_no: "not-valid" });
    expect(res.status).toBe(422);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("inbound body-size cap", () => {
  it("rejects an oversized body with 413 problem+json before the handler", async () => {
    const huge = { accession_no: "0000320193-25-000001", pad: "x".repeat(20 * 1024) };
    const res = await post("198.51.100.2", huge);
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("PayloadTooLarge");
  });
});

describe("input validation at the boundary", () => {
  it("rejects malformed params with 422 QueryInvalid problem+json", async () => {
    const res = await post("198.51.100.3", { accession_no: "bogus" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; status: number };
    expect(body.code).toBe("QueryInvalid");
    expect(body.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("inbound abuse control (per-IP sliding window)", () => {
  it("emits RateLimit-* on an admitted request", async () => {
    const res = await post("203.0.113.10", { accession_no: "bogus" });
    expect(res.status).toBe(422); // admitted → reached handler
    expect(res.headers.get("RateLimit-Limit")).toBe("5");
    expect(Number(res.headers.get("RateLimit-Remaining"))).toBeGreaterThanOrEqual(0);
  });

  it("trips 429 + Retry-After + RateLimit-* once the per-caller budget is spent", async () => {
    const ip = "203.0.113.20";
    const statuses: number[] = [];
    let tripped: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await post(ip, { accession_no: "bogus" });
      statuses.push(res.status);
      if (res.status === 429) tripped = res;
    }
    // First 5 admitted (422, no SEC contact), 6th tripped.
    expect(statuses.slice(0, 5).every((s) => s === 422)).toBe(true);
    expect(statuses[5]).toBe(429);
    expect(tripped).not.toBeNull();
    expect(tripped!.headers.get("Retry-After")).not.toBeNull();
    expect(tripped!.headers.get("RateLimit-Limit")).toBe("5");
    expect(tripped!.headers.get("RateLimit-Remaining")).toBe("0");
    const body = (await tripped!.json()) as { code: string };
    expect(body.code).toBe("ClientBudgetExceeded");
  });
});

describe("CORS baseline (keyless API not opened to browser origins)", () => {
  it("answers preflight with 204 and NO Access-Control-Allow-Origin", async () => {
    const res = await app.request(
      TOOL,
      { method: "OPTIONS", headers: { Origin: "https://evil.example", "CF-Connecting-IP": "203.0.113.30" } },
      flagOn,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Vary")).toContain("Origin");
  });
});

describe("audit ledger hardening (D1-write-DoS)", () => {
  it("does NOT audit a pre-fetch validation failure (cheap invalid input writes 0 rows)", async () => {
    const res = await post("198.51.100.66", { accession_no: "bogus" }); // 422, pre-fetch
    expect(res.status).toBe(422);
    const rows = await drizzle(env.DB).select().from(auditLog);
    expect(rows.length).toBe(0); // isolated D1 per test — invalid traffic cannot spam the ledger
  });

  it("writes a non-reversible client_hash (not the raw IP) on an audited outcome", async () => {
    // A VALID accession that 404s upstream → FilingNotFound: past validation, did real
    // upstream work, so it IS audited. Proves the keyed HMAC client_hash reaches the row.
    const ip = "198.51.100.77";
    const accNoDash = "000032019325000201";
    fetchMock
      .get(SEC)
      .intercept({ path: `/Archives/edgar/data/320193/${accNoDash}/index.json`, method: "GET" })
      .reply(404, "");

    const res = await post(ip, { accession_no: "0000320193-25-000201" });
    expect(res.status).toBe(404); // FilingNotFound

    const rows = await drizzle(env.DB).select().from(auditLog);
    expect(rows.length).toBe(1); // isolated D1 per test
    const row = rows[0]!;
    expect(row.outcome).toBe("FilingNotFound");
    const expected = await clientHash(env.HASH_SALT!, callerBucket(ip));
    expect(row.clientHash).toBe(expected);
    expect(row.clientHash).toMatch(/^[0-9a-f]{64}$/); // sha256 hex
    expect(row.clientHash).not.toContain(ip); // never the raw address
  });
});

describe("global fair-access budget DO (RPC plumbing)", () => {
  it("acquires an upstream slot through the real coordinator DO", async () => {
    const id = env.COORDINATOR.idFromName(`plumbing-${crypto.randomUUID()}`);
    const stub = env.COORDINATOR.get(id);
    const r = await stub.acquireUpstream();
    expect(r.ok).toBe(true);
    expect(typeof r.retryAfterSeconds).toBe("number");
  });
});
