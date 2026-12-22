import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BACKEND_ROOT, PG_MIGRATIONS_DIR, VERSION_FILE } from "../src/lib/appPaths.js";

// Tracker L3 — the boot-time seed backfills (terminology rules, brief type
// guidance, publishing channels, regulatory rules) re-run migration files from
// PG_MIGRATIONS_DIR. From the bundle it is backend/pg-migrations (checked by
// starting dist/index.mjs; see the L3 commit); under tsx it is the source tree.
describe("appPaths — migration and VERSION folders (L3)", () => {
  it("under tsx PG_MIGRATIONS_DIR is the source migrations folder and holds every backfill file", () => {
    assert.equal(PG_MIGRATIONS_DIR, path.join(BACKEND_ROOT, "src", "db", "pg-migrations"));
    for (const f of ["056_regulatory_rules_engine.sql", "060_terminology_rules.sql", "075_brief_type_guidance.sql", "091_publishing_channels.sql"]) {
      assert.ok(fs.existsSync(path.join(PG_MIGRATIONS_DIR, f)), f);
    }
  });

  it("VERSION_FILE is the repo-root VERSION, whatever the working directory", () => {
    assert.ok(fs.existsSync(VERSION_FILE));
    assert.equal(path.dirname(VERSION_FILE), path.dirname(BACKEND_ROOT));
  });
});
