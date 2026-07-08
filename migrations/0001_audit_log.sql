CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`ts` integer NOT NULL,
	`tool` text NOT NULL,
	`params_hash` text NOT NULL,
	`cache_hit` integer NOT NULL,
	`upstream_count` integer NOT NULL,
	`result_bytes` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`outcome` text NOT NULL,
	`client_hash` text
);
--> statement-breakpoint
CREATE INDEX `audit_log_ts_idx` ON `audit_log` (`ts`);