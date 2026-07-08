import { readFileSync } from "node:fs";
import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";

/**
 * Tests run inside the REAL Cloudflare runtime (workerd) via vitest-pool-workers, with
 * miniflare-backed D1/KV/Cache as the real data layer — Conduit's stand-in for
 * Testcontainers (ARCHITECTURE stack commitments). Bindings come from wrangler.toml.
 *
 * Migrations are read from ./migrations (the SAME versioned SQL that ships) and applied
 * to the test D1 in test/apply-migrations.ts — so the tests exercise the real schema and
 * a broken migration fails the suite (the migration check, in-process).
 */
const migrations = await readD1Migrations("./migrations");
// Injected so a test can assert the committed wrangler.toml never sets DEV_TOOL_ROUTES
// in a [vars] block (the flag must come only from .dev.vars).
const wranglerTomlText = readFileSync("./wrangler.toml", "utf8");
// The committed ~1MiB real Apple 10-K fixture, injected as a binding so the workerd
// execution-proof test can run the extractor over it (workerd has no fs at runtime).
const aapl10kFixture = readFileSync("./test/fixtures/aapl-10k-1mib.htm", "utf8");

export default defineWorkersConfig({
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    poolOptions: {
      workers: {
        main: "./src/index.ts",
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            WRANGLER_TOML_TEXT: wranglerTomlText,
            AAPL_10K_FIXTURE: aapl10kFixture,
          },
        },
        wrangler: { configPath: "./wrangler.toml" },
      },
    },
  },
});
