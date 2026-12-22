/**
 * Test-only env bootstrap. Must run before any import of src/config/env
 * (via `node --import` and/or as the first import in each PG test file).
 *
 * Maps WOCKHARDT_TEST_URL → DATABASE_URL and supplies the other required
 * vars so the production config module can validate at load time.
 */
const TEST_URL =
  process.env.WOCKHARDT_TEST_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:root@localhost:5432/wockhardt_test";

if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = TEST_URL;
}
if (!process.env.PORT) {
  process.env.PORT = "3999";
}
if (!process.env.SESSION_SECRET) {
  // Match the historical insecure default so SSO/S3 encryption tests that
  // derived keys from that value keep working without re-keying fixtures.
  process.env.SESSION_SECRET = "dev-secret-do-not-use-in-production";
}
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "test";
}
if (!process.env.CRM_ALLOW_PRIVATE_PUBLISH_URL) {
  // The test server is http://127.0.0.1: publishing a CRM email template must still go through here (the refusal
  // without this allowance has its own test).
  process.env.CRM_ALLOW_PRIVATE_PUBLISH_URL = "1";
}

// Force a no-key test environment for all AI integrations. This keeps the
// graceful-degradation tests deterministic even when a developer has a real
// ANTHROPIC_API_KEY in their shell environment.
process.env.ANTHROPIC_API_KEY = "";

export { TEST_URL };
