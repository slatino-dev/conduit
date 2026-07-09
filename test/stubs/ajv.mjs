/**
 * Test-only stub for `ajv`.
 *
 * The MCP SDK's `Server` statically imports `AjvJsonSchemaValidator`, which pulls `ajv`
 * into the bundle. vitest-pool-workers' module transform cannot parse ajv's CommonJS
 * (`SyntaxError` in ajv/dist/core.js under the vitest CJS shim). Conduit never exercises
 * ajv: every tool's input is zod-validated in `server/mcp.js`, and the only ajv code path
 * (elicitation / structured-output result validation) is unused. This stub satisfies the
 * `new AjvJsonSchemaValidator()` constructor (which builds an Ajv and runs addFormats) so
 * the SDK loads under workerd tests. Aliased only in vitest.config.ts — the deployed
 * Worker bundles the real, dormant ajv via wrangler/esbuild.
 */
export default class Ajv {
  constructor() {}
  addFormat() {
    return this;
  }
  addKeyword() {
    return this;
  }
  addSchema() {
    return this;
  }
  addMetaSchema() {
    return this;
  }
  removeKeyword() {
    return this;
  }
  compile() {
    return () => true;
  }
  getSchema() {
    return undefined;
  }
}
export { Ajv };
