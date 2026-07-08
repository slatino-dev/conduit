/**
 * [SECURITY/Opus] — caller identification (ARCHITECTURE "Client identification").
 *
 * Two derived values, both non-PII:
 *   - callerBucket(ip): the AUTHORITATIVE counting key for inbound abuse control. Per-IP,
 *     bucketed to /64 for IPv6 (a single host owns a whole /64, so /64 resists trivial
 *     address rotation). This key lives ONLY in transient DO memory, never in D1.
 *   - clientHash(salt, signal): a keyed, non-reversible HMAC over the best-effort client
 *     signal for audit/activation analytics. Zero raw identifiers are ever stored — only
 *     the hash reaches D1's audit_log. NOT an integrity boundary (a keyless caller can
 *     rotate the signal); abuse control leans on the per-IP bucket above.
 */

/**
 * Bucket a client address into the authoritative counting key. IPv6 is reduced to its
 * /64 network prefix; IPv4 is used whole. A missing address (local dev / tests without a
 * CF-Connecting-IP header) collapses to a single shared bucket.
 */
export function callerBucket(ip: string | null | undefined): string {
  if (!ip) return "ip:unknown";
  const addr = ip.trim();
  if (addr.includes(":")) {
    const groups = expandIpv6(addr);
    if (groups) return `ip6:${groups.slice(0, 4).join(":")}::/64`;
    return `ip6:${addr}`; // unparseable — treat the raw value as its own bucket
  }
  return `ip4:${addr}`;
}

/** Expand a (possibly `::`-compressed) IPv6 address to its 8 hextets; null if malformed. */
function expandIpv6(addr: string): string[] | null {
  // Strip a zone id (fe80::1%eth0) and any leading/trailing brackets.
  const bare = addr.replace(/^\[|\]$/g, "").split("%")[0]!;
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0]!.split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1]!.split(":") : [];
  if (halves.length === 1) {
    return head.length === 8 ? head.map(norm) : null;
  }
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...Array<string>(missing).fill("0"), ...tail].map(norm);
}
function norm(h: string): string {
  return (h || "0").toLowerCase().replace(/^0+(?=.)/, "");
}

/**
 * Keyed, non-reversible client hash: HMAC-SHA256(salt, signal) → lowercase hex. `signal`
 * is the best-effort client attribution string (a connector/client id when present, else
 * the per-IP bucket). Never store `signal` itself — only this return value.
 */
export async function clientHash(salt: string, signal: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(signal));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
