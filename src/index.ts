import { Hono } from "hono";
import type { Context } from "hono";
import { EdgarClient } from "./edgar/client";
import { durableObjectBudget } from "./edgar/budget";
import { ConduitError } from "./edgar/errors";
import {
  runGetFilingSection,
  runListFilings,
  runResolveCompany,
  runSearchFilings,
} from "./tools/runner";
import {
  clientIdentify,
  corsBaseline,
  devFlagGate,
  inboundBodyLimit,
  inboundRateLimit,
  securityHeaders,
  type AppEnv,
} from "./security/middleware";
import { internalErrorResponse, problemResponse } from "./security/problem";
import { resolveHashSalt } from "./security/config";
import { handleMcpRequest } from "./mcp/server";

/**
 * Conduit — remote MCP server over SEC EDGAR (Cloudflare Worker, Hono).
 *
 * Exposed now: `/healthz` and a DEV-ONLY, flag-gated tool route. The `/mcp` streamable-HTTP
 * surface and playground BFF are NOT mounted — they arrive after the invariant-#6 connector
 * spike. Deploy stays physically blocked (workers_dev=false + no routes + deploy guard);
 * this session lands the [SECURITY/Opus] v0.5 posture but does NOT lift those guards or
 * author a deploy job — that awaits Sam's ratification (README + docs/security-posture.md).
 *
 * The [SECURITY/Opus] inbound stack (headers · CORS baseline · body cap · per-IP abuse
 * control · client identification) wraps the /api surface here, so /mcp inherits it when
 * it mounts. The global ≤10 req/s SEC fair-access budget is enforced by the coordinator
 * DO via `durableObjectBudget`, replacing the first slice's no-op seam.
 */
const app = new Hono<AppEnv>();

// Site-wide security headers on every response (incl. /healthz and error bodies).
app.use("*", securityHeaders);

// Central, uniform error mapping (RFC 9457 problem+json). Stack traces never escape.
app.onError((err, c) => {
  if (err instanceof ConduitError) return problemResponse(c, err);
  return internalErrorResponse(c);
});

app.get("/healthz", (c) =>
  c.json({
    status: "ok",
    service: "conduit",
    version: "0.1.0",
    ts: new Date().toISOString(),
  }),
);

// ─── /mcp surface — STATELESS streamable-HTTP (invariant #6), [SECURITY/Opus] stack ──
// The same inbound chain that wraps /api wraps /mcp: CORS baseline → body cap → per-IP
// abuse control → client identification, then the MCP transport handles the JSON-RPC
// request. Per-tools/call audit rows are written inside the tool runner (Phase 1 tools).
// Site-wide security headers already apply via the app-level middleware above.
const mcp = new Hono<AppEnv>();
mcp.use("*", corsBaseline);
mcp.use("*", inboundBodyLimit);
mcp.use("*", inboundRateLimit);
mcp.use("*", clientIdentify);
mcp.all("*", (c) => handleMcpRequest(c.req.raw, { env: c.env, clientHash: c.get("clientHash") }));
app.route("/mcp", mcp);

// ─── /api surface — [SECURITY/Opus] inbound stack, in order ─────────────────────────
// devFlagGate is scoped to /dev/* and registered FIRST so a flag-off dev request 404s
// before it can consume a rate-limit slot. cors → body cap → abuse control → client id
// then run for every admitted /api request.
const api = new Hono<AppEnv>();
api.use("/dev/*", devFlagGate);
api.use("*", corsBaseline);
api.use("*", inboundBodyLimit);
api.use("*", inboundRateLimit);
api.use("*", clientIdentify);

/**
 * Build the transport-agnostic tool context for a dev request. The EDGAR client is wired
 * with the REAL global fair-access budget DO and the Cache API (+ KV via fromEnv). The
 * cursorSecret reuses the same HASH_SALT the clientIdentify middleware already validated
 * (fail-closed) so a caller cannot forge a continuation cursor.
 */
function toolContext(c: Context<AppEnv>) {
  const client = EdgarClient.fromEnv(c.env, durableObjectBudget(c.env.COORDINATOR), caches.default);
  return {
    client,
    db: c.env.DB,
    clientHash: c.get("clientHash"),
    cursorSecret: resolveHashSalt(c.env),
  };
}

// DEV-ONLY tool routes. Behind DEV_TOOL_ROUTES (from .dev.vars only); each carries the full
// inbound stack above; the global fair-access budget is the real coordinator DO.
api.post("/dev/tools/get_filing_section", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const result = await runGetFilingSection(body, toolContext(c));
  if (result.ok) return c.json(result.output, 200);
  return problemResponse(c, result.error);
});

api.post("/dev/tools/resolve_company", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const result = await runResolveCompany(body, toolContext(c));
  if (result.ok) return c.json(result.output, 200);
  return problemResponse(c, result.error);
});

api.post("/dev/tools/list_filings", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const result = await runListFilings(body, toolContext(c));
  if (result.ok) return c.json(result.output, 200);
  return problemResponse(c, result.error);
});

api.post("/dev/tools/search_filings", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const result = await runSearchFilings(body, toolContext(c));
  if (result.ok) return c.json(result.output, 200);
  return problemResponse(c, result.error);
});

app.route("/api", api);

// [SECURITY/Opus] The coordinator DO must be exported from the Worker's main module.
export { ConduitCoordinator } from "./security/coordinator";

export default app;
