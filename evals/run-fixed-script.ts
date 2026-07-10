/**
 * Fixed-tool-call-script eval runner (PRD primary-metric fallback).
 *
 * WHY THIS EXISTS: the Phase-1 eval-model tool-calling gate FAILED (3/10; see
 * RESULTS-2026-07-09.md). BUILD-PLAN Phase 1 pre-authorizes the response — adopt the PRD's
 * fixed-tool-call-script fallback for the primary metric now. The PRD defines that fallback as
 * "a lighter-weight harness — a fixed tool-call script scored on the same citation resolvers"
 * and RESULTS names the sanctioned path: "the known resolve -> list -> get_filing_section path
 * per scenario, scored on the same citation resolvers."
 *
 * WHAT IT DOES: for each of the 10 frozen scenarios (evals/scenarios/scenarios.json) it runs a
 * DETERMINISTIC scripted sequence of MCP tool calls against the live stateless /mcp surface.
 * The only per-scenario inputs are legitimate user intent — a company reference (ticker), a
 * form filter, and (where the scenario names one) a section label. Every accession / citation
 * URL is EXTRACTED from live tool output and compared against the frozen oracle; no identifier
 * is ever hardcoded from the answer key.
 *
 * MODEL ROLE UNDER THE FALLBACK: none. The PRD's fixed-script fallback is "scored on the same
 * citation resolvers" — deterministic scorers (URL resolves to a real sec.gov document AND the
 * answer cites the named filing). The PRD assigns the pinned model no residual role in this
 * mode, so the minimal deterministic interpretation removes it entirely — which is the whole
 * point of the fallback (the model's tool-selection unreliability is exactly what failed the
 * gate). The final answer is a deterministic composition of tool outputs. (Ambiguity flagged in
 * RESULTS-2026-07-09.md: if Sam later wants the model retained for prose synthesis, that is a
 * one-line addition with scoring still on the citation resolver.)
 *
 * SCORING (per team-lead brief + PRD deterministic scorer): a scenario PASSES when
 *   (1) the scripted citation-backbone calls (resolve -> list, plus search where the scenario
 *       is search-primary) all succeed, AND
 *   (2) the final synthesized answer contains every expected citation URL, AND
 *   (3) each expected citation URL resolves to a real sec.gov document (HTTP 200, declared UA).
 * get_filing_section is exercised as a content step where a section is named, but its outcome
 * does NOT gate the citation pass — the citation comes from list/search, which build the URL
 * from the resolved company CIK. Section-fetch outcomes are reported separately so the
 * documented server-side limits (agent-filed accession-prefix CIK; short-Item-only /
 * within-first-window section labels) are surfaced, NOT hidden.
 *
 * RUN: npx tsx evals/run-fixed-script.ts   (plain fetch, no repo deps; Node >=22)
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const MCP_URL = "https://conduit.samlatino.dev/mcp";
// Declared UA for the SEC citation-resolution checks (SEC fair access; mirrors
// src/edgar/config.ts DEFAULT_UA_CONTACT — the eval hits www.sec.gov directly, not via /mcp).
const SEC_UA = "Conduit-Eval/0.1 (+https://conduit.samlatino.dev) latinosammy22@gmail.com";
const MCP_PACE_MS = 2200; // stay well under the 30/min per-IP inbound limit
const SEC_PACE_MS = 700; // polite pacing under SEC's 10 req/s ceiling

const __dirname = dirname(fileURLToPath(import.meta.url));

interface ScenarioTarget {
  company: string;
  cik: number;
  form: string;
  accession: string;
  filing_date: string;
  primary_document: string;
  section?: string;
}
interface Scenario {
  id: string;
  difficulty: string;
  tools_expected: string[];
  question: string;
  target: ScenarioTarget;
  expected_citation_urls: string[];
}

/** Per-scenario deterministic script inputs (user intent only — never the answer). */
interface Script {
  /** resolve_company query — a plain company reference a user would type. */
  resolveQuery: string;
  /** form filter for list_filings. */
  form: string;
  /** true for the search-primary scenario: also run search_filings as a live locator. */
  searchLocator?: { query: string; date_from?: string };
  /** section label to fetch as a content step (only where the scenario names one). */
  section?: string;
}

const SCRIPTS: Record<string, Script> = {
  "S01-apple-latest-10k": { resolveQuery: "AAPL", form: "10-K" },
  "S02-nvidia-risk-factors": { resolveQuery: "NVDA", form: "10-K", section: "Item 1A" },
  "S03-tesla-mdna": { resolveQuery: "TSLA", form: "10-K", section: "Item 7" },
  "S04-microsoft-recent-10q": { resolveQuery: "MSFT", form: "10-Q" },
  "S05-amazon-aws-search": {
    resolveQuery: "AMZN",
    form: "10-K",
    searchLocator: { query: "Amazon Web Services", date_from: "2026-01-01" },
  },
  "S06-apple-risk-factors": { resolveQuery: "AAPL", form: "10-K", section: "Item 1A" },
  "S07-berkshire-accession": { resolveQuery: "BRK-B", form: "10-K" },
  "S08-microsoft-business-overview": { resolveQuery: "MSFT", form: "10-K", section: "Item 1" },
  "S09-nvidia-10q-cashflow": {
    resolveQuery: "NVDA",
    form: "10-Q",
    searchLocator: { query: "NVIDIA liquidity capital resources", date_from: "2026-01-01" },
  },
  "S10-tesla-latest-10q-cover": { resolveQuery: "TSLA", form: "10-Q", section: "cover" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ToolCallResult {
  ok: boolean;
  output: any;
  errorCode?: string;
  errorMessage?: string;
}

let mcpCallCount = 0;

/** One MCP tools/call against the stateless streamable-HTTP surface (enableJsonResponse). */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  mcpCallCount++;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: mcpCallCount,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as any;
  const content = body?.result?.content;
  const text = Array.isArray(content) ? content[0]?.text : undefined;
  if (text === undefined) {
    return { ok: false, output: null, errorCode: "NO_CONTENT", errorMessage: JSON.stringify(body).slice(0, 200) };
  }
  const parsed = JSON.parse(text);
  if (body.result?.isError) {
    return { ok: false, output: parsed, errorCode: parsed.error ?? "ERROR", errorMessage: parsed.message };
  }
  return { ok: true, output: parsed };
}

/** Citation resolver: does the sec.gov URL resolve to a real document? (HTTP 200, declared UA). */
async function citationResolves(url: string): Promise<boolean> {
  const res = await fetch(url, { method: "HEAD", headers: { "User-Agent": SEC_UA } });
  return res.status === 200;
}

interface ScenarioResult {
  id: string;
  difficulty: string;
  backboneOk: boolean;
  citationUrl: string | null;
  citationMatches: boolean;
  citationResolves: boolean;
  sectionOutcome: string; // "n/a" | "ok" | "limited: <reason>"
  pass: boolean;
  note: string;
}

async function runScenario(sc: Scenario): Promise<ScenarioResult> {
  const script = SCRIPTS[sc.id];
  if (!script) throw new Error(`no script for ${sc.id}`);
  const notes: string[] = [];
  let backboneOk = true;

  // Step 1: resolve_company — thread the returned CIK forward (never a hardcoded CIK).
  const resolve = await callTool("resolve_company", { query: script.resolveQuery });
  await sleep(MCP_PACE_MS);
  if (!resolve.ok) {
    return {
      id: sc.id, difficulty: sc.difficulty, backboneOk: false, citationUrl: null,
      citationMatches: false, citationResolves: false, sectionOutcome: "n/a", pass: false,
      note: `resolve_company failed: ${resolve.errorCode} ${resolve.errorMessage ?? ""}`.trim(),
    };
  }
  const cik = String(resolve.output.cik);

  // Step 2 (optional): search_filings live locator for search-primary scenarios.
  if (script.searchLocator) {
    const searchArgs: Record<string, unknown> = {
      query: script.searchLocator.query,
      forms: [script.form],
      limit: 10,
    };
    if (script.searchLocator.date_from) searchArgs.date_from = script.searchLocator.date_from;
    const search = await callTool("search_filings", searchArgs);
    await sleep(MCP_PACE_MS);
    if (!search.ok) {
      backboneOk = false;
      notes.push(`search_filings failed: ${search.errorCode}`);
    } else {
      const hit = (search.output.hits ?? []).find(
        (h: any) => String(h.cik).replace(/^0+/, "") === cik.replace(/^0+/, "") && h.accession_no === sc.target.accession,
      );
      notes.push(hit ? "search located target filing" : `search returned ${search.output.hits?.length ?? 0} hits (target not top-ranked)`);
    }
  }

  // Step 3: list_filings — the authoritative citation source (URL built from the resolved CIK).
  const list = await callTool("list_filings", { cik, forms: [script.form], limit: 5 });
  await sleep(MCP_PACE_MS);
  if (!list.ok || !Array.isArray(list.output.filings) || list.output.filings.length === 0) {
    return {
      id: sc.id, difficulty: sc.difficulty, backboneOk: false, citationUrl: null,
      citationMatches: false, citationResolves: false, sectionOutcome: "n/a", pass: false,
      note: `list_filings failed/empty: ${list.errorCode ?? "no filings"} ${notes.join("; ")}`.trim(),
    };
  }
  // EDGAR's recent slice is reverse-chronological: filings[0] is the most recent.
  const latest = list.output.filings[0];
  const citationUrl: string = latest.citation.url;

  // Step 4 (optional): get_filing_section content step where the scenario names a section.
  let sectionOutcome = "n/a";
  if (script.section) {
    const section = await callTool("get_filing_section", {
      accession_no: latest.accession_no,
      section: script.section,
      cik, // authoritative folder CIK from resolve_company — the real resolve->list->get_section flow
    });
    await sleep(MCP_PACE_MS);
    if (section.ok) {
      sectionOutcome = `ok (${section.output.section_label ?? "?"}, ${section.output.content_markdown?.length ?? 0} chars)`;
    } else {
      // Documented, out-of-scope-to-fix server limits (RESULTS-2026-07-09.md).
      sectionOutcome = `limited: ${section.errorCode}`;
      notes.push(`get_filing_section ${script.section} -> ${section.errorCode}`);
    }
  }

  // Deterministic final answer (composition of tool outputs — no model).
  const answer =
    `${sc.target.company}: most recent ${script.form} is ${latest.accession_no}, filed ${latest.filing_date}. ` +
    `Source: ${citationUrl}`;

  const citationMatches = sc.expected_citation_urls.every((u) => answer.includes(u));
  let resolves = false;
  if (citationMatches) {
    resolves = true;
    for (const u of sc.expected_citation_urls) {
      if (!(await citationResolves(u))) resolves = false;
      await sleep(SEC_PACE_MS);
    }
  }

  const pass = backboneOk && citationMatches && resolves;
  return {
    id: sc.id,
    difficulty: sc.difficulty,
    backboneOk,
    citationUrl,
    citationMatches,
    citationResolves: resolves,
    sectionOutcome,
    pass,
    note: notes.join("; "),
  };
}

async function main() {
  const scenariosPath = join(__dirname, "scenarios", "scenarios.json");
  const data = JSON.parse(readFileSync(scenariosPath, "utf-8"));
  const scenarios: Scenario[] = data.scenarios;

  const results: ScenarioResult[] = [];
  for (const sc of scenarios) {
    process.stderr.write(`running ${sc.id}...\n`);
    results.push(await runScenario(sc));
  }

  const passCount = results.filter((r) => r.pass).length;

  // Markdown table for the results file.
  console.log(`\n## Fixed-script run — ${passCount}/${results.length} PASS\n`);
  console.log("| Scenario | Difficulty | Backbone | Citation matches | Resolves | Section fetch | Result |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(
      `| ${r.id} | ${r.difficulty} | ${r.backboneOk ? "ok" : "FAIL"} | ${r.citationMatches ? "yes" : "no"} | ` +
        `${r.citationResolves ? "200" : "no"} | ${r.sectionOutcome} | ${r.pass ? "PASS" : "FAIL"} |`,
    );
  }
  console.log(`\n**Total: ${passCount}/${results.length}. MCP tool calls made: ${mcpCallCount}.**`);
  console.log(`\nJSON: ${JSON.stringify({ passCount, total: results.length, mcpCallCount, results })}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
