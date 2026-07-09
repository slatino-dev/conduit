# OSS decisions: Conduit

> Fork-first per the warehouse discipline. Each row: license tier (verified at the commit; noted if unchecked), what it permits HERE, integration mode, runners-up. Licenses re-checked at adoption commit, not from memory.

## Adopt (embed, permissive)
| Project | License (verify at commit) | What it permits here | Mode | Runners-up |
|---|---|---|---|---|
| @modelcontextprotocol/sdk | MIT (verify at commit) | Server role at /mcp AND client role in the playground; never hand-roll MCP framing | embed | Cloudflare agents-sdk McpAgent (decide below) |
| Hono | MIT (verify at commit) | Worker HTTP framework, routing, middleware | embed | itty-router (thinner, less middleware) |
| drizzle-orm | Apache-2.0 (verify at commit) | D1 schema + versioned migrations; SQL-transparent, edge-ready | embed | Prisma (heavier on Workers) |
| Zod | MIT (verify at commit) | Validation at every boundary incl. EDGAR responses; schemas are the single source for validation + manifest + types | embed | valibot (smaller, less ecosystem) |
| shadcn/ui + AI Elements + Streamdown | MIT (verify at commit) | Playground chat shell + streamed markdown, restyled through Signal Path tokens; never hand-build the streaming shell | embed | assistant-ui (heavier for this demo) |
| promptfoo | MIT (verify at commit) | Citation eval harness (10-scenario suite) in CI + /evals page | embed (dev/CI) | Custom scorer scripts (rejected: reinvents the wheel) |

## Decide at build (record outcome here)
- **Raw @modelcontextprotocol/sdk vs Cloudflare agents-sdk McpAgent** for the /mcp Worker: study Cloudflare's remote-MCP reference workers plus Context7 on modelcontextprotocol/typescript-sdk stateless streamable-HTTP mode; the stateless-core invariant (#6) is the deciding constraint. Outcome + rationale recorded here at Phase 1.
  - **OUTCOME (2026-07-09, Phase 0 connector spike) — RAW SDK, STATELESS.** `@modelcontextprotocol/sdk@1.29.0` ships `WebStandardStreamableHTTPServerTransport` (Web-standard `Request`→`Response`, explicitly Workers-compatible; Context7 confirmed, verified in `node_modules`). Built `src/mcp/server.ts` with `McpServer` + that transport in stateless mode (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), constructing server+transport PER REQUEST so no mutable state is shared across concurrent requests in an isolate — the strongest reading of invariant #6. No agents-sdk `McpAgent` and no per-session Durable Object.
    - **Curl-level protocol spike PASSED against the live custom domain** `https://conduit.samlatino.dev/mcp` (version `c7eee86a-ce44-416d-8166-72541229c596`, 2026-07-09): `initialize` → 200 with negotiated `protocolVersion` and **no `Mcp-Session-Id` header** (stateless confirmed); `tools/list` → tool returned; `tools/call` → executed — each an independent POST with a fresh per-request server, so no session requirement surfaced at the protocol level. Invariant #6 ratified at the curl level; the raw-SDK path is chosen.
    - **Runtime note:** the SDK `Server`'s default `AjvJsonSchemaValidator` is constructed but its `eval`/`new Function` compile path (illegal on workerd) is only hit by elicitation/structured-output result validation, which the tool surface never uses; tool input validation is zod (`server/mcp.js`). Confirmed clean on both local `wrangler dev` and deployed workerd.
    - **Still pending (needs Sam):** the fresh **claude.ai custom-connector** half of the spike (connect the live URL as a custom connector, run a real multi-tool session). Only Sam can drive claude.ai; URL reported to the orchestrator. If a real-client session requirement ever surfaces there, the recorded fallback is agents-sdk `McpAgent` + per-session DO — a design change requiring Sam's approval.
- **HTML→markdown converter for filing sections**: run `oss-scout` for a Workers-compatible converter (turndown-class, must run without a DOM/Node globals on Workers) before hand-building; if none fits the runtime, the section-boundary heuristics are built (they are differentiator craft anyway). Outcome recorded here.
  - **OUTCOME (2026-07-08, first slice) — BUILD (differentiator).** oss-scout run for the category. Candidates and why each fails THIS use:
    - **turndown** (MIT) — needs a DOM (`jsdom`/`DOMParser`); not available and not portable on workerd. ✗
    - **node-html-markdown** (MIT) — faster, but parses via a DOM-ish tree and is Node-oriented; not a portable single-window streaming path. ✗
    - **html-to-text** (MIT) — pure-JS via `htmlparser2` (no DOM), but buffers the whole document and emits text, not section-bounded markdown over a byte window. ✗
    - **htmlparser2** (MIT) — pure-JS streaming tokenizer, closest embeddable runner-up; but adds a dependency and still does neither markdown nor section bounding. Kept as the fallback tokenizer if the hand-built stripper ever needs robust malformed-HTML handling.
    - **HTMLRewriter** (workerd-native) — fastest in the Worker, but **cannot run in the Node bench**, so it can't be the code path we measure for the 10ms-cap de-risk. Recorded as the **Phase-1 swap option** if deployed Workers-Logs CPU ever demands it.
  - **Decision**: build `src/extraction/section.ts` — a dependency-free, O(n)-over-one-window pure-TS HTML→markdown + item-heading extractor. The section-boundary heuristics are differentiator craft (the charter's "Build" list), and portability is a hard requirement: the IDENTICAL code runs in the Node bench (`scripts/bench-extract.ts`) and in workerd. Measured worst-case p95 = **2.20ms** at a 512 KiB window over the real Apple 10-K (pass bar ≤5ms) — see the first-slice CPU bench.
  - **Known refinement (logged, not a blocker)**: heading detection currently matches the earliest `Item NX` occurrence, which in a 10-K is often the **Table-of-Contents entry** rather than the substantive section body. Real-section disambiguation (skip the TOC, resolve the body heading) is a section-quality follow-up; the CPU/window/cursor/cache/audit mechanics the slice de-risked are unaffected.

## Study only (NEVER copy code)
- **stefanoamorelli/sec-edgar-mcp** — **AGPL-3.0** (seen this session). Study its tool surface via README/docs only; AGPL code never enters this Apache-licensed repo. This is the license firewall for the whole project.
- **dgunning/edgartools** — MIT, Python. Study its tool shapes and section-extraction approach freely; no direct embed (wrong runtime).
- **Cloudflare remote-MCP reference workers** — study before the SDK-vs-McpAgent decision.
- **edgar.tools** — commercial hosted competitor; study its public tool naming/pricing framing only, no code.

## Build (differentiator, not forked)
The EDGAR client module (declared UA, budget, containment), section bounding + continuation cursors, XBRL answer shaping, the query-trace UI, the telemetry panel, and the citation eval scenarios. These are the product; they are not generic.

## License firewall note
Conduit ships Apache-2.0 (pending Sam's ratification). No AGPL/GPL code enters the repo. Model weights are not shipped (Workers AI is a hosted service call). Attribution preserved per each embedded project's license.
