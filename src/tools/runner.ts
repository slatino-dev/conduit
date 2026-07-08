import { ConduitError } from "../edgar/errors";
import { writeAudit } from "../db/audit";
import {
  auditParamsHash,
  getFilingSection,
  type GetFilingSectionOutput,
  type ToolContext,
} from "./get_filing_section";

/**
 * Transport-agnostic tool runner. Runs get_filing_section, TIMES it, and writes exactly
 * ONE audit row (invariant #3) on BOTH the success and typed-error paths — so no call
 * ever escapes the ledger. Returns a discriminated result the transport maps: JSON on
 * the dev route now, JSON-RPC on /mcp later. Unknown (non-Conduit) errors are re-thrown
 * after auditing so they surface as 500s without leaking internals.
 */
export type ToolRunResult =
  | { ok: true; output: GetFilingSectionOutput }
  | { ok: false; error: ConduitError };

export async function runGetFilingSection(
  rawInput: unknown,
  ctx: ToolContext,
): Promise<ToolRunResult> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const pHash = await auditParamsHash(rawInput);

  let cacheHit = false;
  let upstreamCount = 0;
  let outcome = "ok";
  let resultBytes = 0;
  let result: ToolRunResult;

  try {
    const r = await getFilingSection(rawInput, ctx);
    cacheHit = r.cacheHit;
    upstreamCount = r.upstreamCount;
    resultBytes = JSON.stringify(r.output).length;
    result = { ok: true, output: r.output };
  } catch (e) {
    if (e instanceof ConduitError) {
      outcome = e.code;
      result = { ok: false, error: e };
    } else {
      // Audit the anonymous failure, then re-throw (transport → 500, no internals leak).
      await writeAudit(ctx.db, {
        tool: "get_filing_section",
        paramsHash: pHash,
        cacheHit: 0,
        upstreamCount: 0,
        resultBytes: 0,
        latencyMs: Math.max(0, now() - started),
        outcome: "InternalError",
        clientHash: ctx.clientHash ?? null,
        ts: started,
      });
      throw e;
    }
  }

  await writeAudit(ctx.db, {
    tool: "get_filing_section",
    paramsHash: pHash,
    cacheHit: cacheHit ? 1 : 0,
    upstreamCount,
    resultBytes,
    latencyMs: Math.max(0, now() - started),
    outcome,
    clientHash: ctx.clientHash ?? null,
    ts: started,
  });

  return result;
}
