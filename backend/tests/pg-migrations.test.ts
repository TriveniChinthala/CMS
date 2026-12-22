import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeMigrationSqlForPostgres } from "../src/db/pg/index.ts";

describe("PG migration runner", () => {
  it("rewrites CREATE TABLE, CREATE INDEX, and CREATE TRIGGER statements to be idempotent", () => {
    const input = [
      "CREATE TABLE tenants (id integer PRIMARY KEY);",
      "CREATE INDEX idx_ac_document ON approval_codes (document_id);",
      "CREATE TRIGGER trg_system_audit_log_no_update BEFORE UPDATE ON system_audit_log FOR EACH ROW EXECUTE FUNCTION noop();",
    ].join("\n");
    const normalized = normalizeMigrationSqlForPostgres(input);

    assert.match(normalized, /CREATE TABLE IF NOT EXISTS tenants/i);
    assert.match(normalized, /CREATE INDEX IF NOT EXISTS idx_ac_document/i);
    assert.match(normalized, /DROP TRIGGER IF EXISTS trg_system_audit_log_no_update ON system_audit_log/i);
    assert.match(normalized, /CREATE TRIGGER trg_system_audit_log_no_update/i);
  });
});
