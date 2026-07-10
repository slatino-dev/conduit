/**
 * ULID (invariant #8: all IDs ULID) + params hashing (invariant #3).
 *
 * ULID = 48-bit millisecond timestamp + 80 bits of randomness, Crockford base32 —
 * lexicographically sortable by creation time, which suits the audit_log. Uses
 * `crypto.getRandomValues` (present in workerd and Node ≥ 19).
 */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now: number = Date.now()): string {
  let ts = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32]! + ts;
    t = Math.floor(t / 32);
  }
  const rand = new Uint8Array(10);
  crypto.getRandomValues(rand);
  let r = "";
  // 80 random bits → 16 base32 chars.
  let acc = 0;
  let bits = 0;
  for (const b of rand) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      r += CROCKFORD[(acc >> bits) & 31];
    }
  }
  return ts + r.slice(0, 16);
}

/**
 * Stable SHA-256 hex of canonical params — the audit stores THIS, never the params
 * (invariant #3: no params bodies, no query text, no PII). Keys are sorted so the hash
 * is deterministic regardless of input key order.
 */
export async function paramsHash(params: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify(params, Object.keys(params).sort());
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Keyed HMAC-SHA256 of `msg` as lowercase hex. The general-purpose signing primitive
 * (continuation-cursor integrity in the tool layer; the client-id hasher has its own
 * copy so the two never share a call path). Never store the message, only this digest.
 */
export async function hmacHex(secret: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time equality for two equal-length hex strings. Short-circuits ONLY on a
 * length mismatch (safe: our signatures are fixed 64-hex); otherwise compares every
 * character so a forged signature cannot be probed byte-by-byte via timing.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
