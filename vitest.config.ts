import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * Tests run inside the REAL Cloudflare runtime (workerd) via vitest-pool-workers,
 * with miniflare-backed D1/KV as the real data layer — this is Conduit's stand-in
 * for Testcontainers (ARCHITECTURE stack commitments). Bindings come from wrangler.toml.
 */
export default defineWorkersConfig({
  test: {
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.toml" },
      },
    },
  },
});
