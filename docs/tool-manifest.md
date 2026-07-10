# Tool manifest: Conduit

> The committed MCP surface. Zod schemas are the single source of truth: this page is generated from them at v1 so docs cannot desync. Exact shapes are finalized during each tool's SPEC step; the table below is the committed contract. **Pagination rule: every list tool carries both `limit` (max 100) and `cursor`.** Exempt by construction: `list_filing_documents` (bounded — a filing's document index is small and finite); `resolve_company` (single record). `get_company_facts` is NOT a list tool — it requires an explicit bounded `tags` set (≤5) rather than returning an unbounded fact stream (see notes). Every response carries citation fields (accession_no + sec.gov URL) so clients can always link primary sources.

## INVARIANT (verbatim, top of file)
**EDGAR fair access: max 10 req/s to SEC origins globally, declared User-Agent with contact info on every request, immediate backoff on 429/403, typed `UpstreamRateDeferred` to clients when the budget is exhausted. The server never queues past the budget or degrades into violation. (SEC Webmaster FAQ, verified 2026-07-08; 403 "Undeclared Automated Tool" reproduced live.)**

## Tools
Every tool: name, verb-first description (≤80 chars), params (Zod shape), class (all `read`), defer hint. Descriptions are the token surface; `tools/list` total is asserted ≤2,500 tokens in CI.

| Tool | Description (≤80 chars, verb-first) | Params (Zod shape) | Class | Defer | Ver |
|---|---|---|---|---|---|
| resolve_company | Resolve a ticker, company name, or CIK to its EDGAR entity record | `{ query: z.string().min(1) }` | read | no | v0.5 |
| list_filings | List a company's SEC filings filtered by form type and date range | `{ cik: CIK_RE, forms: z.array(z.string()).optional(), date_from: z.string().date().optional(), date_to: z.string().date().optional(), limit: z.number().max(100).default(20), cursor: z.string().optional() }` | read | no | v0.5 |
| search_filings | Search full text across EDGAR filings by phrase, form, and date | `{ query: z.string().min(1), forms: z.array(z.string()).optional(), date_from: z.string().date().optional(), date_to: z.string().date().optional(), limit: z.number().max(100).default(20), cursor: z.string().optional() }` | read | no | v0.5 |
| get_filing_section | Fetch one section of a filing as bounded markdown with citation info | `{ accession_no: z.string().regex(ACCESSION_RE), cik: CIK_RE.optional(), document: DOC_NAME.optional(), section: z.string().optional(), max_chars: z.number().max(MAX_SECTION).default(DEFAULT_SECTION), cursor: z.string().optional() }` | read | no | v0.5 |
| get_company_facts | Get a company's XBRL facts for an explicit set of tags (≤5) | `{ cik: CIK_RE, taxonomy: z.enum(['us-gaap','ifrs-full','dei']).default('us-gaap'), tags: z.array(XBRL_TAG).min(1).max(5), fy: z.number().optional(), fp: z.enum(['FY','Q1','Q2','Q3','Q4']).optional() }` | read | yes | v1 |
| get_concept | Get one XBRL concept for a company across reporting periods | `{ cik: CIK_RE, taxonomy: XBRL_TAXONOMY, tag: XBRL_TAG, unit: z.string().optional() }` | read | yes | v1 |
| compare_concept | Compare one XBRL concept across companies for a reporting frame | `{ taxonomy: XBRL_TAXONOMY, tag: XBRL_TAG, unit: z.string(), frame: FRAME_RE /* e.g. CY2025Q4I */ }` | read | yes | v1 |
| list_insider_transactions | List recent Form 4 insider transactions for a company | `{ cik: CIK_RE, limit: z.number().max(20).default(5), cursor: z.string().optional() }` | read | yes | v1 |
| list_filing_documents | List the documents inside a filing with types and sizes | `{ accession_no: z.string().regex(ACCESSION_RE) }` | read | yes | v1 |
| get_recent_filings | List the latest filings across all of EDGAR, filterable by form | `{ forms: z.array(z.string()).optional(), limit: z.number().max(100).default(40), cursor: z.string().optional() }` | read | yes | v1 |

Notes: `ACCESSION_RE` matches the SEC accession format `\d{10}-\d{2}-\d{6}`; `MAX_SECTION`/`DEFAULT_SECTION` are the section byte caps from ARCHITECTURE.md invariant #5. `cik` accepts a raw or zero-padded CIK; the EDGAR client normalizes to the 10-digit padded form. On `get_filing_section` the optional `cik` is the authoritative archive-folder CIK: SEC stores a filing under the subject company's CIK, which equals the accession prefix only for self-filers, so agent-filed filings 404 under prefix-derivation — callers pass the `cik` that `list_filings`/`search_filings` already surface (it rides the continuation cursor so paged calls need not re-supply it); omitting it falls back to accession-prefix derivation for self-filers. A **measured token cost** column is added once each tool's `tools/list` payload is tokenizer-measured (never estimated by hand).

### [SECURITY/Opus] Boundary charset validation on every URL-path segment
ARCHITECTURE invariant #2 requires upstream URLs be built only from validated accession/CIK — that guarantee has to be enforced in the schemas, not assumed. **No client-supplied string is interpolated into a `data.sec.gov` or `www.sec.gov/Archives` path without first passing an allow-charset check at the boundary.** The named schemas above are these checks (Opus-owned, finalized at each tool's SPEC step):
- `CIK_RE` = `z.string().regex(/^\d{1,10}$/)` — digits only, then zero-padded internally (a regex, not a bare `z.string()`).
- `XBRL_TAXONOMY` = `z.enum(['us-gaap','ifrs-full','dei','srt','invest'])` — known-set only, never a free string in a path.
- `XBRL_TAG` = `z.string().regex(/^[A-Za-z0-9_-]{1,120}$/)` — XBRL element charset; rejects `/`, `.`, `%`, whitespace, and encoded traversal.
- `FRAME_RE` = strict frame token `^CY\d{4}(Q[1-4]I?)?$`.
- `DOC_NAME` — the `document` argument is resolved against the filing's own document index (from `list_filing_documents`) rather than passed through; where passed directly it is a strict filename charset `^[A-Za-z0-9._-]{1,128}$` that rejects `/`, `..`, `%`, and any encoded traversal.
Host allow-list containment (data.sec.gov / efts.sec.gov / www.sec.gov) means the blast radius is public SEC only (no internal SSRF), but without these charset gates a crafted segment could still fetch arbitrary SEC paths — so the gates are mandatory, not defense-in-depth garnish.

`get_company_facts` is remapped (ARCHITECTURE invariant #11): rather than fetching the all-or-nothing multi-MB `companyfacts` document, it takes a required, bounded `tags` set (≤5) and issues one small `companyconcept` fetch per tag under the ≤5-fetch fan-out cap — which also gives it bounded output without needing a cursor. `list_insider_transactions` is **cache-first**, defaults to a small page (5), and pages Form 4 ownership-XML detail **lazily via the cursor** so one call stays within the ≤5-fetch fan-out cap and the 10 ms CPU cap (invariants #10–#11); the PRD's "most demoable tool" framing does not license unbounded upstream fan-out.

## Upstream mapping (which EDGAR family each tool hits)
- resolve_company → SEC ticker→CIK mapping file (path confirmed at build) + `/submissions`
- list_filings, get_recent_filings → data.sec.gov `/submissions/CIK##########.json`
- search_filings → efts.sec.gov full-text search
- get_filing_section, list_filing_documents → www.sec.gov/Archives (document text/index)
- get_company_facts → data.sec.gov `/api/xbrl/companyconcept/` once per required tag (≤5), NOT the multi-MB `/companyfacts/` all-in-one (invariant #11)
- get_concept, compare_concept → data.sec.gov `/api/xbrl/companyconcept/` · `/frames/`
- list_insider_transactions → `/submissions` filtered to Form 4, cache-first, ownership-XML parsed lazily per cursor page (≤5 uncached fetches/call, invariant #10)

## Resources
`filing://{accession_no}/{document}` exposes filing documents as MCP resources (read-only). Resource contents are section-bounded on read the same way `get_filing_section` bounds tool output; a raw multi-megabyte document is never returned whole.

## Prompts
Guided flows exposed as MCP prompts (showcase the full protocol surface, not just tools):
- `research_company` — resolve → recent filings → key facts, with citations.
- `earnings_deep_dive` — latest 10-K/10-Q sections + the XBRL concepts that matter, cited.
- `insider_check` — recent Form 4 activity for a company, summarized with links.

## Gateway-composability contract (Patchbay tenancy)
The committed conformance test asserts: every description is verb-first and ≤80 chars; every tool carries a read/write/destructive class (all `read` here); defer hints are present on secondary tools; the surface is registrable into Patchbay as pure config. This is the tenancy-proof gate (not calendar-dated).

## Capability → service table
| Capability | Service | Route | Status |
|---|---|---|---|
| Repo + CI | GitHub slatino-dev/conduit | `gh` CLI + GitHub MCP | existing |
| Deploy + platform | Cloudflare Workers/D1/DO/KV/R2 | `wrangler` CLI | existing acct |
| Analytics | PostHog cloud free | posthog + typed events.ts | **net-new**: project key → Worker secret (Opus-owned secret handling) |
| Error tracking | Sentry free | @sentry/cloudflare + Sentry MCP | **net-new**: project DSN |
| Docs lookups | Context7 MCP | existing | existing |
| Filings data | SEC EDGAR public endpoints | no key; **declared UA needs a contact identity from Sam — FLAG** | existing (public) |
| Playground inference | Workers AI free (10k neurons/day) | playground model only | existing acct |
