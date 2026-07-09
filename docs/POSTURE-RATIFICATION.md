# Conduit v0.5 security posture: ratification package for Sam

Prepared 2026-07-09 for Sam's sign-off. This is the decision brief that sits in front of
`docs/security-posture.md` (the implementation record). Read this to decide; read that for
the mechanism detail. Nothing here changes code or lifts a guard; ratification is a Sam
decision recorded at the bottom of this file.

**What this asks you to approve:** that the implemented-and-tested v0.5 controls are an
acceptable security floor for a keyless, internet-reachable `/mcp` + tool surface, so the
three deploy guards may be lifted (by the Opus security session, in a later commit) and the
server can go live for the Phase 1 dogfood gate.

**What this is NOT:** it is not a launch sign-off, not a full `security-review` pass, and
not approval of the playground. Those are separate, later gates (see scope section).

Note on a separate flag you already cleared: on 2026-07-09 you ratified the EDGAR
User-Agent contact string. That is a different decision from this one. The UA ratification
did not unblock deploy; this posture ratification is the gate that does.

---

## 1. What you are ratifying, control by control

Every control below is implemented and has a passing test in this session's suite (81/81
green). Cross-checked against `test/security-posture.test.ts` and `test/security-rate.test.ts`.
Honesty caveat up front: all of this evidence is from the local worker test runtime
(vitest-pool-workers / miniflare). None of it is production evidence, because deploy is
blocked. That is expected at this phase; the point of ratifying is to unblock the first real
deploy where production evidence can finally be gathered.

| Control | What it protects against | Residual risk you are accepting |
|---|---|---|
| **Global 10 req/s SEC fair-access budget** (one coordinator Durable Object, token bucket) | Conduit as a whole exceeding SEC's fair-access ceiling and getting the whole tool blocked | In-memory bucket: on DO eviction the bucket refills to full. Fail-safe (eviction implies no recent traffic), but a cold-start burst up to capacity is possible. Bounded by capacity, never unbounded. |
| **Inbound per-IP abuse control** (sliding window, `CF-Connecting-IP`, IPv6 collapsed to /64) | One caller draining the shared budget or hammering the endpoint; 429 + `Retry-After` + `RateLimit-*` on trip | Per-IP is evadable by a distributed source (botnet, rotating IPs). It is the authoritative backstop, not a strong identity boundary. Accepted for a free public endpoint; keyed tiers are the future stronger control. |
| **Fail-closed on both budgets** | A crash or unreachable coordinator silently disabling rate limits | If the coordinator is down, the surface denies traffic (upstream and inbound both deny). This trades availability for safety on purpose. A coordinator outage means Conduit returns errors rather than flooding SEC. |
| **Request body-size cap (16 KiB) to 413** | Large-body memory/CPU abuse on the keyless surface | 16 KiB is generous for MCP JSON-RPC; no known legitimate request needs more. Low risk. |
| **Boundary input validation (Zod) to 422** | Malformed or injected params reaching a handler or an upstream path | Only as complete as the schemas. The four v0.5 tools are covered; new tools must add their own schemas (enforced by the Backend Loop). |
| **Outbound containment** (host allow-list + `CIK_RE` / `ACCESSION_RE` / `DOC_NAME_RE` charset gates; URLs built only from validated params) | SSRF; any client or model supplied string reaching an internal or arbitrary host | Closed by construction for the current tools. Tested in `edgar-client.test.ts`. XBRL/frame charset gates are deferred with the Phase 2 tools that need them (no surface exists for them yet). |
| **Signed continuation cursors** (HMAC-SHA256 over the byte offset, constant-time verify) | A forged cursor forcing a full-document SEC download per request and draining the shared budget | Depends on `HASH_SALT` secrecy. Salt is a real Worker secret, never in git. Tested in `get-filing-section.test.ts`. |
| **Audit ledger is not a DoS amplifier** | Cheap invalid traffic amplifying into D1 writes and exhausting the 100k/day cap; ledger exhaustion 500-ing the surface | Validation failures are no longer audited, and the audit write is non-fatal (degrade on failure). Accepted consequence: some cheap invalid traffic is not recorded, by design. |
| **Client identification** (keyed HMAC-SHA256, zero PII, salted with a Worker secret) | Storing raw IPs / PII in the audit log | Best-effort attribution only, trivially rotated on a keyless endpoint. It is analytics, not an integrity boundary. Stated as such. |
| **Uniform errors (RFC 9457 problem+json), no stack traces leave the Worker** | Internal detail leaking to callers | Low risk; standard hardening. |
| **Security headers site-wide + CORS baseline** (no `Access-Control-Allow-Origin`) | The keyless API being callable from arbitrary browser origins | Baseline only. The full CORS tuning that lets remote MCP connectors work without opening the surface is a Phase 2 item. For the connector-spike phase this baseline is the intended posture. |

---

## 2. The three deploy guards and exactly what lifting each one exposes

Deploy is blocked by three independent layers. Ratification authorizes the Opus security
session to remove them, in its own later commit. Here is precisely what each removal exposes.

1. **`scripts/deploy-guard.mjs`** (npm run deploy exits non-zero).
   Lifting it: allows the deploy command to run at all. Alone it exposes nothing, because
   guard 2 still means there is nowhere to publish.

2. **`wrangler.toml`: `workers_dev = false` and no routes / custom domain.**
   Lifting it (setting a route or custom domain): this is the real exposure. It puts a
   keyless `/mcp` + tool surface on the public internet at a discoverable address
   (`conduit.samlatino.dev`). From that moment, anyone can call the tools. The v0.5 posture
   above is exactly what stands between that surface and abuse. This is the guard whose
   removal is the actual go-live.

3. **No CI deploy job.**
   Lifting it (adding a deploy workflow): automates publishing on merge to main. Exposes
   nothing beyond guard 2; it is a convenience/repeatability layer.

Also required before or alongside guard removal (not a guard, but a hard prerequisite):
the `wrangler.toml` binding IDs are placeholders today (D1 `database_id` is all-zeros, KV
`id` is a stand-in). Real D1 / KV / Durable Object resources must be provisioned and their
real IDs wired in, or deploy fails immediately regardless of the guards.

---

## 3. What ratification does NOT cover (scope boundaries, so this is unambiguous)

Ratifying this posture does not approve any of the following. Each is a separate, later gate:

- **The deep-paging exposure gate.** `get_filing_section` is correct on early windows but is
  not to be exposed on large filers until the one-time windowed cache-fill lands and its
  deep-fill streaming time is measured on a deployed Worker against the 8s per-fetch timeout
  (ARCHITECTURE #11). Until then, exposure stays capped to the connector spike and small
  filings. Ratifying the posture does not lift this cap.
- **Playground controls.** Denial-of-wallet (per-client neuron/token budgets, daily neuron
  ceiling) and prompt-injection posture are Phase 2. No Workers AI call exists yet.
- **Full inbound-hygiene sweep + full CORS tuning** across `/api/*` and the playground. Phase 2.
- **Keyed access tiers** (issuance, custody, revocation). Deferred to v1.x, requirement recorded.
- **XBRL / frame charset gates.** Ship with their Phase 2 tools.
- **A full `security-review` skill pass** over `/mcp` + the EDGAR client + the playground.
  This remains a pre-launch gate, distinct from this posture ratification.
- **The binding deployed-Worker CPU measurement.** The local bench passes (p95 2.69ms
  worst-case at 512 KiB on 2026-07-09, under the 5ms bar and 10ms cap), but the binding
  number is on-Worker CPU time, which only becomes measurable after deploy.

---

## 4. Post-ratification sequence (the order things happen after you sign)

This is a checklist, not something this session executes. Steps b onward are the Opus
security session's and the build sessions' work, in order.

- [x] **a. You sign** the ratification line in section 5 (or send back changes). Signed by Sam 2026-07-09.
- [ ] **b. Opus security session** provisions real Cloudflare resources: D1 database, KV
      namespace, the coordinator Durable Object; wires their real IDs into `wrangler.toml`;
      adds a route or custom domain (`conduit.samlatino.dev`); sets the `HASH_SALT` Worker
      secret. Same session lifts the three guards in its own commit, so guard removal appears
      in git history after this posture.
- [ ] **c. Apply D1 migrations to the remote database** (`0000_init`, `0001_audit_log`).
- [ ] **d. Stateless-connector spike (Phase 0, still unrun):** stand up the minimal stateless
      `/mcp` prototype, connect a fresh claude.ai custom connector, confirm a real multi-tool
      session works with no per-session server state. Pass ratifies invariant #6; fail falls
      back to `McpAgent` + per-session DO, decided then.
- [ ] **e. Mount `/mcp`** with the four v0.5 tools (currently unmounted; index.ts exposes only
      `/healthz`, a dev-only flag-gated route, and `/api`). The posture's inbound stack already
      wraps `/api`, so `/mcp` inherits it on mount.
- [ ] **f. Deploy** via wrangler (or the new CI job).
- [ ] **g. Live Phase 1 gates:** healthz 200; a real connector completes a cited research task;
      query the remote D1 `audit_log` for real rows; the eval model drives the tool surface;
      the binding deployed-Worker CPU measurement on Apple's largest 10-K under the 10ms cap.
- [ ] **h. Deep-paging gate** ratified and measured before `get_filing_section` is exposed on
      large filers (section 3).

---

## 5. Sign-off

Ratification covers the v0.5 security posture as implemented and tested in
`docs/security-posture.md` and summarized in section 1, with the residual risks named there
accepted, and the scope boundaries in section 3 understood. On sign-off, the Opus security
session is authorized to provision real infrastructure and lift the three deploy guards in a
later commit, per the sequence in section 4.

- Posture ratified by Sam: **Sam Latino** (decision "Ratify; proceed to deploy", recorded via the Opus 4.8 security session)  Date: **2026-07-09**
- Or: changes requested (note here): none.

Until this line is signed, deploy stays blocked and runtime evidence remains local
`wrangler dev` only.

> **RATIFIED 2026-07-09.** With sign-off recorded above, the Opus security session is
> authorized to provision real infrastructure and lift the three deploy guards in a later
> commit, per section 4. Deploy is unblocked as of this ratification.
