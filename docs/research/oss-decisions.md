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
- **HTML→markdown converter for filing sections**: run `oss-scout` for a Workers-compatible converter (turndown-class, must run without a DOM/Node globals on Workers) before hand-building; if none fits the runtime, the section-boundary heuristics are built (they are differentiator craft anyway). Outcome recorded here.

## Study only (NEVER copy code)
- **stefanoamorelli/sec-edgar-mcp** — **AGPL-3.0** (seen this session). Study its tool surface via README/docs only; AGPL code never enters this Apache-licensed repo. This is the license firewall for the whole project.
- **dgunning/edgartools** — MIT, Python. Study its tool shapes and section-extraction approach freely; no direct embed (wrong runtime).
- **Cloudflare remote-MCP reference workers** — study before the SDK-vs-McpAgent decision.
- **edgar.tools** — commercial hosted competitor; study its public tool naming/pricing framing only, no code.

## Build (differentiator, not forked)
The EDGAR client module (declared UA, budget, containment), section bounding + continuation cursors, XBRL answer shaping, the query-trace UI, the telemetry panel, and the citation eval scenarios. These are the product; they are not generic.

## License firewall note
Conduit ships Apache-2.0 (pending Sam's ratification). No AGPL/GPL code enters the repo. Model weights are not shipped (Workers AI is a hosted service call). Attribution preserved per each embedded project's license.
