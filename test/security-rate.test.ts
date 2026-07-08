import { describe, it, expect } from "vitest";
import { SlidingWindowLog, TokenBucket } from "../src/security/rate";
import { callerBucket } from "../src/security/client-id";
import { durableObjectBudget } from "../src/edgar/budget";
import { UpstreamRateDeferred } from "../src/edgar/errors";
import type { ConduitCoordinator } from "../src/security/coordinator";

/**
 * [SECURITY/Opus] — pure rate-limiting primitives, deterministic with an injected clock.
 * The authoritative proof of the global fair-access budget's exhaustion + refill and the
 * inbound sliding-window semantics; the DO merely holds instances of these.
 */
describe("TokenBucket (global SEC fair-access budget — invariant #1)", () => {
  it("allows up to capacity, then denies with a retry-after", () => {
    const t = 0;
    const b = new TokenBucket(2, 1, () => t);
    expect(b.tryAcquire().ok).toBe(true);
    expect(b.tryAcquire().ok).toBe(true);
    const denied = b.tryAcquire();
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("refills over time up to capacity", () => {
    let t = 0;
    const b = new TokenBucket(2, 1, () => t);
    b.tryAcquire();
    b.tryAcquire();
    expect(b.tryAcquire().ok).toBe(false);
    t = 1000; // 1s → +1 token at 1/s
    expect(b.tryAcquire().ok).toBe(true);
    expect(b.tryAcquire().ok).toBe(false); // only one refilled
  });

  it("never exceeds capacity on long idle", () => {
    let t = 0;
    const b = new TokenBucket(3, 1, () => t);
    t = 100_000; // long idle
    expect(b.tryAcquire().ok).toBe(true);
    expect(b.tryAcquire().ok).toBe(true);
    expect(b.tryAcquire().ok).toBe(true);
    expect(b.tryAcquire().ok).toBe(false); // capped at 3, not 100_000
  });

  it("caps retry-after at 60s when refill is disabled", () => {
    const b = new TokenBucket(1, 0, () => 0);
    expect(b.tryAcquire().ok).toBe(true);
    const denied = b.tryAcquire();
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
  });
});

describe("SlidingWindowLog (inbound per-caller abuse control)", () => {
  it("admits up to the limit within the window, then denies", () => {
    const w = new SlidingWindowLog(3, 1000);
    expect(w.hit(0).ok).toBe(true);
    expect(w.hit(10).ok).toBe(true);
    const third = w.hit(20);
    expect(third.ok).toBe(true);
    expect(third.remaining).toBe(0);
    const denied = w.hit(30);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(denied.limit).toBe(3);
  });

  it("frees capacity as old hits age out of the window", () => {
    const w = new SlidingWindowLog(2, 1000);
    w.hit(0);
    w.hit(0);
    expect(w.hit(0).ok).toBe(false);
    expect(w.hit(1001).ok).toBe(true); // the t=0 hits have aged out
  });
});

describe("callerBucket (per-IP /64 authoritative key — never PII in D1)", () => {
  it("keeps IPv4 whole and namespaces it", () => {
    expect(callerBucket("203.0.113.7")).toBe("ip4:203.0.113.7");
  });
  it("reduces IPv6 to its /64 prefix (resists address rotation)", () => {
    const a = callerBucket("2001:db8:abcd:1234:1:2:3:4");
    const b = callerBucket("2001:db8:abcd:1234:9:9:9:9"); // same /64, different host
    expect(a).toBe(b);
    expect(a).toContain("/64");
  });
  it("expands :: compression before taking the /64", () => {
    expect(callerBucket("2001:db8::1")).toBe(callerBucket("2001:db8:0:0:0:0:0:2"));
  });
  it("collapses a missing address to one shared bucket", () => {
    expect(callerBucket(null)).toBe("ip:unknown");
    expect(callerBucket(undefined)).toBe("ip:unknown");
  });
});

describe("durableObjectBudget adapter (seam → coordinator DO)", () => {
  function fakeNs(stub: { acquireUpstream: () => Promise<{ ok: boolean; retryAfterSeconds: number }> }) {
    return {
      idFromName: () => ({}) as DurableObjectId,
      get: () => stub,
    } as unknown as DurableObjectNamespace<ConduitCoordinator>;
  }

  it("maps a denied budget to UpstreamRateDeferred carrying retry-after", async () => {
    const ns = fakeNs({ acquireUpstream: async () => ({ ok: false, retryAfterSeconds: 7 }) });
    const err = await durableObjectBudget(ns).acquire().catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamRateDeferred);
    expect((err as UpstreamRateDeferred).retryAfterSeconds).toBe(7);
  });

  it("FAILS CLOSED (denies) when the coordinator is unreachable", async () => {
    const ns = fakeNs({
      acquireUpstream: async () => {
        throw new Error("coordinator down");
      },
    });
    const err = await durableObjectBudget(ns).acquire().catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamRateDeferred); // never fail-open on the SEC budget
  });

  it("resolves silently when the budget allows", async () => {
    const ns = fakeNs({ acquireUpstream: async () => ({ ok: true, retryAfterSeconds: 0 }) });
    await expect(durableObjectBudget(ns).acquire()).resolves.toBeUndefined();
  });
});
