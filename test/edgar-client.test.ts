import { describe, it, expect, beforeEach } from "vitest";
import { EdgarClient } from "../src/edgar/client";
import { noopBudget, denyingBudget } from "../src/edgar/budget";
import { UpstreamRateDeferred, UpstreamUnavailable, FilingNotFound } from "../src/edgar/errors";
import { DEFAULT_UA_CONTACT } from "../src/edgar/config";

/**
 * EDGAR client (the outbound choke point) unit tests. Uses an INJECTED fetch so we can
 * assert the declared-UA fair-access invariant on EVERY request, construct Range
 * headers, and drive 206 / 200-fallback / timeout / backoff / budget-denied paths
 * deterministically without hammering SEC. The Cache API is the real workerd cache.
 */
const DOC_URL = new URL("https://www.sec.gov/Archives/edgar/data/320193/000000000000000000/x.htm");

type Call = { url: string; headers: Record<string, string> };

function recordingFetch(
  handler: (call: Call, attempt: number) => { status: number; body?: BodyInit | null; headers?: Record<string, string> },
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    const h = new Headers(init?.headers);
    h.forEach((v, k) => (headers[k] = v));
    calls.push({ url, headers });
    const r = handler({ url, headers }, calls.length);
    return new Response(r.body ?? null, { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

let cache: Cache;
beforeEach(async () => {
  // Fresh per-key isolation via unique URLs; use the real default cache.
  cache = caches.default;
});

function uniqueDocUrl(): URL {
  const u = new URL(DOC_URL.toString());
  u.pathname = u.pathname.replace("x.htm", `${crypto.randomUUID().slice(0, 8)}.htm`);
  return u;
}

describe("EdgarClient fair access + windowing", () => {
  it("sends the declared User-Agent on EVERY outbound fetch (invariant #1)", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: "x".repeat(50) }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    await client.fetchWindow(uniqueDocUrl(), 0, 100);
    expect(calls.length).toBe(1);
    const ua = calls[0]!.headers["user-agent"];
    expect(ua).toBe(DEFAULT_UA_CONTACT);
    expect(ua).toMatch(/@|http/); // carries contact info
  });

  it("constructs a Range header for the requested window", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: "x".repeat(50) }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    await client.fetchWindow(uniqueDocUrl(), 256, 128);
    expect(calls[0]!.headers["range"]).toBe("bytes=256-383");
  });

  it("parses a 206 + Content-Range as a served range with total size", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      status: 206,
      body: "y".repeat(64),
      headers: { "Content-Range": "bytes 0-63/999999" },
    }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    const r = await client.fetchWindow(uniqueDocUrl(), 0, 64);
    expect(r.servedRange).toBe(true);
    expect(r.totalBytes).toBe(999999);
    expect(r.bytes.length).toBe(64);
  });

  it("200-FALLBACK SAFETY: server ignores Range → read at most windowBytes then cancel", async () => {
    // SEC's real behavior: 200 with the WHOLE body. We must keep only the window.
    const big = "A".repeat(10 * 1024); // 10 KiB body
    const { fetchImpl } = recordingFetch(() => ({ status: 200, body: big }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    const r = await client.fetchWindow(uniqueDocUrl(), 0, 512);
    expect(r.servedRange).toBe(false);
    expect(r.bytes.length).toBe(512); // never buffered the whole 10 KiB
  });

  it("200-FALLBACK with offset: skips `offset` bytes then keeps the window", async () => {
    const body = "0123456789".repeat(100); // 1000 bytes, positional
    const { fetchImpl } = recordingFetch(() => ({ status: 200, body }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    const r = await client.fetchWindow(uniqueDocUrl(), 10, 5);
    expect(new TextDecoder().decode(r.bytes)).toBe("01234"); // bytes 10..14 of the repeat
  });

  it("caches the window: a repeat call is a cache hit with 0 upstream fetches", async () => {
    let hits = 0;
    const { fetchImpl } = recordingFetch(() => {
      hits++;
      return { status: 200, body: "z".repeat(200) };
    });
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    const url = uniqueDocUrl();
    const first = await client.fetchWindow(url, 0, 100);
    const second = await client.fetchWindow(url, 0, 100);
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(second.upstreamCount).toBe(0);
    expect(hits).toBe(1);
  });

  it("maps a timeout/abort to UpstreamUnavailable (invariant #7)", async () => {
    const fetchImpl = (async () => {
      throw new DOMException("aborted", "TimeoutError");
    }) as unknown as typeof fetch;
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    await expect(client.fetchWindow(uniqueDocUrl(), 0, 100)).rejects.toBeInstanceOf(UpstreamUnavailable);
  });

  it("backs off on 503 then succeeds within the attempt cap", async () => {
    const { fetchImpl, calls } = recordingFetch((_c, attempt) =>
      attempt < 3 ? { status: 503 } : { status: 200, body: "ok".repeat(50) },
    );
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    const r = await client.fetchWindow(uniqueDocUrl(), 0, 50);
    expect(calls.length).toBe(3);
    expect(r.bytes.length).toBe(50);
  });

  it("maps a 404 to FilingNotFound", async () => {
    const { fetchImpl } = recordingFetch(() => ({ status: 404 }));
    const client = new EdgarClient({ ua: DEFAULT_UA_CONTACT, budget: noopBudget, cache, fetchImpl });
    await expect(client.fetchWindow(uniqueDocUrl(), 0, 100)).rejects.toBeInstanceOf(FilingNotFound);
  });

  it("raises UpstreamRateDeferred through the budget seam (invariant #1)", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: "x" }));
    const client = new EdgarClient({
      ua: DEFAULT_UA_CONTACT,
      budget: denyingBudget(2),
      cache,
      fetchImpl,
    });
    const err = await client.fetchWindow(uniqueDocUrl(), 0, 100).catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamRateDeferred);
    expect((err as UpstreamRateDeferred).retryAfterSeconds).toBe(2);
    expect(calls.length).toBe(0); // budget denied before any upstream fetch
  });
});
