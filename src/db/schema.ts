import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

/**
 * D1 schema (drizzle-orm). Versioned migrations only — NEVER `db push` (ARCHITECTURE
 * anti-list). Migrations are generated with `npm run migrate:generate` and applied
 * with `npm run migrate` (wrangler d1 migrations apply), tracked in git.
 *
 * SCAFFOLD STATE: this is the migration-pipeline bootstrap. The content tables from
 * the ARCHITECTURE data model — `audit_log` (invariant #3), `entities`, `daily_stats`,
 * `eval_runs` — are OWNED BY LATER WORK: `audit_log` lands with the first Backend Loop
 * slice (migration 0001); the reference/rollup/eval tables land with their features.
 * `schema_meta` below is a real-but-minimal bootstrap so the migration pipeline is
 * proven end-to-end (generate → apply → query) without preempting that owned schema.
 */
export const schemaMeta = sqliteTable("schema_meta", {
  /** Metadata key, e.g. "scaffold_bootstrap". */
  key: text("key").primaryKey(),
  /** Metadata value. */
  value: text("value").notNull(),
  /** Unix epoch millis this row was written (UTC by construction). */
  updatedAt: integer("updated_at").notNull(),
});

export type SchemaMetaRow = typeof schemaMeta.$inferSelect;

/**
 * `audit_log` — invariant #3: EVERY tools/call writes exactly one row. NO params
 * bodies, NO query text, NO PII. `client_hash` is left NULL in this slice: the hashing
 * scheme is [SECURITY/Opus]-owned and nothing is invented here. `ts` is indexed for the
 * retention-window prune (a later cron); the table is the telemetry + integrity ledger
 * the /evals + telemetry panel read from.
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    /** ULID (invariant #8), assigned app-side. */
    id: text("id").primaryKey(),
    /** Unix epoch millis, UTC by construction (invariant #8). */
    ts: integer("ts").notNull(),
    /** Tool name (enum-bounded in app code), e.g. "get_filing_section". */
    tool: text("tool").notNull(),
    /** SHA-256 hex of the canonical params — never the params themselves (invariant #3). */
    paramsHash: text("params_hash").notNull(),
    /** 1 if served from cache, else 0. */
    cacheHit: integer("cache_hit").notNull(),
    /** Uncached upstream fetches this call issued (fan-out audit, invariant #10). */
    upstreamCount: integer("upstream_count").notNull(),
    /** Bytes of the serialized result (result-cap audit, invariant #5). */
    resultBytes: integer("result_bytes").notNull(),
    /** End-to-end handler latency in ms. */
    latencyMs: integer("latency_ms").notNull(),
    /** "ok" | error code (ConduitErrorCode). */
    outcome: text("outcome").notNull(),
    /** Opaque non-reversible caller hash — NULL until [SECURITY/Opus] owns the scheme. */
    clientHash: text("client_hash"),
  },
  (t) => [index("audit_log_ts_idx").on(t.ts)],
);

export type AuditLogRow = typeof auditLog.$inferSelect;
export type AuditLogInsert = typeof auditLog.$inferInsert;
