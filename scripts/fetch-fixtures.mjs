#!/usr/bin/env node
/**
 * Fixture + scenario discovery tool (run manually, NOT in CI).
 *
 * Fetches a handful of real EDGAR records with the DECLARED User-Agent (fair
 * access, well under 10 req/s) to produce:
 *   - test/fixtures/cache/aapl-10k-full.htm  (gitignored — full doc for the bench)
 *   - test/fixtures/aapl-10k-1mib.htm        (committed — bounded ~1MiB CI fixture)
 *   - test/fixtures/aapl-10k-index.json      (committed — accession folder index)
 * and prints real accession numbers + primary documents for the eval scenarios so
 * their citation URLs are real (not fabricated) before the tool exists.
 *
 * Nothing here runs inside the Worker. This is the ONE place a full document is
 * fetched; the Worker itself only ever fetches bounded Range windows.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const UA =
  process.env.EDGAR_UA_CONTACT ??
  "Conduit/0.1 (+https://conduit.samlatino.dev) latinosammy22@gmail.com";
const HEADERS = { "User-Agent": UA, "Accept-Encoding": "gzip, deflate" };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, init) {
  const res = await fetch(url, { ...init, headers: { ...HEADERS, ...(init?.headers ?? {}) } });
  await sleep(150); // hand-throttle well under 10 req/s for this one-off
  return res;
}

const COMPANIES = [
  { name: "Apple Inc.", cik: 320193 },
  { name: "Microsoft Corp.", cik: 789019 },
  { name: "Tesla Inc.", cik: 1318605 },
  { name: "NVIDIA Corp.", cik: 1045810 },
  { name: "Amazon.com Inc.", cik: 1018724 },
  { name: "Berkshire Hathaway", cik: 1067983 },
];

function pad10(cik) {
  return String(cik).padStart(10, "0");
}
function archivesUrl(cik, accession, doc) {
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, "")}/${doc}`;
}

async function latestForms(cik, forms) {
  const res = await get(`https://data.sec.gov/submissions/CIK${pad10(cik)}.json`);
  if (!res.ok) throw new Error(`submissions ${cik} -> ${res.status}`);
  const j = await res.json();
  const r = j.filings.recent;
  const out = {};
  for (let i = 0; i < r.accessionNumber.length; i++) {
    const form = r.form[i];
    if (!forms.includes(form)) continue;
    if (out[form]) continue; // first = most recent
    out[form] = {
      accession: r.accessionNumber[i],
      primaryDocument: r.primaryDocument[i],
      filingDate: r.filingDate[i],
      reportDate: r.reportDate[i],
      url: archivesUrl(cik, r.accessionNumber[i], r.primaryDocument[i]),
    };
    if (Object.keys(out).length === forms.length) break;
  }
  return out;
}

async function main() {
  const report = {};
  for (const c of COMPANIES) {
    try {
      report[c.name] = { cik: c.cik, ...(await latestForms(c.cik, ["10-K", "10-Q"])) };
    } catch (e) {
      report[c.name] = { cik: c.cik, error: String(e) };
    }
  }
  console.log("=== SCENARIO SOURCE (real accessions + citation URLs) ===");
  console.log(JSON.stringify(report, null, 2));

  // Build the Apple fixture from its latest 10-K.
  const aapl = report["Apple Inc."]["10-K"];
  if (!aapl) throw new Error("no Apple 10-K found");
  const accNoDash = aapl.accession.replace(/-/g, "");
  const fixDir = join(ROOT, "test", "fixtures");
  const cacheDir = join(fixDir, "cache");
  await mkdir(cacheDir, { recursive: true });

  // Accession folder index.json (committed — small directory listing).
  const idxRes = await get(
    `https://www.sec.gov/Archives/edgar/data/320193/${accNoDash}/index.json`,
  );
  const idxText = await idxRes.text();
  await writeFile(join(fixDir, "aapl-10k-index.json"), idxText);
  console.log(`\nindex.json: ${idxRes.status}, ${idxText.length} bytes`);

  // Full primary document (gitignored cache — used by the bench worst-case).
  const docRes = await get(aapl.url);
  const full = Buffer.from(await docRes.arrayBuffer());
  await writeFile(join(cacheDir, "aapl-10k-full.htm"), full);
  console.log(`full 10-K: ${docRes.status}, ${full.length} bytes -> cache (gitignored)`);
  console.log(`content-type: ${docRes.headers.get("content-type")}`);

  // Bounded ~1MiB committed CI fixture — take a dense mid-document slice (tables/notes
  // live past the cover pages), aligned so it starts near a tag boundary.
  const ONE_MIB = 1024 * 1024;
  const start = Math.min(Math.floor(full.length * 0.25), Math.max(0, full.length - ONE_MIB));
  const slice = full.subarray(start, start + ONE_MIB);
  await writeFile(join(fixDir, "aapl-10k-1mib.htm"), slice);
  console.log(`1MiB fixture: bytes ${start}..${start + slice.length} -> committed`);

  console.log(`\nAPPLE 10-K: accession=${aapl.accession} doc=${aapl.primaryDocument}`);
  console.log(`CITATION URL: ${aapl.url}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
