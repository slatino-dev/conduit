import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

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
