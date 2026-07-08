import { Hono } from "hono";
import type { Env } from "./env";

/**
 * Conduit — remote MCP server over SEC EDGAR (Cloudflare Worker, Hono).
 *
 * SCAFFOLD STATE: this entry exposes only `/healthz`. The `/mcp` streamable-HTTP
 * surface, the `/api/*` playground BFF, and the dev-only tool routes are NOT
 * mounted yet — they arrive with the first Backend Loop slice and, for anything
 * exposed beyond local `wrangler dev`, only after the [SECURITY/Opus] posture.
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

export default app;
