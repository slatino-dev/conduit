import { DOC_NAME_RE } from "../edgar/config";

/**
 * Build a human-navigable www.sec.gov citation URL for a filing, from a VALIDATED CIK +
 * accession only (invariant #2 — never a raw upstream URL). When the primary document is a
 * simple filename (passes DOC_NAME_RE) we link it directly; otherwise — e.g. an XBRL viewer
 * path like `xslF345X06/form4.xml`, which carries a `/` — we link the accession folder,
 * which always resolves to SEC's directory listing. Shared by list_filings + search_filings.
 */
export function filingCitationUrl(
  cikInt: number,
  accession: string,
  primaryDocument: string | null,
): string {
  const folder = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accession.replace(/-/g, "")}`;
  return primaryDocument && DOC_NAME_RE.test(primaryDocument)
    ? `${folder}/${primaryDocument}`
    : `${folder}/`;
}
