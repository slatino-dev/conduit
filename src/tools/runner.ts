import { ConduitError, QueryInvalid } from "../edgar/errors";
import { writeAudit } from "../db/audit";
import type { AuditLogInsert } from "../db/schema";
import {
  auditParamsHash,
  getFilingSection,
  type GetFilingSectionOutput,
  type ToolContext,
} from "./get_filing_section";

/**
 * Transport-agnostic tool runner. Runs get_filing_section, TIMES it, and writes ONE audit
 * row (invariant #3) for every call that did real work — success, upstream error, or an
 * internal error. Returns a discriminated result the transport maps: JSON on the dev route
 * now, JSON-RPC on /mcp later. Unknown (non-Conduit) errors are re-thrown after auditing
 * so they surface as 500s without leaking internals.
 *
 * Two abuse-hardening rules on the audit ledger (charter review finding: the audit write
 * is a D1 free-tier DoS amplifier — 100k writes/day is the binding cap):
 *   1. PRE-FETCH validation failures ({@link QueryInvalid}: bad params or a forged/
 *      undecodable cursor) are NOT audited. They do zero upstream work and carry no
 *      operational signal, so a flood of garbage input on the keyless surface can no
 *      longer amplify one cheap request into one D1 write.
 *   2. The audit write itself is NON-FATAL. If D1 rejects it (e.g. the daily write budget
 *      is spent) we structured-log and DEGRADE — the tool result still returns — instead
 *      of turning ledger exhaustion into a blanket 500 on the whole surface.
 */
export type ToolRunResult =
  | { ok: true; output: GetFilingSectionOutput }
  | { ok: false; error: ConduitError };

/**
 * Write an audit row, degrading (never throwing) on failure. Ledger exhaustion or any D1
 * write error is logged as structured JSON and swallowed so it cannot take a call down.
 */
async function safeAudit(
  db: D1Database,
  row: Omit<AuditLogInsert, "id" | "ts"> & { ts?: number },
): Promise<void> {
  try {
    await writeAudit(db, row);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "audit_write_failed",
        tool: row.tool,
        outcome: row.outcome,
        error: e instanceof Error ? e.message : "unknown",
      }),
    );
  }
}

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
    if (e instanceof QueryInvalid) {
      // Pre-fetch validation failure (bad params / forged cursor): zero upstream work,
      // no operational signal — do NOT write an audit row (D1-write-DoS hardening).
      return { ok: false, error: e };
    }
    if (e instanceof ConduitError) {
      outcome = e.code;
      result = { ok: false, error: e };
    } else {
      // Audit the anonymous failure (non-fatal), then re-throw (transport → 500, no leak).
      await safeAudit(ctx.db, {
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

  await safeAudit(ctx.db, {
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
