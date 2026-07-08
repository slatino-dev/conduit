import { Hono } from "hono";
import type { Env } from "./env";
import { EdgarClient } from "./edgar/client";
import { noopBudget } from "./edgar/budget";
import { ConduitError } from "./edgar/errors";
import { runGetFilingSection } from "./tools/runner";

/**
 * Conduit — remote MCP server over SEC EDGAR (Cloudflare Worker, Hono).
 *
 * Exposed now: `/healthz` and a DEV-ONLY tool route. The `/mcp` streamable-HTTP surface
 * and the playground BFF are NOT mounted — they arrive after the invariant-#6 connector
 * spike and, for anything beyond local `wrangler dev`, only after the [SECURITY/Opus]
 * posture. Deploy is physically blocked (workers_dev=false + no routes + deploy guard).
 */
const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) =>
  c.json({
    status: "ok",
    service: "conduit",
    version: "0.1.0",
    ts: new Date().toISOString(),
  }),
);

// ─── DEV-ONLY tool route (get_filing_section) ───────────────────────────────────
// Enabled ONLY when DEV_TOOL_ROUTES is set, and that flag is read ONLY from .dev.vars
// (never wrangler.toml [vars]) so it can never be flipped on via committed production
// config. A committed test asserts this route is DEAD (404) when the flag is unset —
// that assertion is what stops an unreviewed, unauthenticated endpoint from shipping
// later. This route carries NO auth/rate-limit ([SECURITY/Opus]-owned) and MUST NOT be
// exposed beyond local `wrangler dev`.
app.post("/api/dev/tools/get_filing_section", async (c) => {
  if (!c.env.DEV_TOOL_ROUTES) return c.notFound(); // flag off → 404, as if unmounted

  const body = await c.req.json().catch(() => ({}));
  const client = EdgarClient.fromEnv(c.env, noopBudget, caches.default);

  // problem+json responder — c.json() would force application/json, so use c.body().
  const problem = (p: { status: number; retryAfterSeconds?: number }) => {
    c.header("Content-Type", "application/problem+json");
    if (p.retryAfterSeconds !== undefined) c.header("Retry-After", String(p.retryAfterSeconds));
    return c.body(JSON.stringify(p), p.status as ContentfulStatus);
  };

  try {
    const result = await runGetFilingSection(body, { client, db: c.env.DB });
    if (result.ok) return c.json(result.output, 200);
    return problem(result.error.toProblem());
  } catch (e) {
    if (e instanceof ConduitError) return problem(e.toProblem());
    // Non-Conduit error → 500, no internals (stack traces never leave the Worker).
    return problem({
      type: "about:blank",
      title: "InternalError",
      status: 500,
      code: "InternalError",
      detail: "internal error",
    } as unknown as { status: number });
  }
});

type ContentfulStatus = 200 | 400 | 404 | 413 | 422 | 429 | 500 | 502;

export default app;
