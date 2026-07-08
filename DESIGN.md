# DESIGN.md — Conduit (Signal Path lab base)

> Per-project design memory, written BEFORE component code (Design Loop step 3).
> Global rules: "FRONTEND DESIGN SYSTEM" section in `~/.claude/CLAUDE.md`.
> Brief (step 1): `DESIGN-BRIEF.md`. This file is steps 2–3 (research + system).
>
> **Ownership:** Conduit (build #2) CREATES the lab-wide Signal Path token base.
> `src/styles/theme.css` is split into `[LAB BASE]` (shared by every sibling) and
> `[CONDUIT OVERRIDE]` (accent + display flourish only). Marginalia RATIFIES/HARDENS
> the base later — extraction to a shared package is that pass, not this one.

## Aesthetic Direction
- **Name**: Signal Path — professional audio/routing hardware made digital.
- **Three adjectives**: precise, calm-dense, instrumented.
- **Rationale**: Conduit is data infrastructure with a visible federal rate budget.
  The routing-rack metaphor (patch cables, telemetry readouts, HIT/MISS badges,
  latency stamps) turns an abstract protocol into something legible in a 90-second
  screenshot. Cool signal-cyan reads as an oscilloscope trace / live data line.
- **Alternates considered**:
  - *Blueprint* (drafting linework, annotation labels) — rejected: reads as static
    documentation, undersells the live trace that is Conduit's differentiator.
  - *Terminal Luxe* (phosphor heritage, extreme restraint) — rejected: too close to
    a generic dev-tool aesthetic; loses the hardware-telemetry character.

## Token Source
- `@theme` file: `src/styles/theme.css` (Tailwind v4 CSS-first, single source of truth).
- Compiled proof: `public/tokens.css` (generated via `npm run build:css`; do not hand-edit).
- DTCG JSON: n/a — single consumer today. Add Style Dictionary only when a second
  consumer exists (a real sibling app pulling the extracted base, per Marginalia's pass).
- Rule: components consume **semantic tokens only** (`var(--color-text-1)`, etc.).
  No raw hex, no magic px, no inline durations. Light mode is a token remap on the
  semantic tier (`:root[data-theme="light"]`), never per-component overrides.
- Tailwind note: themeable semantic tokens use the `@theme inline { --x: var(--x) }`
  pattern so utilities reference the live `:root` var and re-theme with it. Base scale
  blocks use `@theme static` so every step emits (a shared base must not tree-shake).

## Typography & Icons
- **Display**: Bricolage Grotesque — SIL OFL 1.1 (Mathieu Triay). Variable (`wght`
  200–800, `opsz`). Chosen for genuine engineered character without cliché; used for
  headings and the one display flourish. Weights used: 500/600/700.
- **Body/UI**: Geist — SIL OFL 1.1 (Vercel). Variable. Neutral, infrastructure-grade
  legibility, tabular figures. Weights: 400/500/600.
- **Mono/data**: Geist Mono — SIL OFL 1.1 (Vercel). Variable. First-class typographic
  object per the brief: accession numbers, CIKs, latency readouts, HIT/MISS badges,
  uppercase rack legends (`--tracking-label`). `font-variant-numeric: tabular-nums`
  on all data. Cohesive sibling of the body face.
- **Bans honored**: no Inter/Roboto/Arial/Space Grotesk as display; Archivo/IBM Plex
  retired and unused. (Geist as *body* is permitted — the ban targets display use of
  neutral system sans, and Geist pairs under a characterful display, not as one.)
- **Loading strategy** (Phase 2 playground build): self-host all three variable woff2
  under `public/fonts/`, `preload` the display + mono, `font-display: swap`, with
  `size-adjust`/`ascent-override` metric fallbacks (`"… Fallback"` families already
  named in the font tokens) to hold CLS at zero. The token sheet this session falls
  back to system faces for the body face where the woff2 is not yet vendored; the
  token *decision + licenses* are locked here.
- **Icons**: ONE system — Phosphor (Regular for UI, Fill for active/selected,
  Duotone for illustration). No emoji as UI icons. Tree-shaken imports; `aria-hidden`
  on decorative, `aria-label` on interactive. (Wired in Phase 2.)

## Color
- **Neutral**: cool slate, hue 240, 11-step OKLCH. Dark-first: `bg`=950, `surface-1`=900,
  `surface-2`=800, `border`=800, `border-strong`=700.
- **Accent (Conduit)**: signal cyan, hue 205, 11-step OKLCH anchored on the brief's
  working value `oklch(0.80 0.12 205)` at step 400 (the on-dark signal glow). Clears
  every sibling accent by ≥40° (Demiurge amber 80, Basilisk chartreuse 128 / teal 165).
- **Secondary readout tint**: amber, hue 75 (`--color-readout-*`). VU-meter/ticker
  warmth ONLY — never a CTA or the patch-cable accent (coherence pass, 2026-07-08).
- **Status**: success/HIT green 155, danger red 27, warning amber 75, info azure 235.
  Each has a bright `-400` (used on dark) and a darker `-600`/tuned step (used on light)
  so text meets AA in both modes.
- **Contrast**: `scripts/check-contrast.mjs` (`npm run check:contrast`) parses the token
  file, resolves var() chains per theme scope, converts OKLCH→sRGB→WCAG luminance, and
  asserts AA for all semantic text/bg pairs in BOTH themes. All 13 required pairs pass
  in dark and light (border dividers are intentionally sub-3:1 — subtle 1px rules by
  design — and reported as advisory, not failed).

## Motion Language
- Tools: CSS first (~80%); Motion for React for playground state; no GSAP/Lenis in v0.5.
- **The ONE orchestrated moment**: the playground query trace — a submitted query lights
  the signal path stage by stage (resolve → fetch cable segments with HIT/MISS + latency
  → streamed cited answer with citation chips). Landing reuses it in replay mode.
- Duration/easing tokens: segment reveal `--duration-slow` + `--ease-out`; full trace
  choreography `--duration-slower` + `--ease-spring`; per-segment stagger `--stagger-step`
  (45ms). Transform/opacity only.
- **Reduced-motion**: global collapse (`@media prefers-reduced-motion`) swaps the trace
  animation for a static highlighted path; every shimmer/caret/pulse pauses.

## Component Conventions
- Semantic-token-only consumption; role-assigned radii (chips `xs`, inputs `sm`,
  buttons/chips `md`, panels `lg`, rack module `xl`) — never uniform radius.
- **Five designed states per view** (brief constraint): loading = layout-matched trace
  skeleton (zero CLS); empty = onboarding (3 guided example queries as pressable patch
  points, real companies + real accession numbers); error = typed error surfaced honestly
  (incl. `UpstreamRateDeferred` "budget breather, retry in Ns"); degraded = cache-only
  banner; populated = the trace. Plus the "playground budget spent for today" state that
  swaps the query box for the quickstart/connect-directly CTA.

## Anti-List (project-specific, on top of global bans)
- No purple/indigo anywhere (accent is cyan; siblings own the warm hues).
- No gradient fills on data surfaces — telemetry reads as flat instrument panels.
- No three-identical-cards row; the rack is a horizontal signal chain, not a card grid.
- Warm/amber is a *readout tint* only — it must never become a button or link color.
- Charts: Recharts default `#8884d8` is banned; use `--chart-*` tokens only.

## References
- **Teenage Engineering** product UI — instrument-panel density, labeled readouts,
  restraint; take the calm-dense telemetry legibility.
- **Vercel/observability dashboards** — mono numerics, HIT/MISS + latency stamps as
  first-class objects; take the data-as-typography discipline.
- **Ableton/DAW routing** — patch-cable signal chain as a horizontal layout axis
  (distinct from Marginalia's vertical manuscript column).

## Voice
- Verbs on buttons ("Run query", "Copy URL", "Connect"). Sentence case. No blame in
  errors — state cause + recovery ("EDGAR budget breather — retry in 4s").
- Consistent terms: "filing", "accession", "citation", "signal path", "budget".
- Seed data is real (real companies, real accession numbers), never Lorem/John Doe.
- No dashes in prose copy; write plainly.

## Chart Palettes (telemetry panel)
- Categorical (max 6, CVD-aware, hue-separated ≥45° + lightness stagger):
  `--chart-cat-1..6` (cyan / amber / green / magenta / violet / lime; series 1 = accent).
- Sequential: `--chart-seq-1..5` (single-hue cyan intensity). Diverging:
  `--chart-div-neg` (cyan headroom) ↔ `--chart-div-mid` (neutral) ↔ `--chart-div-pos`
  (over-budget warm). Gridlines `--chart-grid` (low-contrast).
- Rules: zero-baseline bars, direct labels over legends, title the insight, tabular-nums.
