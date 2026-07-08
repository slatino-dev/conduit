# Security posture — v0.5 (implemented 2026-07-08, [SECURITY/Opus])

Implementation record for the controls specified in `ARCHITECTURE.md` → "Security posture"
and `BUILD-PLAN.md` → Phase 1 SECURITY items. Every mechanism here was designed,
implemented, and reviewed by Opus 4.8 only. The charter is the contract; this file records
what landed, the decisions taken, and what stays deferred.

> **Deploy remains blocked.** This session implemented the posture but did NOT lift the
> item-1 deploy guards or author a CI deploy job. Guard removal + deploy authoring are
> gated on Sam's explicit ratification of this posture (see "Still open" below). Their
> removal will land in a later commit, so it appears in git history AFTER the posture.

## Controls implemented (with the test that proves each)

| Control | Where | Test |
|---|---|---|
| Global ≤10 req/s SEC fair-access budget (invariant #1) | `security/coordinator.ts` (`TokenBucket` in one DO), wired at the EDGAR client seam via `edgar/budget.ts` `durableObjectBudget` | `security-rate.test.ts` (bucket exhaust/refill, adapter deny→`UpstreamRateDeferred`, fail-closed); `security-posture.test.ts` (real-DO `acquireUpstream` RPC) |
| Inbound abuse control, per-IP (`CF-Connecting-IP`, /64 bucket for IPv6) sliding window | `security/rate.ts` `SlidingWindowLog` in the DO; `security/middleware.ts` `inboundRateLimit` | `security-rate.test.ts` (window admit/deny/age-out, `callerBucket`); `security-posture.test.ts` (live 429 trip + `Retry-After` + `RateLimit-*`) |
| Uniform errors (RFC 9457 problem+json), `ClientBudgetExceeded` added | `security/problem.ts`, `edgar/errors.ts` | every `security-posture.test.ts` error assertion |
| Client identification: keyed HMAC-SHA256 over best-effort signal, salt = Worker secret, zero PII | `security/client-id.ts`, `clientIdentify` middleware, threaded into `audit_log.client_hash` | `security-posture.test.ts` (64-hex hash, not the raw IP, deterministic) |
| Request body-size cap (16 KiB) → 413 | `inboundBodyLimit` (Hono `bodyLimit`) | `security-posture.test.ts` (413 problem+json) |
| Security headers site-wide | `SECURITY_HEADERS` + `securityHeaders` middleware | `security-posture.test.ts` (on 200 and on error) |
| CORS baseline (no `Access-Control-Allow-Origin`; keyless API not opened to browser origins) | `corsBaseline` middleware | `security-posture.test.ts` (204 preflight, no ACAO) |
| Input validation at the boundary (Zod) → 422 | tool Zod schema + `QueryInvalid` | `security-posture.test.ts` (422) |
| Outbound containment: host allow-list + `CIK_RE`/`ACCESSION_RE`/`DOC_NAME_RE` charset gates; URLs built only from validated params; no client/model URL fetched | `edgar/config.ts`, `edgar/client.ts` | existing `edgar-client.test.ts` + charset gate assertion |

## Key decisions

- **One coordinator DO, in-memory state.** A single instance (`idFromName "global"`) is the
  serialization point for both the global SEC budget and per-caller counters. Counters are
  DO state, NOT KV, so their high-churn writes never touch the 1,000-writes/day KV budget
  (ARCHITECTURE Data model / KV note). State is in-memory: on hibernation/eviction (only
  after inactivity) the bucket refills to full and windows reset — both fail-safe, because
  eviction implies no recent traffic. No storage writes ⇒ trivially under the 10 ms CPU cap.
- **Fail closed on both budgets.** If the coordinator is unreachable, the upstream budget
  denies (never risk violating SEC fair access) and the inbound limiter denies. A missing
  `HASH_SALT` also fails closed (the /api surface 500s rather than hash with a weak salt).
- **Per-IP is authoritative; client hash is advisory.** On a keyless endpoint the caller
  signal is trivially rotated, so counting leans on `CF-Connecting-IP` (/64 for IPv6). The
  audit `client_hash` is best-effort attribution for analytics, not an integrity boundary.
- **Charset/CIK gate now; XBRL/frame gates later.** `CIK_RE` lands now (defense-in-depth for
  the caller-supplied-CIK tools). `XBRL_TAXONOMY`/`XBRL_TAG`/`FRAME_RE` gates ship with the
  tools that use them (Phase 2) — not invented before their surface exists.
- **Test-only tuning via env, never secrets in git.** `RL_CALLER_MAX`, window, and the
  budget capacity/refill are env-overridable ONLY so vitest can trip a limit deterministically;
  production leaves them unset and gets the SEC-fair-access defaults (10 req/s; 60 req/min per
  caller). `HASH_SALT` is a real secret (`wrangler secret put HASH_SALT`), never in git.

## Deferred (recorded, not built this session)

- **Playground denial-of-wallet** (per-IP/per-client neuron+token budgets in the DO, max-tokens
  cap, 1,000-neuron/day ceiling). No Workers AI call exists yet; ships in Phase 2 with the
  playground (ARCHITECTURE "Playground denial-of-wallet control").
- **Playground prompt-injection posture** (filing text as untrusted data into an LLM). Phase 2.
- **Full CORS tuning + full inbound-hygiene sweep** across `/api/*` and the playground. Phase 2.
- **Keyed tiers** (issuance/custody/revocation). v1.x, requirement recorded.
- **XBRL/frame charset gates.** With their tools (Phase 2).
- **Full `security-review` skill pass** over /mcp + EDGAR client + playground. Pre-launch gate.

## Still open (Sam decisions — do NOT resolve here)

- **Ratification of this posture** → only then may the item-1 deploy guards be lifted and a CI
  deploy job authored (both in a later commit, after this one in git history).
- **EDGAR User-Agent contact identity** (flagged default in `edgar/config.ts`).
- **License Apache-2.0** (proposed).
- The binding deployed-Worker CPU measurement on the largest real filer remains the BUILD-PLAN
  Phase 1 CPU gate; the first slice's bench margin is designed to pass it.
