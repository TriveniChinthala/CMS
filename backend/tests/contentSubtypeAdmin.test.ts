// Roadmap #52 — "List subtypes, toggle active/inactive, add custom subtypes
// per tenant."
//
// READ THIS BEFORE ADDING A SECOND ADMIN SURFACE FOR content_taxonomy.
//
// This feature is ALREADY IMPLEMENTED, and was before this file existed. The
// roadmap item's premise — that content_taxonomy is only ever read via a
// lookup in routes/admin/object-types.ts and never administered — is not true
// of the current tree:
//
//   * backend/src/routes/admin/reference/content-types.ts is a complete
//     tenant-admin CRUD: list (with a usage_count), create custom subtypes as
//     is_standard=0, toggle is_active, reorder, rename, delete — with standard
//     rows protected (type_code immutable, deletion refused).
//   * It is mounted at /api/admin/reference/content-types, behind the
//     requireTenantAdmin that admin/index.ts applies to the whole /reference
//     mount.
//   * frontend/src/pages/admin/content-types.tsx is the UI for it, reachable
//     at /app/admin/document-types. (The naming is a trap worth recording:
//     /app/admin/content-types renders the OBJECT TYPES page, not this one.)
//   * routes/documents.ts's POST / already rejects an inactive subtype, and
//     routes/content-types.ts's ?active=1 already filters the picker.
//
// So what was actually missing was the PROOF. None of it had test coverage,
// and the specific claim worth pinning is the one that spans three files: that
// toggling is_active in the admin surface really does reach document creation
// and the picker, rather than the three agreeing by coincidence.
//
// That is what this file tests, and it does it by DISPATCHING REAL HTTP
// REQUESTS at the real routers rather than by re-issuing their SQL — because
// re-issuing the SQL would pass even if routes/documents.ts were changed
// tomorrow to validate against a different table, which is exactly the
// regression worth catching.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
import { db, pool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import contentTypesAdminRouter from "../src/routes/admin/reference/content-types.js";
import contentTypesPublicRouter from "../src/routes/content-types.js";
import documentsRouter from "../src/routes/documents.js";

// ---------------------------------------------------------------------------
// Harness: the REAL routers, with a session supplied directly.
//
// requireUser / requireTenantAdmin only need req.session and the module-level
// `db` (which loadTestEnv has already pointed at the test database), so the
// routers can be mounted as-is. Nothing about the handlers is stubbed — the
// code under test is the shipping code.
// ---------------------------------------------------------------------------

interface Actor { userId: number; tenantId: number; passwordChangedAt: string | null }
let actor: Actor;

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user",
      userId: actor.userId,
      tenantId: actor.tenantId,
      passwordChangedAt: actor.passwordChangedAt,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = {
      info() {}, warn() {}, error() {}, debug() {},
    };
    next();
  });
  // admin/index.ts does `router.use(requireUser)` before mounting /reference,
  // and requireUser is what populates req.tenantDb — so the harness mirrors
  // that order rather than inventing a shorter one.
  app.use("/api/admin/reference/content-types", requireUser, requireTenantAdmin, contentTypesAdminRouter);
  app.use("/api/content-types", contentTypesPublicRouter);
  app.use("/api/documents", documentsRouter);
  return app;
}

let server: http.Server;
let baseUrl: string;
let tenantId: number;
let otherTenantId: number;
let objectTypeId: number;
let lifecycleId: number;

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/** Tenant with an admin user, an object type and a lifecycle/stage skeleton. */
async function seedTenant(slug: string) {
  const t = await pool.query(
    "INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id",
    [slug, slug],
  );
  const tid = t.rows[0].id as number;

  const u = await pool.query(
    `INSERT INTO users (tenant_id, email, password_hash, name, password_changed_at)
     VALUES ($1, $2, 'x', 'Admin', NULL) RETURNING id`,
    [tid, `admin@${slug}.test`],
  );
  const uid = u.rows[0].id as number;

  const r = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access)
     VALUES ($1, 'Tenant Admin', 'tenant-admin', 'both') RETURNING id`,
    [tid],
  );
  await pool.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
    [tid, uid, r.rows[0].id],
  );

  const div = await pool.query(
    `INSERT INTO divisions (tenant_id, name, slug, status)
     VALUES ($1, 'Common', 'common', 'active') RETURNING id`,
    [tid],
  );
  await pool.query(
    "INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1, $2, $3)",
    [tid, uid, div.rows[0].id],
  );

  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter, content_type_flag)
     VALUES ($1, 'Promotional', $2, 'SUB', 24, 0, 'promotional') RETURNING id`,
    [tid, `promo-${slug}`],
  );
  const otId = ot.rows[0].id as number;

  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1, $2, 'Std', $3, 1, 1) RETURNING id`,
    [tid, otId, `std-${slug}`],
  );
  const lcId = lc.rows[0].id as number;

  await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id,
                         layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1, $2, 'Draft', $3, 1, $4, 0, 0, 0, 0)`,
    [tid, lcId, `draft-${slug}`, r.rows[0].id],
  );

  return { tenantId: tid, userId: uid, objectTypeId: otId, lifecycleId: lcId };
}

before(async () => {
  await ensurePgMigrations(pool);
  // Random suffix: this suite runs against the APP pool, not inside a
  // rolled-back transaction, so a run that dies mid-way would otherwise leave
  // a slug behind and wedge every later run on the UNIQUE constraint.
  const rid = Math.random().toString(36).slice(2, 10);
  const main = await seedTenant(`subtype-admin-a-${rid}`);
  const other = await seedTenant(`subtype-admin-b-${rid}`);
  tenantId = main.tenantId;
  otherTenantId = other.tenantId;
  objectTypeId = main.objectTypeId;
  lifecycleId = main.lifecycleId;
  actor = { userId: main.userId, tenantId: main.tenantId, passwordChangedAt: null };

  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  // Explicit dependency order — `tenants` has no ON DELETE CASCADE from most
  // of these, so a bare DELETE FROM tenants fails on the FK.
  const TABLES = [
    "document_versions", "document_transitions", "documents",
    "object_type_document_types", "content_taxonomy",
    "stage_permissions", "stages", "lifecycles", "object_types",
    "user_roles", "user_divisions", "users", "roles", "divisions",
  ];
  for (const tid of [tenantId, otherTenantId]) {
    for (const table of TABLES) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tid]).catch(() => undefined);
    }
    await pool.query("DELETE FROM tenants WHERE id = $1", [tid]).catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
});

/** Link a document type to the object type — POST /documents requires the pair. */
async function link(documentTypeId: number, tid = tenantId, otId = objectTypeId) {
  await pool.query(
    `INSERT INTO object_type_document_types (tenant_id, object_type_id, document_type_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [tid, otId, documentTypeId],
  );
}

describe("content subtype admin — list and create", () => {
  it("lists this tenant's subtypes with a usage count", async () => {
    const res = await api("GET", "/api/admin/reference/content-types");
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body));
    for (const row of res.body) {
      assert.ok("usage_count" in row, "each row carries usage_count");
      assert.ok("is_active" in row && "is_standard" in row);
    }
  });

  it("creates a tenant-custom subtype, always as is_standard=0", async () => {
    const res = await api("POST", "/api/admin/reference/content-types", {
      type_code: "local_flyer",
      type_label: "Local Flyer",
      category: "Material",
      content_type_flag: "promotional",
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.type_code, "local_flyer");
    // The admin API cannot mint STANDARD rows, whatever the body says —
    // is_standard is hard-coded to 0 on the insert.
    assert.equal(res.body.is_standard, 0);
    assert.equal(res.body.is_active, 1);
  });

  it("refuses is_standard=1 smuggled through the request body", async () => {
    const res = await api("POST", "/api/admin/reference/content-types", {
      type_code: "pretend_standard",
      type_label: "Pretend Standard",
      is_standard: 1,
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.is_standard, 0, "a client must not be able to create a standard row");
  });

  it("a custom subtype cannot collide with, or shadow, an existing code", async () => {
    // UNIQUE (tenant_id, type_code) is what makes shadowing impossible: a
    // tenant-custom row and a standard row cannot share a code, so there is
    // never an ambiguous lookup by code within a tenant.
    const dup = await api("POST", "/api/admin/reference/content-types", {
      type_code: "local_flyer",
      type_label: "Duplicate",
    });
    assert.equal(dup.status, 409);
  });

  it("rejects a malformed type_code rather than storing it", async () => {
    const res = await api("POST", "/api/admin/reference/content-types", {
      type_code: "Not Valid Code",
      type_label: "Bad",
    });
    assert.equal(res.status, 400);
  });
});

describe("content subtype toggle reaches the surfaces that consume it", () => {
  let subtypeId: number;

  before(async () => {
    const created = await api("POST", "/api/admin/reference/content-types", {
      type_code: "toggle_probe",
      type_label: "Toggle Probe",
      category: "Material",
      content_type_flag: "promotional",
    });
    assert.equal(created.status, 201);
    subtypeId = created.body.id;
    await link(subtypeId);
  });

  it("is selectable in the document-creation picker while active", async () => {
    const res = await api("GET", `/api/content-types?active=1&object_type_id=${objectTypeId}`);
    assert.equal(res.status, 200);
    assert.ok(
      res.body.some((r: { id: number }) => r.id === subtypeId),
      "an active, linked subtype must appear in the picker",
    );
  });

  it("a document can be created on it while active", async () => {
    const res = await api("POST", "/api/documents", {
      object_type_id: objectTypeId,
      document_type_id: subtypeId,
      title: "Active subtype document",
      data: {},
    });
    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
  });

  it("toggling it inactive PERSISTS", async () => {
    const put = await api("PUT", `/api/admin/reference/content-types/${subtypeId}`, {
      is_active: false,
    });
    assert.equal(put.status, 200);
    assert.equal(put.body.is_active, 0);

    // Read it back through the admin list rather than trusting the PUT echo.
    const list = await api("GET", "/api/admin/reference/content-types");
    const row = list.body.find((r: { id: number }) => r.id === subtypeId);
    assert.equal(row.is_active, 0);
  });

  it("...and DISAPPEARS from the document-creation picker", async () => {
    const res = await api("GET", `/api/content-types?active=1&object_type_id=${objectTypeId}`);
    assert.ok(
      !res.body.some((r: { id: number }) => r.id === subtypeId),
      "an inactive subtype must not be offered",
    );
  });

  it("...and document creation on it is REJECTED, by the real POST handler", async () => {
    // The claim the whole feature rests on: the toggle is not cosmetic. This
    // goes through routes/documents.ts's own validation, so it would fail if
    // that handler were ever changed to validate against a different table.
    const res = await api("POST", "/api/documents", {
      object_type_id: objectTypeId,
      document_type_id: subtypeId,
      title: "Inactive subtype document",
      data: {},
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "document_type_id is inactive");
  });

  it("toggling it back active restores both surfaces", async () => {
    const put = await api("PUT", `/api/admin/reference/content-types/${subtypeId}`, {
      is_active: true,
    });
    assert.equal(put.status, 200);

    const picker = await api("GET", `/api/content-types?active=1&object_type_id=${objectTypeId}`);
    assert.ok(picker.body.some((r: { id: number }) => r.id === subtypeId));

    const created = await api("POST", "/api/documents", {
      object_type_id: objectTypeId,
      document_type_id: subtypeId,
      title: "Re-activated subtype document",
      data: {},
    });
    assert.equal(created.status, 201);
  });

  it("an inactive subtype is still listed in the ADMIN surface", async () => {
    await api("PUT", `/api/admin/reference/content-types/${subtypeId}`, { is_active: false });
    const list = await api("GET", "/api/admin/reference/content-types");
    assert.ok(
      list.body.some((r: { id: number }) => r.id === subtypeId),
      "deactivating must not hide a subtype from the admin who deactivated it",
    );
    await api("PUT", `/api/admin/reference/content-types/${subtypeId}`, { is_active: true });
  });
});

describe("standard subtype protections", () => {
  let standardId: number;

  before(async () => {
    // Standard rows are seeded per tenant by migration 037's CROSS JOIN over
    // tenants, which has already run for tenants that existed then — this
    // tenant was created afterwards, so one is inserted directly to stand in
    // for a seeded row.
    const row = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, category, display_order, is_active, is_standard)
       VALUES ($1, 'std_probe', 'Standard Probe', 'Material', 5, 1, 1) RETURNING id`,
      [tenantId],
    );
    standardId = row.rows[0].id;
  });

  it("refuses to change a standard subtype's type_code", async () => {
    const res = await api("PUT", `/api/admin/reference/content-types/${standardId}`, {
      type_code: "renamed_std",
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "type_code is immutable for standard types");
  });

  it("refuses to DELETE a standard subtype, pointing at deactivation instead", async () => {
    const res = await api("DELETE", `/api/admin/reference/content-types/${standardId}`);
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "standard_type_protected");
  });

  it("still allows deactivating a standard subtype", async () => {
    const res = await api("PUT", `/api/admin/reference/content-types/${standardId}`, {
      is_active: false,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.is_active, 0);
    await api("PUT", `/api/admin/reference/content-types/${standardId}`, { is_active: true });
  });

  it("refuses to delete a CUSTOM subtype that documents still reference", async () => {
    const created = await api("POST", "/api/admin/reference/content-types", {
      type_code: "in_use_probe",
      type_label: "In Use Probe",
      content_type_flag: "promotional",
    });
    await link(created.body.id);
    const doc = await api("POST", "/api/documents", {
      object_type_id: objectTypeId,
      document_type_id: created.body.id,
      title: "Uses the probe",
      data: {},
    });
    assert.equal(doc.status, 201);

    const del = await api("DELETE", `/api/admin/reference/content-types/${created.body.id}`);
    assert.equal(del.status, 409);
    assert.equal(del.body.error, "content_type_in_use");
  });

  it("deletes an unused custom subtype", async () => {
    const created = await api("POST", "/api/admin/reference/content-types", {
      type_code: "unused_probe",
      type_label: "Unused Probe",
    });
    const del = await api("DELETE", `/api/admin/reference/content-types/${created.body.id}`);
    assert.equal(del.status, 200);
  });
});

describe("content subtype admin — tenant isolation", () => {
  it("one tenant's subtypes are invisible to another", async () => {
    // Create a subtype in the OTHER tenant directly, then confirm the acting
    // tenant's admin list does not contain it.
    const foreign = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order, is_active, is_standard)
       VALUES ($1, 'foreign_only', 'Foreign Only', 90, 1, 0) RETURNING id`,
      [otherTenantId],
    );
    const foreignId = foreign.rows[0].id as number;

    const list = await api("GET", "/api/admin/reference/content-types");
    assert.ok(
      !list.body.some((r: { id: number }) => r.id === foreignId),
      "another tenant's subtype must not be listed",
    );
  });

  it("cannot toggle another tenant's subtype", async () => {
    const foreign = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order, is_active, is_standard)
       VALUES ($1, 'foreign_toggle', 'Foreign Toggle', 91, 1, 0) RETURNING id`,
      [otherTenantId],
    );
    const foreignId = foreign.rows[0].id as number;

    const res = await api("PUT", `/api/admin/reference/content-types/${foreignId}`, {
      is_active: false,
    });
    assert.equal(res.status, 404, "must 404 rather than reaching across tenants");

    const still = await pool.query("SELECT is_active FROM content_taxonomy WHERE id = $1", [foreignId]);
    assert.equal(still.rows[0].is_active, 1, "the foreign row must be untouched");
  });

  it("cannot delete another tenant's subtype", async () => {
    const foreign = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order, is_active, is_standard)
       VALUES ($1, 'foreign_delete', 'Foreign Delete', 92, 1, 0) RETURNING id`,
      [otherTenantId],
    );
    const foreignId = foreign.rows[0].id as number;

    const res = await api("DELETE", `/api/admin/reference/content-types/${foreignId}`);
    assert.equal(res.status, 404);

    const still = await pool.query("SELECT id FROM content_taxonomy WHERE id = $1", [foreignId]);
    assert.equal(still.rows.length, 1, "the foreign row must survive");
  });

  it("the same type_code may exist independently in two tenants", async () => {
    const mine = await api("POST", "/api/admin/reference/content-types", {
      type_code: "shared_code",
      type_label: "Shared Code (A)",
    });
    assert.equal(mine.status, 201);

    const theirs = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order, is_active, is_standard)
       VALUES ($1, 'shared_code', 'Shared Code (B)', 93, 1, 0) RETURNING id`,
      [otherTenantId],
    );
    assert.notEqual(mine.body.id, theirs.rows[0].id);
  });

  it("a document cannot be created on ANOTHER tenant's subtype", async () => {
    const foreign = await pool.query(
      `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, display_order, is_active, is_standard)
       VALUES ($1, 'foreign_doc_type', 'Foreign Doc Type', 94, 1, 0) RETURNING id`,
      [otherTenantId],
    );
    const res = await api("POST", "/api/documents", {
      object_type_id: objectTypeId,
      document_type_id: foreign.rows[0].id,
      title: "Cross-tenant attempt",
      data: {},
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "document_type_id is invalid");
  });
});

// Referenced so the lifecycle fixture is not flagged as unused; POST /documents
// resolves the lifecycle from the object type itself.
void lifecycleId;
void db;
