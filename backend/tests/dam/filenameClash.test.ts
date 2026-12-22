import "../helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import { ensurePgMigrations } from "../helpers/pgTestDb.js";
import { getTenantDb } from "../../src/db/pg/tenantDb.js";
import { findFilenameClashes, type ClashDocument } from "../../src/services/filenameClash.js";

// CMS-250: "warn if a file with the same name already exists for this brand".

const pool = makeTestPool();
before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const SEES_ALL = async (id: number): Promise<ClashDocument> => ({ id, document_number: `DOC-${id}`, title: "Doc" });

describe("duplicate file name per brand", () => {
  it("finds an existing file of the same name on a document of the same brand, ignoring case", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client); // fx.documentId belongs to brand A
      await seedAsset(client, fx, { documentId: fx.documentId, fileName: "HCP Brochure.pdf" });
      const tdb = getTenantDb(db, fx.tenantId);

      const clashes = await findFilenameClashes(tdb, fx.brandAId, ["hcp brochure.PDF", "new-file.pdf"], SEES_ALL);
      assert.equal(clashes.length, 1);
      assert.equal(clashes[0].file_name, "hcp brochure.PDF");
      assert.deepEqual(clashes[0].documents.map((d) => d.id), [fx.documentId]);
    });
  });

  it("does not warn across brands", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { documentId: fx.documentId, fileName: "HCP Brochure.pdf" });
      const clashes = await findFilenameClashes(getTenantDb(db, fx.tenantId), fx.brandBId, ["HCP Brochure.pdf"], SEES_ALL);
      assert.deepEqual(clashes, []);
    });
  });

  it("never reveals a document the caller cannot open", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { documentId: fx.documentId, fileName: "secret.pdf" });
      const clashes = await findFilenameClashes(getTenantDb(db, fx.tenantId), fx.brandAId, ["secret.pdf"], async () => null);
      assert.deepEqual(clashes, []);
    });
  });

  it("does not see another tenant's files", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { documentId: fx.documentId, fileName: "shared-name.pdf" });
      const clashes = await findFilenameClashes(getTenantDb(db, fx.otherTenantId), fx.brandAId, ["shared-name.pdf"], SEES_ALL);
      assert.deepEqual(clashes, []);
    });
  });

  it("answers an empty list without querying", async () => {
    await withRollback(pool, async (_client, db) => {
      assert.deepEqual(await findFilenameClashes(getTenantDb(db, 1), 1, ["", "  "], SEES_ALL), []);
    });
  });
});
