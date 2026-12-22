/**
 * Storage analytics by brand and department — Roadmap #123.
 *
 * The file-type breakdown and the growth-rate trend already shipped; these are
 * the two breakdowns that were missing, plus the `bytes` column the existing
 * type/status breakdowns gained (they counted assets, and "storage
 * consumption" is a question about bytes).
 *
 * The property worth defending is that THE BUCKETS SUM TO THE TOTAL. Every
 * design decision in getStorageByBrand / getStorageByDepartment follows from
 * it — the explicit "Unassigned" bucket exists so nothing is silently dropped,
 * and the division_brands join was rejected because it is many-to-many and
 * would have counted the same bytes twice. A storage report whose parts do not
 * add up to the whole is worse than no report, so each test asserts the sum as
 * well as the parts.
 *
 * "Department" is `divisions`: this schema has no department column and no
 * departments table, and divisions is the org unit documents are actually filed
 * under. Assets carry no division of their own, so an asset's department is the
 * division of its document — and a DAM library asset, which belongs to no
 * document, genuinely has none.
 */

import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { makeTestPool, withRollback, seedDamFixture, seedAsset, type DamFixture } from "./fixture.js";
import {
  getByStatus,
  getByType,
  getStorageByBrand,
  getStorageByDepartment,
  type StorageBucket,
} from "../../src/services/dam/analytics.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

function bucket(rows: StorageBucket[], label: string): StorageBucket {
  const hit = rows.find((r) => r.label === label);
  assert.ok(hit, `expected a "${label}" bucket, got: ${rows.map((r) => r.label).join(", ")}`);
  return hit!;
}

function totalBytes(rows: StorageBucket[]): number {
  return rows.reduce((n, r) => n + r.bytes, 0);
}

/** A division in the fixture's tenant, plus a document filed under it. */
async function seedDivisionDocument(
  client: pg.PoolClient,
  fx: DamFixture,
  divisionName: string,
  documentNumber: string,
  brandId?: number,
): Promise<{ divisionId: number; documentId: number }> {
  const divisionId = (await client.query<{ id: number }>(
    "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1, $2, $3) RETURNING id",
    [fx.tenantId, divisionName, divisionName.toLowerCase().replace(/\s+/g, "-")],
  )).rows[0]!.id;
  const documentId = (await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, content_type, brand_id, division_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'promotional', $8, $9) RETURNING id`,
    [
      fx.tenantId, fx.objectTypeId, fx.lifecycleId, documentNumber,
      `${divisionName} piece`, fx.stageId, fx.userId, brandId ?? fx.brandAId, divisionId,
    ],
  )).rows[0]!.id;
  return { divisionId, documentId };
}

// ---------------------------------------------------------------------------

describe("DAM storage analytics — bytes on the existing breakdowns", () => {
  it("reports bytes as well as counts, by type and by status", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      // One big video outweighs three small photographs — which is exactly the
      // case a count-only breakdown gets backwards.
      await seedAsset(client, fx, { assetType: "video", fileSize: 900_000, status: "approved" });
      await seedAsset(client, fx, { assetType: "photograph", fileSize: 1_000, status: "approved" });
      await seedAsset(client, fx, { assetType: "photograph", fileSize: 2_000, status: "draft" });
      await seedAsset(client, fx, { assetType: "photograph", fileSize: 3_000, status: "draft" });

      const byType = await getByType(db, fx.tenantId);
      const photo = byType.find((b) => b.value === "photograph")!;
      const video = byType.find((b) => b.value === "video")!;
      assert.equal(photo.count, 3);
      assert.equal(photo.bytes, 6_000);
      assert.equal(video.count, 1);
      assert.equal(video.bytes, 900_000);
      // Ordered by bytes: the single video is the storage story.
      assert.equal(byType[0]!.value, "video");

      const byStatus = await getByStatus(db, fx.tenantId);
      assert.equal(byStatus.find((b) => b.value === "approved")!.bytes, 901_000);
      assert.equal(byStatus.find((b) => b.value === "draft")!.bytes, 5_000);
    });
  });

  it("excludes soft-deleted assets from the byte totals", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { assetType: "photograph", fileSize: 5_000 });
      const gone = await seedAsset(client, fx, { assetType: "photograph", fileSize: 999_000 });
      await client.query("UPDATE assets SET deleted_at = NOW() WHERE id = $1", [gone]);

      const byType = await getByType(db, fx.tenantId);
      assert.equal(byType.find((b) => b.value === "photograph")!.bytes, 5_000);
      assert.equal(totalBytes(await getStorageByBrand(db, fx.tenantId)), 5_000);
    });
  });
});

describe("DAM storage analytics — by brand", () => {
  it("splits storage across brands and sums to the total", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { brandId: fx.brandAId, fileSize: 10_000 });
      await seedAsset(client, fx, { brandId: fx.brandAId, fileSize: 5_000 });
      await seedAsset(client, fx, { brandId: fx.brandBId, fileSize: 40_000 });

      const rows = await getStorageByBrand(db, fx.tenantId);
      assert.equal(bucket(rows, "Alpha").bytes, 15_000);
      assert.equal(bucket(rows, "Alpha").count, 2);
      assert.equal(bucket(rows, "Beta").bytes, 40_000);
      assert.equal(bucket(rows, "Beta").id, fx.brandBId);
      assert.equal(totalBytes(rows), 55_000);
      // Biggest consumer first — that is what the panel is for.
      assert.equal(rows[0]!.label, "Beta");
    });
  });

  it("falls back to the document's brand for an asset that has none of its own", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      // The fixture document carries brandAId. This asset has no brand_id but
      // hangs off that document, so it belongs to Alpha — the same
      // COALESCE(a.brand_id, d.brand_id) rule getMostUsed already uses.
      await seedAsset(client, fx, {
        brandId: null, documentId: fx.documentId, fileSize: 7_000,
      });
      const rows = await getStorageByBrand(db, fx.tenantId);
      assert.equal(bucket(rows, "Alpha").bytes, 7_000);
      assert.ok(!rows.some((r) => r.label === "Unassigned"));
    });
  });

  it("puts brandless, documentless assets in an explicit Unassigned bucket", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { brandId: fx.brandAId, fileSize: 1_000 });
      await seedAsset(client, fx, { brandId: null, documentId: null, fileSize: 2_500 });

      const rows = await getStorageByBrand(db, fx.tenantId);
      const unassigned = bucket(rows, "Unassigned");
      assert.equal(unassigned.id, null);
      assert.equal(unassigned.bytes, 2_500);
      // The property the bucket exists for.
      assert.equal(totalBytes(rows), 3_500, "buckets must sum to total storage");
    });
  });

  it("never counts another tenant's assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { brandId: fx.brandAId, fileSize: 1_000 });
      // A same-named brand in the other tenant, holding much more.
      const otherBrand = (await client.query<{ id: number }>(
        "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Alpha') RETURNING id",
        [fx.otherTenantId],
      )).rows[0]!.id;
      await client.query(
        `INSERT INTO assets
           (tenant_id, file_name, mime_type, file_path, file_size, uploaded_by,
            asset_status, asset_type, brand_id)
         VALUES ($1, 'other.png', 'image/png', 'library/other.png', 999999, NULL,
                 'approved', 'photograph', $2)`,
        [fx.otherTenantId, otherBrand],
      );

      const rows = await getStorageByBrand(db, fx.tenantId);
      assert.equal(bucket(rows, "Alpha").bytes, 1_000);
      assert.equal(totalBytes(rows), 1_000);

      const theirs = await getStorageByBrand(db, fx.otherTenantId);
      assert.equal(totalBytes(theirs), 999_999);
    });
  });
});

describe("DAM storage analytics — by department (division)", () => {
  it("attributes an asset to the division of the document it belongs to", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const onc = await seedDivisionDocument(client, fx, "Oncology", "DOC-0100");
      const cns = await seedDivisionDocument(client, fx, "CNS", "DOC-0200");

      await seedAsset(client, fx, { documentId: onc.documentId, fileSize: 12_000 });
      await seedAsset(client, fx, { documentId: onc.documentId, fileSize: 8_000 });
      await seedAsset(client, fx, { documentId: cns.documentId, fileSize: 3_000 });

      const rows = await getStorageByDepartment(db, fx.tenantId);
      assert.equal(bucket(rows, "Oncology").bytes, 20_000);
      assert.equal(bucket(rows, "Oncology").count, 2);
      assert.equal(bucket(rows, "Oncology").id, onc.divisionId);
      assert.equal(bucket(rows, "CNS").bytes, 3_000);
      assert.equal(totalBytes(rows), 23_000);
      assert.equal(rows[0]!.label, "Oncology", "biggest department first");
    });
  });

  it("tells Common apart from Unassigned", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const onc = await seedDivisionDocument(client, fx, "Oncology", "DOC-0100");

      // Filed under a division.
      await seedAsset(client, fx, { documentId: onc.documentId, fileSize: 10_000 });
      // On a document with NO division — which in this schema MEANS the shared
      // Common division, not missing data. (The fixture document has none.)
      await seedAsset(client, fx, { documentId: fx.documentId, fileSize: 4_000 });
      // A DAM library asset, belonging to no document at all.
      await seedAsset(client, fx, { documentId: null, fileSize: 1_500 });

      const rows = await getStorageByDepartment(db, fx.tenantId);
      assert.equal(bucket(rows, "Oncology").bytes, 10_000);

      const common = bucket(rows, "Common");
      assert.equal(common.bytes, 4_000);
      assert.equal(common.id, null);

      const unassigned = bucket(rows, "Unassigned");
      assert.equal(unassigned.bytes, 1_500);
      assert.equal(unassigned.id, null);

      // Three distinct buckets, not two — collapsing Unassigned into Common
      // would claim the library asset is filed somewhere it is not.
      assert.equal(rows.length, 3);
      assert.equal(totalBytes(rows), 15_500);
    });
  });

  it("never double-counts an asset across departments", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const onc = await seedDivisionDocument(client, fx, "Oncology", "DOC-0100", fx.brandAId);
      // The same brand also belongs to a second division. If the breakdown had
      // gone brand -> division_brands -> divisions, this asset's bytes would
      // appear under BOTH and the total would be wrong — which is why it goes
      // through the document instead.
      const cardio = (await client.query<{ id: number }>(
        "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1, 'Cardio', 'cardio') RETURNING id",
        [fx.tenantId],
      )).rows[0]!.id;
      for (const divisionId of [onc.divisionId, cardio]) {
        await client.query(
          "INSERT INTO division_brands (tenant_id, division_id, brand_id) VALUES ($1, $2, $3)",
          [fx.tenantId, divisionId, fx.brandAId],
        );
      }
      await seedAsset(client, fx, {
        documentId: onc.documentId, brandId: fx.brandAId, fileSize: 6_000,
      });

      const rows = await getStorageByDepartment(db, fx.tenantId);
      assert.equal(totalBytes(rows), 6_000, "the asset's bytes must be counted exactly once");
      assert.equal(bucket(rows, "Oncology").bytes, 6_000);
      assert.ok(!rows.some((r) => r.label === "Cardio"));
    });
  });

  it("never counts another tenant's assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const onc = await seedDivisionDocument(client, fx, "Oncology", "DOC-0100");
      await seedAsset(client, fx, { documentId: onc.documentId, fileSize: 2_000 });
      await client.query(
        `INSERT INTO assets
           (tenant_id, file_name, mime_type, file_path, file_size, uploaded_by,
            asset_status, asset_type)
         VALUES ($1, 'other.png', 'image/png', 'library/other.png', 777000, NULL,
                 'approved', 'photograph')`,
        [fx.otherTenantId],
      );

      const rows = await getStorageByDepartment(db, fx.tenantId);
      assert.equal(totalBytes(rows), 2_000);
      assert.equal(bucket(rows, "Oncology").bytes, 2_000);

      const theirs = await getStorageByDepartment(db, fx.otherTenantId);
      assert.equal(totalBytes(theirs), 777_000);
      assert.equal(bucket(theirs, "Unassigned").bytes, 777_000);
    });
  });

  it("returns nothing at all for a tenant with no assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      assert.deepEqual(await getStorageByBrand(db, fx.tenantId), []);
      assert.deepEqual(await getStorageByDepartment(db, fx.tenantId), []);
    });
  });
});
