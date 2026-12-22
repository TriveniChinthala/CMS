import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withTransaction } from "../src/db/pg/index.ts";

describe("my-tasks stage age query", () => {
  it("supports ordering by a derived stage-entered timestamp from a CTE", async () => {
    await withTransaction(async (tx) => {
      await tx.exec(`
        CREATE TEMP TABLE stages (
          id INTEGER PRIMARY KEY,
          owner_role_id INTEGER
        );
        CREATE TEMP TABLE documents (
          id INTEGER PRIMARY KEY,
          current_stage_id INTEGER
        );
        CREATE TEMP TABLE document_transitions (
          document_id INTEGER,
          to_stage_id INTEGER,
          performed_at TEXT
        );
      `);

      await tx.run("INSERT INTO stages (id, owner_role_id) VALUES (?, ?)", [10, 42]);
      await tx.run("INSERT INTO documents (id, current_stage_id) VALUES (?, ?)", [1, 10]);
      await tx.run("INSERT INTO document_transitions (document_id, to_stage_id, performed_at) VALUES (?, ?, ?)", [1, 10, "2024-01-01T00:00:00.000Z"]);

      const rows = await tx.all<{ document_id: number }>(`
        WITH ranked AS (
          SELECT
            d.id AS document_id,
            (SELECT MAX(dt.performed_at)
             FROM document_transitions dt
             WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id) AS stage_entered_at
          FROM documents d
          JOIN stages s ON s.id = d.current_stage_id
          WHERE s.owner_role_id = $1
        )
        SELECT * FROM ranked
        ORDER BY stage_entered_at IS NULL, stage_entered_at DESC, document_id DESC
      `, [42]);

      assert.equal(rows.length, 1);
      assert.equal(rows[0].document_id, 1);
    });
  });
});
