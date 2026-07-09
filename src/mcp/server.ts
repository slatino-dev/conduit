import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

/**
 * [SECURITY/Opus] Conduit's /mcp surface — STATELESS streamable-HTTP (invariant #6).
 *
 * Raw @modelcontextprotocol/sdk path (settled at the Phase 0 connector spike, recorded in
 * docs/research/oss-decisions.md), NOT the agents-sdk McpAgent + per-session DO fallback.
 * The transport is constructed with `sessionIdGenerator: undefined`, so no session id is
 * ever issued and no per-request state is held between requests: any isolate serves any
 * request. Both the McpServer and its transport are built PER REQUEST so there is zero
 * shared mutable state across concurrent requests in one isolate — the strongest reading
 * of the stateless invariant. `enableJsonResponse` returns a single JSON-RPC response
 * (application/json) rather than opening an SSE stream, which is all the request/response
 * tool surface needs.
 *
 * This is the Phase 0 SPIKE build: one trivial `ping` tool, mounted so a real claude.ai
 * custom connector (and curl) can validate the stateless protocol round-trip before the
 * four v0.5 tools are wired in (Phase 1). The [SECURITY/Opus] inbound stack (headers, CORS
 * baseline, body cap, per-IP abuse control, client-id) wraps this route in src/index.ts.
 */
function buildSpikeServer(): McpServer {
  const server = new McpServer({ name: "conduit", version: "0.1.0" });

  server.registerTool(
    "ping",
    {
      title: "Ping",
      description: "Liveness check — echoes an optional string and the server time.",
      inputSchema: { echo: z.string().max(200).optional() },
    },
    async ({ echo }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, ts: new Date().toISOString(), echo: echo ?? null }),
        },
      ],
    }),
  );

  return server;
}

/** Handle one MCP streamable-HTTP request (POST/GET/DELETE) and return a Web Response. */
export async function handleMcpRequest(request: Request): Promise<Response> {
  const server = buildSpikeServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
