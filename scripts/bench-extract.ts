/**
 * CPU feasibility bench for get_filing_section (charter review finding #1; ARCHITECTURE
 * invariant #11). Runs the EXACT extraction code path the Worker runs, over the real
 * Apple 10-K fixture, at 128/256/512 KiB windows including the densest (table-heavy)
 * region — the worst case. Reports p50/p95/p99 via process.hrtime.bigint().
 *
 * PASS BAR (flagged default): p95 ≤ 5ms decode+extract at 512 KiB (50% headroom under
 * the 10ms cap). 5–8ms → shrink WINDOW_BYTES to 256 KiB and re-bench. >8ms → STOP and
 * escalate to Sam: invariant #11's approach needs rework before more tools are built.
 *
 * HONESTY NOTE (stated in the report): Node and workerd share the V8 family, so these
 * numbers are representative, but they are NOT the binding CPU gate. workerd freezes
 * timers during synchronous CPU and local dev does not enforce the 10ms kill; the
 * binding measurement is deployed-Worker CPU time (Workers Logs) on the largest real
 * filer — BUILD-PLAN Phase 1's gate, which this margin discipline is built to pass.
 *
 * Run: npx tsx scripts/bench-extract.ts
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { extractSection, htmlWindowToMarkdown } from "../src/extraction/section.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test", "fixtures", "cache", "aapl-10k-full.htm");

const KIB = 1024;
const WINDOWS = [128 * KIB, 256 * KIB, 512 * KIB];
const WARMUP = 30;
const ITERS = 300;

function pct(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

/** Find the offset whose window has the most table/row tags — the worst-case region. */
function densestOffset(buf: Buffer, windowBytes: number): number {
  const step = 64 * KIB;
  let bestOff = 0;
  let bestScore = -1;
  const needle = Buffer.from("</tr>");
  for (let off = 0; off + windowBytes <= buf.length; off += step) {
    const slice = buf.subarray(off, off + windowBytes);
    let score = 0;
    let i = slice.indexOf(needle);
    while (i !== -1) {
      score++;
      i = slice.indexOf(needle, i + 5);
    }
    if (score > bestScore) {
      bestScore = score;
      bestOff = off;
    }
  }
  return bestOff;
}

function bench(label: string, fn: () => void): { p50: number; p95: number; p99: number } {
  for (let i = 0; i < WARMUP; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < ITERS; i++) {
    const t0 = process.hrtime.bigint();
    fn();
    const t1 = process.hrtime.bigint();
    samples.push(Number(t1 - t0) / 1e6); // ms
  }
  samples.sort((a, b) => a - b);
  const r = { p50: pct(samples, 50), p95: pct(samples, 95), p99: pct(samples, 99) };
  console.log(
    `  ${label.padEnd(42)} p50=${r.p50.toFixed(3)}ms  p95=${r.p95.toFixed(3)}ms  p99=${r.p99.toFixed(3)}ms`,
  );
  return r;
}

function main() {
  const buf = readFileSync(FIXTURE);
  console.log(`fixture: ${FIXTURE}`);
  console.log(`document bytes: ${buf.length} (${(buf.length / KIB / KIB).toFixed(2)} MiB)\n`);

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let bar512p95 = 0;

  for (const w of WINDOWS) {
    const off = densestOffset(buf, w);
    const windowBytes = buf.subarray(off, off + w);
    const rowCount = (decoder.decode(windowBytes).match(/<\/tr>/g) ?? []).length;
    console.log(`window ${(w / KIB).toString().padStart(3)} KiB  (densest offset ${off}, ~${rowCount} table rows):`);

    // (a) The authoritative per-request path: decode bytes + section search (full scan).
    const r = bench("decode + extract (section search, WORST)", () => {
      const text = decoder.decode(windowBytes);
      extractSection(text, { maxChars: 32 * KIB, section: "Item 7A" });
    });
    // (b) No-section early-stop path (typical windowed read).
    bench("decode + extract (no section, early-stop)", () => {
      const text = decoder.decode(windowBytes);
      extractSection(text, { maxChars: 32 * KIB });
    });
    // (c) Strip only, isolating markdown conversion cost.
    bench("htmlWindowToMarkdown only (full window)", () => {
      const text = decoder.decode(windowBytes);
      htmlWindowToMarkdown(text);
    });
    if (w === 512 * KIB) bar512p95 = r.p95;
    console.log("");
  }

  const bar = 5.0;
  const verdict =
    bar512p95 <= bar ? "PASS" : bar512p95 <= 8 ? "SHRINK-TO-256KiB" : "ESCALATE-TO-SAM";
  console.log(`PASS BAR: p95 ≤ ${bar}ms decode+extract at 512 KiB (worst case)`);
  console.log(`RESULT:   512 KiB worst-case p95 = ${bar512p95.toFixed(3)}ms  → ${verdict}`);

  egressReport(buf.length);
}

/**
 * DEEP-WINDOW EGRESS AMPLIFICATION (charter review finding #1; ARCHITECTURE invariant #11).
 *
 * CPU/memory are window-bounded (above). Bytes-fetched are NOT, because SEC ignores Range:
 * reaching the window at byte offset N streams N + window from SEC and discards the prefix.
 * This is arithmetic over the real fixture size (and the 15 MB worst-case 10-K), NOT a timed
 * measurement — the binding deep-window number is deployed-Worker streaming time against the
 * 8 s per-fetch timeout, which local dev cannot measure. It quantifies WHY the deep-paging
 * cache-fill gate exists before get_filing_section is exposed on a large filer.
 */
function egressReport(fixtureBytes: number): void {
  const win = 512 * KIB;
  console.log("\ndeep-window egress amplification (SEC ignores Range → 200 fallback):");
  for (const [label, docBytes] of [
    [`fixture (${(fixtureBytes / KIB / KIB).toFixed(2)} MiB)`, fixtureBytes],
    ["worst-case 10-K (15 MiB)", 15 * KIB * KIB],
  ] as const) {
    const pages = Math.ceil(docBytes / win);
    // Naive re-stream: page k (0-indexed) streams (k+1)*win bytes ⇒ sum = win*P*(P+1)/2.
    const naive = (win * pages * (pages + 1)) / 2;
    // Deep-paging cache-fill: one O(docBytes) pass fills every window; later pages are hits.
    const cacheFill = docBytes;
    console.log(
      `  ${label.padEnd(28)} ${pages} pages  naive-repaging=${(naive / KIB / KIB).toFixed(0)} MiB  ` +
        `cache-fill=${(cacheFill / KIB / KIB).toFixed(2)} MiB  (amplification ×${(naive / cacheFill).toFixed(1)})`,
    );
  }
  console.log("  → GATE: expose on large filers only after the one-time cache-fill lands + its");
  console.log("    deep-fill streaming time is measured under the 8 s per-fetch timeout.");
}

main();
