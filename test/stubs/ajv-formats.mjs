/**
 * Test-only stub for `ajv-formats` (see ./ajv.mjs for why). No-op: it would register
 * string formats on the Ajv instance, but Conduit never runs ajv validation, so returning
 * the instance untouched is sufficient for the SDK's constructor path to load under tests.
 */
export default function addFormats(ajv) {
  return ajv;
}
