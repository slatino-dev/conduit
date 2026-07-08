import { drizzle } from "drizzle-orm/d1";
import { auditLog, type AuditLogInsert } from "./schema";
import { ulid } from "../util/ids";

/**
 * Write exactly one audit row (invariant #3). Called on EVERY tools/call — success or
 * typed error. `client_hash` is passed NULL in this slice ([SECURITY/Opus] owns the
 * hashing scheme). The row carries only non-PII operational facts: never params bodies
 * or query text (the params are recorded solely as a SHA-256 in `paramsHash`).
 */
export async function writeAudit(
  db: D1Database,
  row: Omit<AuditLogInsert, "id" | "ts"> & { ts?: number },
): Promise<void> {
  const d = drizzle(db);
  await d.insert(auditLog).values({
    id: ulid(),
    ts: row.ts ?? Date.now(),
    tool: row.tool,
    paramsHash: row.paramsHash,
    cacheHit: row.cacheHit,
    upstreamCount: row.upstreamCount,
    resultBytes: row.resultBytes,
    latencyMs: row.latencyMs,
    outcome: row.outcome,
    clientHash: row.clientHash ?? null,
  });
}
