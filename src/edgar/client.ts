import {
  ALLOWED_EDGAR_HOSTS,
  BACKOFF,
  isAllowedEdgarHost,
  resolveUaContact,
  UPSTREAM_TIMEOUT_MS,
} from "./config";
import { ConduitError, FilingNotFound, UpstreamUnavailable } from "./errors";
import type { UpstreamBudget } from "./budget";

/**
 * THE single outbound choke point for SEC EDGAR (invariants #1, #2, #7).
 *
 * Every SEC fetch in the codebase goes through here, so the declared User-Agent, the
 * host allow-list, per-fetch timeout, retryable backoff, the fair-access budget seam,
 * and the Cache API read-through all live in exactly one place. No other module builds
 * a sec.gov URL or calls `fetch()` against SEC.
 *
 * Caching is split by mutability (ARCHITECTURE data-model): immutable filing bytes go
 * through the free/unmetered Cache API (see fetchWindow/fetchIndexJson); SMALL hot JSON
 * (ticker map, submissions, FTS pages) goes through KV under the 1,000-writes/day budget
 * (see fetchHotJson). KV is optional so unit tests that only drive documents need not
 * bind it; when absent, hot JSON simply serves through without caching.
 */
export interface EdgarClientDeps {
  ua: string;
  budget: UpstreamBudget;
  cache: Cache;
  /** Small hot-JSON cache (ARCHITECTURE data model). Absent → serve through, no caching. */
  kv?: KVNamespace;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Options for a hot-JSON read-through (see {@link EdgarClient.fetchHotJson}). */
export interface HotJsonOptions {
  /** KV key (namespaced by family, e.g. `sub:CIK…`, `tickers:all`, `fts:<hash>`). */
  kvKey: string;
  /** Per-family TTL in seconds (see config KV_TTL_SECONDS). */
  ttlSeconds: number;
  /** Maps a 404 to a tool-specific typed error (e.g. EntityNotFound). */
  notFound?: () => ConduitError;
}

export interface WindowResult {
  bytes: Uint8Array;
  /** Total document size when the server disclosed it (Content-Range/Length); else null. */
  totalBytes: number | null;
  /** True if the upstream honored Range with a 206 (SEC currently does NOT — see below). */
  servedRange: boolean;
  cacheHit: boolean;
  /** How many uncached upstream fetches this call issued (0 on cache hit). */
  upstreamCount: number;
}

export class EdgarClient {
  private readonly ua: string;
  private readonly budget: UpstreamBudget;
  private readonly cache: Cache;
  private readonly kv?: KVNamespace;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: EdgarClientDeps) {
    this.ua = deps.ua;
    this.budget = deps.budget;
    this.cache = deps.cache;
    this.kv = deps.kv;
    // Bind to globalThis: workerd's global fetch throws "Illegal invocation" if called
    // as a method (this !== globalThis), which storing it on the instance would cause.
    this.fetchImpl = deps.fetchImpl ?? fetch.bind(globalThis);
  }

  static fromEnv(
    env: { EDGAR_UA_CONTACT?: string; CACHE_KV?: KVNamespace },
    budget: UpstreamBudget,
    cache: Cache,
    fetchImpl?: typeof fetch,
  ): EdgarClient {
    return new EdgarClient({ ua: resolveUaContact(env), budget, cache, kv: env.CACHE_KV, fetchImpl });
  }

  private assertAllowed(url: URL): void {
    if (!isAllowedEdgarHost(url.hostname)) {
      // Never reachable via validated params (URLs are built from charset-gated
      // accession/CIK) — this is the belt-and-braces containment assertion.
      throw new UpstreamUnavailable(
        `refusing non-allow-listed host ${url.hostname} (allowed: ${ALLOWED_EDGAR_HOSTS.join(", ")})`,
      );
    }
  }

  /** One raw upstream GET: declared UA, timeout, bounded backoff on 429/503. */
  private async rawGet(url: URL, extraHeaders?: Record<string, string>): Promise<Response> {
    this.assertAllowed(url);
    let lastStatus = 0;
    for (let attempt = 1; attempt <= BACKOFF.maxAttempts; attempt++) {
      await this.budget.acquire(); // fair-access seam (invariant #1)
      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          headers: {
            // invariant #1: declared UA with contact on EVERY request. One source.
            // (Accept-Encoding is a forbidden header in the Workers runtime — it manages
            //  compression itself; setting it throws — so we deliberately do NOT set it.)
            "User-Agent": this.ua,
            ...extraHeaders,
          },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), // invariant #7
        });
      } catch (e) {
        // Timeout / network abort → typed error, never raw passthrough.
        throw new UpstreamUnavailable(
          `upstream fetch failed (${e instanceof Error ? e.name : "unknown"})`,
        );
      }
      lastStatus = res.status;
      if (res.status === 429 || res.status === 503) {
        if (attempt < BACKOFF.maxAttempts) {
          await sleep(backoffDelay(attempt));
          continue;
        }
      }
      return res;
    }
    throw new UpstreamUnavailable(`upstream still ${lastStatus} after ${BACKOFF.maxAttempts} attempts`);
  }

  /**
   * Fetch the accession folder `index.json` (small, immutable → Cache API). Used to
   * resolve the primary document when the caller did not name one.
   */
  async fetchIndexJson(url: URL): Promise<{ json: unknown; cacheHit: boolean; upstreamCount: number }> {
    const key = new Request(url.toString());
    const cached = await this.cache.match(key);
    if (cached) {
      return { json: await cached.json(), cacheHit: true, upstreamCount: 0 };
    }
    const res = await this.rawGet(url);
    if (res.status === 404) throw new FilingNotFound(`accession index not found: ${url.pathname}`);
    if (!res.ok) throw new UpstreamUnavailable(`index.json upstream ${res.status}`);
    const text = await res.text();
    // A filed accession's document index is immutable → long, explicit Cache-Control.
    // (The Workers Cache API will NOT store a response that lacks caching headers.)
    await this.cache.put(
      key,
      new Response(text, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      }),
    );
    return { json: JSON.parse(text), cacheHit: false, upstreamCount: 1 };
  }

  /**
   * Read-through fetch of SMALL, mutable hot JSON (ticker map, submissions, FTS pages)
   * via KV, NOT the Cache API — these change (unlike filing documents), so they carry a
   * per-family TTL (ARCHITECTURE data model). Returns UNTRUSTED `unknown`; the caller
   * Zod-parses it (parse-don't-validate at the third-party boundary), exactly like
   * fetchIndexJson.
   *
   * KV write discipline (ARCHITECTURE "KV write-budget math"): we write ONLY on a miss
   * (never on a hit), and the write is NON-FATAL — if KV rejects it (daily 1,000-write
   * budget spent, or the 1-write/s/key limit under concurrent misses) we structured-log
   * and serve the freshly-fetched JSON through WITHOUT caching, rather than fail the call
   * over a cache-write limit. When no KV is bound, every call serves through.
   */
  async fetchHotJson(
    url: URL,
    opts: HotJsonOptions,
  ): Promise<{ json: unknown; cacheHit: boolean; upstreamCount: number }> {
    this.assertAllowed(url);
    if (this.kv) {
      const cached = await this.kv.get(opts.kvKey);
      if (cached !== null) return { json: JSON.parse(cached), cacheHit: true, upstreamCount: 0 };
    }
    const res = await this.rawGet(url);
    if (res.status === 404) {
      throw opts.notFound ? opts.notFound() : new UpstreamUnavailable(`upstream 404: ${url.pathname}`);
    }
    if (!res.ok) throw new UpstreamUnavailable(`hot-json upstream ${res.status}`);
    const text = await res.text();
    if (this.kv) {
      try {
        await this.kv.put(opts.kvKey, text, { expirationTtl: opts.ttlSeconds });
      } catch (e) {
        // Serve through on a spent KV write budget — never fail a call over a cache write.
        console.error(
          JSON.stringify({
            level: "warn",
            event: "kv_write_failed",
            key: opts.kvKey,
            error: e instanceof Error ? e.message : "unknown",
          }),
        );
      }
    }
    return { json: JSON.parse(text), cacheHit: false, upstreamCount: 1 };
  }

  /**
   * Read a bounded byte window of an immutable filing document.
   *
   * LIVE FINDING (2026-07-08): www.sec.gov/Archives IGNORES `Range` (200 + chunked
   * transfer-encoding, no Accept-Ranges — S3-fronted). We still SEND the Range header
   * (correct + free if SEC ever enables it), but the window is enforced CLIENT-SIDE:
   * we stream the body and stop after `offset + windowBytes` bytes, then cancel — so a
   * 5–15 MB 10-K never fully lands in the isolate and extraction only ever sees one
   * window. This is what preserves invariant #11's CPU/memory bound.
   *
   * The window is keyed into the Cache API by a synthetic `?__win=offset-len` URL so a
   * repeat call (or a re-followed cursor) is a cache hit — proving cache_hit=true on the
   * second call without a second SEC fetch.
   */
  async fetchWindow(
    url: URL,
    offset: number,
    windowBytes: number,
  ): Promise<WindowResult> {
    const cacheUrl = new URL(url.toString());
    cacheUrl.searchParams.set("__win", `${offset}-${windowBytes}`);
    const cacheKey = new Request(cacheUrl.toString());

    const cached = await this.cache.match(cacheKey);
    if (cached) {
      const total = cached.headers.get("X-Conduit-Total");
      return {
        bytes: new Uint8Array(await cached.arrayBuffer()),
        totalBytes: total ? Number(total) : null,
        servedRange: cached.headers.get("X-Conduit-Served-Range") === "1",
        cacheHit: true,
        upstreamCount: 0,
      };
    }

    const end = offset + windowBytes - 1;
    const res = await this.rawGet(url, { Range: `bytes=${offset}-${end}` });
    if (res.status === 404) throw new FilingNotFound(`filing document not found: ${url.pathname}`);
    if (res.status !== 200 && res.status !== 206) {
      throw new UpstreamUnavailable(`document upstream ${res.status}`);
    }
    const servedRange = res.status === 206;

    // Total size: Content-Range ("bytes a-b/TOTAL") when 206, else Content-Length.
    let totalBytes: number | null = null;
    const cr = res.headers.get("Content-Range");
    if (cr) {
      const slash = cr.lastIndexOf("/");
      const t = slash !== -1 ? Number(cr.slice(slash + 1)) : NaN;
      if (Number.isFinite(t)) totalBytes = t;
    } else {
      const cl = res.headers.get("Content-Length");
      if (cl && Number.isFinite(Number(cl))) totalBytes = Number(cl);
    }

    const bytes = await readBoundedWindow(res, servedRange ? 0 : offset, windowBytes);

    await this.cache.put(
      cacheKey,
      new Response(bytes, {
        headers: {
          "X-Conduit-Total": totalBytes === null ? "" : String(totalBytes),
          "X-Conduit-Served-Range": servedRange ? "1" : "0",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      }),
    );

    return { bytes, totalBytes, servedRange, cacheHit: false, upstreamCount: 1 };
  }
}

/**
 * Read at most `windowBytes` of the body starting `skip` bytes in, then cancel the
 * stream. This is the invariant-#11 bound: with SEC ignoring Range (200 full body), we
 * MUST NOT buffer the whole document — we discard up to `skip`, keep `windowBytes`, and
 * cancel. Never allocates more than one window plus one chunk.
 */
async function readBoundedWindow(res: Response, skip: number, windowBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    // No stream (shouldn't happen for these documents) — fall back to a bounded slice.
    const all = new Uint8Array(await res.arrayBuffer());
    return all.subarray(skip, skip + windowBytes);
  }
  const reader = res.body.getReader();
  const out = new Uint8Array(windowBytes);
  let filled = 0;
  let skipped = 0;
  try {
    while (filled < windowBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      if (skipped < skip) {
        const drop = Math.min(skip - skipped, chunk.length);
        skipped += drop;
        if (drop === chunk.length) continue;
        chunk = chunk.subarray(drop);
      }
      const take = Math.min(windowBytes - filled, chunk.length);
      out.set(chunk.subarray(0, take), filled);
      filled += take;
    }
  } finally {
    // Cancel the remainder — this is what stops a 15 MB document from fully downloading.
    await reader.cancel().catch(() => {});
  }
  return filled === windowBytes ? out : out.subarray(0, filled);
}

function backoffDelay(attempt: number): number {
  const base = Math.min(BACKOFF.maxMs, BACKOFF.baseMs * 2 ** (attempt - 1));
  return base / 2 + Math.random() * (base / 2); // full-ish jitter
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
