import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import {
  uploadDesignInstanceImage, getDesignInstanceImage, readDesignInstanceImageFile,
} from "../src/services/designInstanceImages.js";

// ---------------------------------------------------------------------------
// Images a designer drops into a Design Editor canvas zone — deliberately
// separate from the `assets` table's one-file-per-document review pipeline,
// so a document can hold any number of these.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenantId: number;
let otherTenantId: number;
let userId: number;
let documentId: number;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("designInstanceImages", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('design-img-t1','design-img-t1') RETURNING id");
    tenantId = t.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('design-img-t2','design-img-t2') RETURNING id");
    otherTenantId = t2.rows[0].id;
    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,'author@design-img-t1','x') RETURNING id",
      [tenantId],
    );
    userId = u.rows[0].id;
    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ($1,'Promo','promo-design-img',$2,24,0) RETURNING id",
      [tenantId, "DIT"],
    );
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES ($1,$2,'Std','std-design-img',1,1) RETURNING id",
      [tenantId, ot.rows[0].id],
    );
    const stage = await pool.query(
      "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry) VALUES ($1,$2,'Draft','draft-design-img',1,0,0,0,0) RETURNING id",
      [tenantId, lc.rows[0].id],
    );
    const doc = await pool.query(
      `INSERT INTO documents
        (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
         created_at, updated_at, needs_re_review, expiry_notified_days, is_expired, version_number)
       VALUES ($1,$2,$3,'DIT-1','Test Doc',$4,$5,now(),now(),0,0,0,1) RETURNING id`,
      [tenantId, ot.rows[0].id, lc.rows[0].id, stage.rows[0].id, userId],
    );
    documentId = doc.rows[0].id;
  });

  after(async () => {
    fs.rmSync(path.join(UPLOADS_ROOT, String(tenantId)), { recursive: true, force: true });
    await pool.query("DELETE FROM documents WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM stages WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM lifecycles WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM object_types WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id IN ($1, $2)", [tenantId, otherTenantId]);
    await pool.end();
  });

  it("uploads an image, stores it on disk, and reads the same bytes back", async () => {
    const tdb = getTenantDb(db, tenantId);
    const image = await uploadDesignInstanceImage(tdb, {
      tenantId, documentId, uploadedBy: userId, originalName: "packshot.png", buffer: PNG_1X1,
    });
    assert.equal(image.mime_type, "image/png");
    assert.equal(image.file_size, PNG_1X1.byteLength);

    const fetched = await getDesignInstanceImage(tdb, image.id);
    assert.ok(fetched);
    const bytes = readDesignInstanceImageFile(tenantId, fetched!);
    assert.ok(bytes.equals(PNG_1X1));
  });

  it("rejects an unsupported file type without writing anything", async () => {
    const tdb = getTenantDb(db, tenantId);
    await assert.rejects(
      () => uploadDesignInstanceImage(tdb, {
        tenantId, documentId, uploadedBy: userId, originalName: "creative.pdf", buffer: Buffer.from("not an image"),
      }),
      /unsupported image type/,
    );
  });

  it("tenant-scopes image lookups — another tenant cannot resolve this image's row via its own tenantDb", async () => {
    const tdb = getTenantDb(db, tenantId);
    const image = await uploadDesignInstanceImage(tdb, {
      tenantId, documentId, uploadedBy: userId, originalName: "logo.png", buffer: PNG_1X1,
    });
    const otherTdb = getTenantDb(db, otherTenantId);
    const fromOtherTenant = await getDesignInstanceImage(otherTdb, image.id);
    assert.equal(fromOtherTenant, undefined);
  });
});
