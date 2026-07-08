import { z } from "zod";
import { QueryInvalid } from "../edgar/errors";
import { hmacHex, timingSafeEqualHex } from "./ids";

/**
 * HMAC-signed opaque continuation cursors, shared by every paginating tool.
 *
 * Format: `base64(jsonPayload).hexSig`. This is an INTEGRITY boundary, not just an opaque
 * encoding: the cursor carries server-minted pagination state (byte offsets, list offsets,
 * efts `from`, and the filter set the page belongs to), so signing it means a caller cannot
 * forge or tamper that state. A forged/mutated cursor fails verification and is rejected as
 * {@link QueryInvalid} BEFORE any upstream fetch — closing the amplification where a crafted
 * offset would drive wasted SEC work against the shared fair-access budget (invariant #1).
 * The signing key is the per-deployment HASH_SALT (ToolContext.cursorSecret).
 */
export async function encodeSignedCursor(secret: string, payload: unknown): Promise<string> {
  const body = btoa(JSON.stringify(payload));
  const sig = await hmacHex(secret, body);
  return `${body}.${sig}`;
}

/**
 * Verify a signed cursor's signature (constant-time) then parse its payload through
 * `schema`. Every failure mode — malformed shape, bad signature, undecodable base64,
 * or a payload that fails the schema — is a {@link QueryInvalid} thrown before any work.
 */
export async function decodeSignedCursor<T>(
  secret: string,
  raw: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const dot = raw.lastIndexOf(".");
  if (dot <= 0 || dot === raw.length - 1) throw new QueryInvalid("cursor is malformed");
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = await hmacHex(secret, body);
  // Reject forged/tampered cursors before any work — verify the signature first.
  if (!timingSafeEqualHex(sig, expected)) throw new QueryInvalid("cursor signature invalid");
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(body));
  } catch {
    throw new QueryInvalid("cursor is not decodable");
  }
  const r = schema.safeParse(parsed);
  if (!r.success) throw new QueryInvalid("cursor payload is invalid");
  return r.data;
}
