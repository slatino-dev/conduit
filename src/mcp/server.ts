import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Env } from "../env";
import { EdgarClient } from "../edgar/client";
import { durableObjectBudget } from "../edgar/budget";
import { resolveHashSalt } from "../security/config";
import type { ToolContext } from "../tools/context";
import {
  runGetFilingSection,
  runListFilings,
  runResolveCompany,
  runSearchFilings,
  type ToolRunResult,
} from "../tools/runner";
import { resolveCompanyInput } from "../tools/resolve_company";
import { listFilingsInput } from "../tools/list_filings";
import { searchFilingsInput } from "../tools/search_filings";
import { getFilingSectionInput } from "../tools/get_filing_section";

/**
 * [SECURITY/Opus] Conduit's /mcp surface — STATELESS streamable-HTTP (invariant #6).
 *
 * Raw @modelcontextprotocol/sdk path (settled at the Phase 0 connector spike, recorded in
 * docs/research/oss-decisions.md), NOT the agents-sdk McpAgent + per-session DO fallback.
 * The transport runs with `sessionIdGenerator: undefined`, so no session id is issued and
 * no per-request state is held between requests: any isolate serves any request. Server +
 * transport are built PER REQUEST so there is zero shared mutable state across concurrent
 * requests in one isolate. `enableJsonResponse` returns a single JSON-RPC response rather
 * than opening an SSE stream, which is all the request/response tool surface needs.
 *
 * The four v0.5 citation-path tools (resolve_company, list_filings, search_filings,
 * get_filing_section) are exposed here. Every tools/call runs through the SAME transport-
 * agnostic runner the dev route uses, so the audit ledger (invariant #3), the global
 * ≤10 req/s SEC fair-access budget (coordinator DO, via the EDGAR client), and typed
 * errors apply identically. The [SECURITY/Opus] inbound stack (headers, CORS baseline,
 * body cap, per-IP abuse control, client-id) wraps this route in src/index.ts.
 *
 * DEEP-PAGING GATE (ARCHITECTURE #11/#47) — UNCHANGED, NOT LIFTED: get_filing_section
 * serves bounded byte windows and pages via a signed cursor. The one-time windowed
 * cache-fill that would bound total SEC egress for deep pages on large filers is NOT
 * implemented here and is NOT ratified; deep paging remains the documented, un-lifted
 * gate. Per-call cost stays bounded by the ≤5-fetch fan-out cap (invariant #10), the
 * per-IP inbound limit, and the global fair-access budget.
 */

/** Per-request dependencies threaded from the Hono context into the MCP tool handlers. */
export interface McpDeps {
  env: Env;
  /** Non-reversible caller hash set by the clientIdentify middleware (audit only). */
  clientHash: string | null;
}

/** Build the transport-agnostic tool context (same wiring as the dev route in index.ts). */
function buildToolContext(deps: McpDeps): ToolContext {
  const { env } = deps;
  const client = EdgarClient.fromEnv(env, durableObjectBudget(env.COORDINATOR), caches.default);
  return {
    client,
    db: env.DB,
    clientHash: deps.clientHash,
    cursorSecret: resolveHashSalt(env),
  };
}

/** Map a runner result to an MCP tools/call result: JSON text on success, isError on typed failure. */
function toToolResult<T>(result: ToolRunResult<T>) {
  if (result.ok) {
    return { content: [{ type: "text" as const, text: JSON.stringify(result.output) }] };
  }
  const err = result.error;
  return {
    isError: true as const,
    content: [
      { type: "text" as const, text: JSON.stringify({ error: err.code, message: err.message }) },
    ],
  };
}

/** Build the stateless MCP server with the four v0.5 tools bound to this request's context. */
function buildServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: "conduit", version: "0.1.0" });
  const ctx = buildToolContext(deps);

  server.registerTool(
    "resolve_company",
    {
      title: "Resolve company",
      description: "Resolve a ticker, company name, or CIK to its EDGAR entity record",
      inputSchema: resolveCompanyInput.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => toToolResult(await runResolveCompany(args, ctx)),
  );

  server.registerTool(
    "list_filings",
    {
      title: "List filings",
      description: "List a company's SEC filings filtered by form type and date range",
      inputSchema: listFilingsInput.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => toToolResult(await runListFilings(args, ctx)),
  );

  server.registerTool(
    "search_filings",
    {
      title: "Search filings",
      description: "Search full text across EDGAR filings by phrase, form, and date",
      inputSchema: searchFilingsInput.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => toToolResult(await runSearchFilings(args, ctx)),
  );

  server.registerTool(
    "get_filing_section",
    {
      title: "Get filing section",
      description: "Fetch one section of a filing as bounded markdown with citation info",
      inputSchema: getFilingSectionInput.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => toToolResult(await runGetFilingSection(args, ctx)),
  );

  return server;
}

/** Handle one MCP streamable-HTTP request (POST/GET/DELETE) and return a Web Response. */
export async function handleMcpRequest(request: Request, deps: McpDeps): Promise<Response> {
  const server = buildServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
