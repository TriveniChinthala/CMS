import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";
import { repurposeContent } from "../src/services/aiRepurposing.js";

// ---------------------------------------------------------------------------
// Phase 7 — AI content repurposing agent. Same graceful-degradation contract
// as Phases 2 and 6: no ANTHROPIC_API_KEY -> AiUnavailableError, never a crash.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;

describe("repurposeContent — graceful degradation", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('ai-rep-t1','ai-rep-t1') RETURNING id");
    tenantId = t.rows[0].id;
  });

  after(async () => {
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("throws AiUnavailableError instead of crashing when no API key is configured", async () => {
    assert.equal(isAiAvailable(), false);
    const tdb = getTenantDb(db, tenantId);
    await assert.rejects(
      () => repurposeContent(tdb, { documentId: 1, targetFormat: "short social post" }),
      AiUnavailableError,
    );
  });
});
