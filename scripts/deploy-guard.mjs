#!/usr/bin/env node
/**
 * DEPLOY GUARD (scaffold item 1).
 *
 * `npm run deploy` (and its `predeploy`) route here and exit non-zero. Deploying
 * Conduit is BLOCKED pending the [SECURITY/Opus] v0.5 security posture — an
 * unauthenticated /mcp + tool surface must not ship before the global upstream
 * budget, inbound abuse control, and outbound containment are designed & reviewed.
 *
 * This is one of TWO independent guards; the other is structural: wrangler.toml sets
 * workers_dev = false and declares no routes/custom domain, so a bare `wrangler deploy`
 * also has no publish target. The absence of a CI deploy job is a third layer.
 *
 * Removing these guards is the [SECURITY/Opus] session's job, in its own commits,
 * AFTER the posture lands — so the removal appears in git history after the posture,
 * never before. See README + ARCHITECTURE.md runbook.
 */
console.error(
  [
    "",
    "  ✗ deploy blocked — pending [SECURITY/Opus] posture (see README + ARCHITECTURE item 8).",
    "",
    "  Conduit exposes an unauthenticated MCP + tool surface. It must NOT be published",
    "  before the security posture (global upstream budget DO, inbound abuse control,",
    "  outbound containment) is designed and reviewed by the Opus 4.8 security session.",
    "",
    "  Runtime evidence this phase = local `wrangler dev` ONLY (never --remote, never a",
    "  tunnel, never workers.dev). This guard, workers_dev=false + no routes, and the",
    "  absent CI deploy job are the three layers keeping that boundary honest.",
    "",
  ].join("\n"),
);
process.exit(1);
