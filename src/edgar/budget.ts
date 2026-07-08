import { UpstreamRateDeferred } from "./errors";
import { COORDINATOR_INSTANCE } from "../security/config";
import type { ConduitCoordinator } from "../security/coordinator";

/**
 * The global fair-access budget SEAM (invariant #1).
 *
 * The REAL implementation — a single Durable Object serializing the global ≤10 req/s
 * SEC budget across every colo/caller — is [SECURITY/Opus]-owned and lands with the
 * security posture. This slice defines ONLY the seam so the EDGAR client is written
 * against it now and the DO drops in later with zero client rewrite. This module does
 * NOT implement rate limiting; it names the shape and ships a no-op that always allows.
 */
export interface UpstreamBudget {
  /**
   * Acquire permission for ONE upstream SEC fetch. Resolves when allowed; throws
   * {@link UpstreamRateDeferred} (carrying retry-after) when the global budget is spent.
   * The real DO makes this a serialized token-bucket acquire; the no-op resolves at once.
   */
  acquire(): Promise<void>;
}

/** No-op budget for the slice: always allows. Opus's DO replaces this at the seam. */
export const noopBudget: UpstreamBudget = {
  acquire: () => Promise.resolve(),
};

/**
 * A denying budget — only used by tests to exercise the {@link UpstreamRateDeferred}
 * path end to end without a DO. Never wired into the runtime.
 */
export function denyingBudget(retryAfterSeconds = 1): UpstreamBudget {
  return {
    acquire: () =>
      Promise.reject(
        new UpstreamRateDeferred("global SEC fair-access budget exhausted", retryAfterSeconds),
      ),
  };
}

/**
 * [SECURITY/Opus] The REAL budget: routes every acquire through the single coordinator
 * Durable Object so the global ≤10 req/s SEC ceiling is honored across all isolates/colos
 * (invariant #1). This is what the runtime wires at the seam, replacing {@link noopBudget}.
 *
 * FAILS CLOSED: if the coordinator is unreachable we deny (UpstreamRateDeferred) rather
 * than risk violating SEC fair access — never fail open on the upstream budget.
 */
export function durableObjectBudget(
  ns: DurableObjectNamespace<ConduitCoordinator>,
  instanceName: string = COORDINATOR_INSTANCE,
): UpstreamBudget {
  return {
    async acquire(): Promise<void> {
      let decision: { ok: boolean; retryAfterSeconds: number };
      try {
        const stub = ns.get(ns.idFromName(instanceName));
        decision = await stub.acquireUpstream();
      } catch {
        throw new UpstreamRateDeferred("fair-access coordinator unavailable", 5);
      }
      if (!decision.ok) {
        throw new UpstreamRateDeferred(
          "global SEC fair-access budget exhausted",
          decision.retryAfterSeconds,
        );
      }
    },
  };
}
