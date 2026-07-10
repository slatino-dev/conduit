import { CIK_RE } from "./config";
import { QueryInvalid } from "./errors";

/**
 * Zero-pad a CIK to the 10-digit form every SEC path + tool uses. Enforces the CIK charset
 * gate (invariant #2) FIRST: a value must be digits-only before it can pad to a path
 * segment, so no client- or upstream-supplied string reaches a sec.gov URL unchecked.
 */
export function padCik10(cik: string | number): string {
  const digits = String(cik);
  if (!CIK_RE.test(digits)) throw new QueryInvalid("CIK segment failed charset gate");
  return digits.padStart(10, "0");
}
