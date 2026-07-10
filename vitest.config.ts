import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
// A 300KB head slice of the SAME real Apple 10-K — the cover + full table of contents +
// the real "Item 1A. Risk Factors" body heading + the following "Item 1B" heading. It is
// the fixture for the TOC-stub regression: the naive extractor keyed on the TOC entry and
// returned a ~25-char stub; this slice contains both the TOC entry and the real heading so
// the fix (skip the TOC cluster, anchor on the body heading) is provable over real bytes.
const aapl10kHeadFixture = readFileSync("./test/fixtures/aapl-10k-head-300k.htm", "utf8");

export default defineWorkersConfig({
  // The MCP SDK's Server statically imports ajv (via AjvJsonSchemaValidator); vitest-pool-
  // workers' transform cannot parse ajv's CJS. Conduit never runs ajv (tool I/O is zod), so
  // alias it (and ajv-formats) to inert stubs for tests only. The deployed Worker bundles the
  // real, dormant ajv via wrangler — this alias is NOT applied to production.
  resolve: {
    alias: {
      ajv: fileURLToPath(new URL("./test/stubs/ajv.mjs", import.meta.url)),
      "ajv-formats": fileURLToPath(new URL("./test/stubs/ajv-formats.mjs", import.meta.url)),
    },
  },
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
            AAPL_10K_HEAD_FIXTURE: aapl10kHeadFixture,
            // [SECURITY/Opus] test-only tuning: a real HMAC salt so client-id hashing
            // runs, and a SMALL per-caller window so the abuse-control trip test is
            // deterministic (each rate-limit test uses a unique CF-Connecting-IP so the
            // shared coordinator DO instance never cross-contaminates). These are NOT
            // secrets and are injected here, never in the committed wrangler.toml.
            HASH_SALT: "test-hmac-salt-not-a-real-secret-0123456789",
            RL_CALLER_MAX: "5",
            RL_CALLER_WINDOW_MS: "60000",
          },
        },
        wrangler: { configPath: "./wrangler.toml" },
      },
    },
  },
});
