# Frozen EDGAR research eval scenarios

`scenarios.json` holds the **10 citation-path research scenarios** the PRD's primary
metric scores. They are **content-only and FROZEN** as of **2026-07-08**.

## Why frozen before implementation
The PRD requires the scenarios committed **before Phase 1** so their difficulty is fixed
before any tool exists — scenarios can't be quietly authored to fit the finished server.
This directory carries scenario text + named target filing + expected citation URLs and
**nothing else**: no scorer code, no harness. The promptfoo scorer + CI wiring land in
Phase 2. **Editing any scenario requires Sam** (it moves the difficulty bar).

## Scope
Scenarios target ONLY the **v0.5 four-tool citation surface**
(`resolve_company`, `list_filings`, `search_filings`, `get_filing_section`). XBRL /
numeric-ground-truth scoring is a **v1 extension** and never blocks the dated primary
metric — so the **2026-08-05** date stays re-scopable by Sam without reworking these
(charter review finding #3).

## Two open flags (NOT resolved here)
1. **Pinned eval model** — a Sam decision (charter review finding #2). `scenarios.json`
   records the PRD's *proposed* model as a flag; nothing here ratifies it.
2. **Citation URLs** were captured live from SEC submissions (declared UA) on 2026-07-08
   and are canonical company-CIK archive paths. The Phase-2 scorer re-verifies each URL
   resolves to a real sec.gov document; a superseded filing is a maintenance event for Sam.

## Difficulty mix
easy (S01, S04, S07) · medium (S02, S03, S06, S08, S10) · hard (S05, S09). S08 is
deliberately an **agent-filed** 10-K (accession prefix ≠ company CIK) so it exercises
full CIK resolution via `list_filings`, which `get_filing_section`'s accession-prefix
shortcut cannot do alone.
