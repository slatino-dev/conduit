import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import app from "../src/index";

/**
 * DEV-ROUTE FLAG DEATH (breakdown finding #3 / first-slice TEST).
 *
 * A dev-only, UNAUTHENTICATED tool route is exactly how an unreviewed endpoint ships by
 * accident. These assertions are the control that closes that path:
 *   1. The route is DEAD (404, indistinguishable from unmounted) when DEV_TOOL_ROUTES is
 *      unset — which is its state in every committed config.
 *   2. The flag is NEVER set in the committed wrangler.toml (it may live ONLY in
 *      .dev.vars, which is gitignored) — so it cannot be flipped on via production config.
 *   3. When the flag IS set (local .dev.vars only), the route is live and validates input.
 * Their green output is a required evidence item; removing the guard must fail this test.
 */
const PATH = "/api/dev/tools/get_filing_section";

describe("dev tool route is gated by DEV_TOOL_ROUTES", () => {
  // Flag-off env, deterministic regardless of any local .dev.vars (CI has none). The
  // committed-config guarantee — that the flag is absent from wrangler.toml — is asserted
  // separately below; here we prove the handler's behavior when the env flag is unset.
  const envOff = { ...env, DEV_TOOL_ROUTES: undefined };

  it("returns 404 when the env flag is unset (its committed-config state)", async () => {
    const res = await app.request(PATH, { method: "POST", body: "{}" }, envOff);
    expect(res.status).toBe(404);
  });

  it("stays 404 even if a caller sets the flag in the REQUEST (not env)", async () => {
    // Guards against confusing a header/query with the server-side env flag.
    const res = await app.request(
      `${PATH}?DEV_TOOL_ROUTES=1`,
      { method: "POST", body: "{}", headers: { "x-dev-tool-routes": "1" } },
      envOff,
    );
    expect(res.status).toBe(404);
  });

  it("the committed wrangler.toml never sets DEV_TOOL_ROUTES in [vars]", () => {
    const toml = env.WRANGLER_TOML_TEXT;
    expect(toml).not.toMatch(/DEV_TOOL_ROUTES/);
    // Belt-and-braces: there is no [vars] table shipping the flag at all.
    expect(toml).not.toMatch(/\[vars\][\s\S]*DEV_TOOL_ROUTES/);
  });

  it("is LIVE and validates input when the flag is set (local .dev.vars only)", async () => {
    const res = await app.request(
      PATH,
      { method: "POST", body: JSON.stringify({ accession_no: "bogus" }), headers: { "content-type": "application/json" } },
      { ...env, DEV_TOOL_ROUTES: "1" },
    );
    expect(res.status).toBe(422); // reached the handler → QueryInvalid, not 404
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("QueryInvalid");
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });
});
