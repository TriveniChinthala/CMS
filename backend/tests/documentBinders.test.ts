import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import {
  BinderValidationError,
  MAX_BINDER_DEPTH,
  addDocumentToBinder,
  addDocumentsToBinder,
  createBinder,
  deleteBinder,
  isSiblingNameClash,
  listAllBinders,
  listBinderContents,
  listBinderDocuments,
  listBindersForDocument,
  moveBinder,
  removeDocumentFromBinder,
  renameBinder,
} from "../src/services/documentBinder.js";

// ---------------------------------------------------------------------------
// Binders / folders — Roadmap #15.
//
// Four things are worth testing here, and they are the four things that would
// actually hurt if they broke:
//
//   1. NESTING / CYCLES. A binder that becomes its own ancestor detaches its
//      whole subtree from the root, and every tree walk over it either loops or
//      silently loses documents.
//   2. TENANT ISOLATION. Same shape as every other tenant-scoped table.
//   3. VISIBILITY. A binder is a filing label, not a grant. Filing a document
//      must not make it readable, and a binder listing must not surface a
//      document the caller could not have opened directly.
//   4. DELETION. The chosen rule is "refuse a non-empty binder". That is a
//      product decision, so it is pinned by tests rather than by a comment.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

type Db = ReturnType<typeof makeDb>;

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  /** Tenant admin — sees everything. */
  admin: number;
  /** Creator of docCreated; has no other granting path. */
  creator: number;
  /** Has a view permission on the plain stage, so sees docOpen. */
  viewer: number;
  /** No role grants anything; sees nothing except via the creator path. */
  outsider: number;
  /** Visible to viewer (stage permission) and admin. */
  docOpen: number;
  /** Visible to creator + admin only. */
  docCreated: number;
  /** Visible to admin only. */
  docSecret: number;
}

/**
 * Seeded with the same building blocks as tests/documentVisibility.test.ts —
 * an object type, a lifecycle, two stages, a stage permission — because the
 * visibility assertions below are only meaningful against documents that the
 * REAL policy separates. A fixture where everyone can read everything would
 * let a deleted authorisation check pass unnoticed.
 */
async function seed(db: Db, label: string): Promise<Fixture> {
  const rid = `${label}${Math.random().toString(36).slice(2, 8)}`;
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

  const tenantId = num(
    await db.run("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [
      `Bind ${rid}`,
      `bind-${rid}`,
    ]),
  );

  const role = async (name: string, slug: string) =>
    num(
      await db.run(
        "INSERT INTO roles (tenant_id, name, slug, description, is_system) VALUES (?, ?, ?, '', 0)",
        [tenantId, name, slug],
      ),
    );
  const rAdmin = await role("Tenant Admin", "tenant-admin");
  const rViewer = await role("Viewer", "viewer");
  const rNobody = await role("Nobody", "nobody");

  const user = async (name: string) =>
    num(
      await db.run(
        "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', ?, 'active')",
        [tenantId, `${name}-${rid}@bind.test`, name],
      ),
    );
  const grant = async (uid: number, roleId: number) => {
    await db.run(
      "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, NULL) RETURNING id",
      [tenantId, uid, roleId],
    );
  };

  const admin = await user("admin");
  await grant(admin, rAdmin);
  const creator = await user("creator");
  await grant(creator, rNobody);
  const viewer = await user("viewer");
  await grant(viewer, rViewer);
  const outsider = await user("outsider");
  await grant(outsider, rNobody);

  const otId = num(
    await db.run(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES (?, 'Promo', ?, 'BND', 24, 0)",
      [tenantId, `promo-${rid}`],
    ),
  );
  const lcId = num(
    await db.run(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES (?, ?, 'Std', ?, 1, 1)",
      [tenantId, otId, `std-${rid}`],
    ),
  );
  const stage = async (name: string, order: number) =>
    num(
      await db.run(
        `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 0, 0, 0)`,
        [tenantId, lcId, name, `${name.toLowerCase()}-${rid}`, order],
      ),
    );
  const sOpen = await stage("Open", 1);
  const sClosed = await stage("Closed", 2);

  // The viewer's ONLY granting path: an explicit view permission on sOpen.
  await db.run(
    "INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?, ?, ?, 'view', 1)",
    [tenantId, sOpen, rViewer],
  );

  let seq = 0;
  const doc = async (stageId: number, createdBy: number) =>
    num(
      await db.run(
        `INSERT INTO documents
           (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
            created_by, brand_id, division_id, content_type, created_at, updated_at,
            needs_re_review, expiry_notified_days, is_expired, version_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'promotional', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0, 0, 0, 1)`,
        [tenantId, otId, lcId, `BND-${rid}-${++seq}`, `Doc ${seq}`, stageId, createdBy],
      ),
    );

  return {
    tenantId,
    tdb: getTenantDb(db, tenantId),
    admin,
    creator,
    viewer,
    outsider,
    docOpen: await doc(sOpen, admin),
    docCreated: await doc(sClosed, creator),
    docSecret: await doc(sClosed, admin),
  };
}

/** resolveVisibility for a user, using their REAL effective roles. */
async function visFor(fx: Fixture, userId: number) {
  const roleIds = await getUserRoleIds(fx.tdb, userId);
  return resolveVisibility(fx.tdb, userId, roleIds);
}

async function rolesFor(fx: Fixture, userId: number): Promise<number[]> {
  return getUserRoleIds(fx.tdb, userId);
}

// ---------------------------------------------------------------------------
describe("document binders — create / rename / tree", () => {
  it("creates a root binder and a nested one, and reads the tree back", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "tree");
      const root = await createBinder(fx.tdb, {
        name: "2026 Campaigns",
        parentBinderId: null,
        createdBy: fx.admin,
      });
      const child = await createBinder(fx.tdb, {
        name: "Q1",
        parentBinderId: root.id,
        createdBy: fx.admin,
      });

      assert.equal(root.parent_binder_id, null);
      assert.equal(child.parent_binder_id, root.id);

      const all = await listAllBinders(fx.tdb);
      assert.deepEqual(
        all.map((b) => b.name).sort(),
        ["2026 Campaigns", "Q1"],
      );
    });
  });

  it("refuses a blank name and an over-long one", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "name");
      await assert.rejects(
        () => createBinder(fx.tdb, { name: "   ", parentBinderId: null, createdBy: fx.admin }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "name_required",
      );
      await assert.rejects(
        () =>
          createBinder(fx.tdb, {
            name: "x".repeat(121),
            parentBinderId: null,
            createdBy: fx.admin,
          }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "name_too_long",
      );
    });
  });

  it("refuses two siblings with the same name but allows the name under a different parent", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "sib");
      const a = await createBinder(fx.tdb, { name: "2025", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "2026", parentBinderId: null, createdBy: fx.admin });

      await assert.rejects(
        () => createBinder(fx.tdb, { name: "2025", parentBinderId: null, createdBy: fx.admin }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_name_taken",
      );

      // "Approved" under each year is fine — that is the point of nesting.
      await createBinder(fx.tdb, { name: "Approved", parentBinderId: a.id, createdBy: fx.admin });
      const second = await createBinder(fx.tdb, {
        name: "Approved",
        parentBinderId: b.id,
        createdBy: fx.admin,
      });
      assert.equal(second.parent_binder_id, b.id);
    });
  });

  it("renames a binder, and refuses a rename that collides with a sibling", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "ren");
      const a = await createBinder(fx.tdb, { name: "Draft", parentBinderId: null, createdBy: fx.admin });
      await createBinder(fx.tdb, { name: "Final", parentBinderId: null, createdBy: fx.admin });

      const renamed = await renameBinder(fx.tdb, a.id, "  Working  ");
      assert.equal(renamed.name, "Working");

      await assert.rejects(
        () => renameBinder(fx.tdb, a.id, "Final"),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_name_taken",
      );
      // Renaming to its own current name is not a collision with itself.
      assert.equal((await renameBinder(fx.tdb, a.id, "Working")).name, "Working");
    });
  });

  it("treats sibling names case-insensitively on create, rename and move (CMS-263)", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "case");
      const taken = (e: unknown) => e instanceof BinderValidationError && e.code === "binder_name_taken";
      const q3 = await createBinder(fx.tdb, { name: "Q3 Filing", parentBinderId: null, createdBy: fx.admin });
      await assert.rejects(() => createBinder(fx.tdb, { name: "q3 filing", parentBinderId: null, createdBy: fx.admin }), taken);

      const other = await createBinder(fx.tdb, { name: "Q4 Filing", parentBinderId: null, createdBy: fx.admin });
      await assert.rejects(() => renameBinder(fx.tdb, other.id, "Q3 FILING"), taken);
      // A binder may change the case of its own name.
      assert.equal((await renameBinder(fx.tdb, q3.id, "Q3 filing")).name, "Q3 filing");

      const child = await createBinder(fx.tdb, { name: "Labeling", parentBinderId: q3.id, createdBy: fx.admin });
      const loose = await createBinder(fx.tdb, { name: "LABELING", parentBinderId: other.id, createdBy: fx.admin });
      await assert.rejects(() => moveBinder(fx.tdb, loose.id, q3.id), taken);
      assert.ok(child.id);
    });
  });

  it("the database refuses a case-variant sibling a racing request slips past the app check (CMS-263)", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "race");
      const root = await createBinder(fx.tdb, { name: "Congress", parentBinderId: null, createdBy: fx.admin });
      await createBinder(fx.tdb, { name: "Posters", parentBinderId: root.id, createdBy: fx.admin });
      // What the losing request of a race does: write without seeing the winner.
      const insert = (name: string, parent: number | null) =>
        db.run("INSERT INTO document_binders (tenant_id, name, parent_binder_id, created_by) VALUES (?, ?, ?, ?)", [fx.tenantId, name, parent, fx.admin]);
      for (const [name, parent] of [["congress", null], ["POSTERS", root.id]] as const) {
        await db.exec("SAVEPOINT race");
        await assert.rejects(() => insert(name, parent), (e: unknown) => isSiblingNameClash(e));
        await db.exec("ROLLBACK TO SAVEPOINT race");
      }
      assert.equal(isSiblingNameClash(new Error("other")), false);
    });
  });

  it("refuses a parent that does not exist", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "noparent");
      await assert.rejects(
        () => createBinder(fx.tdb, { name: "Orphan", parentBinderId: 999999, createdBy: fx.admin }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "parent_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("document binders — nesting and cycle prevention", () => {
  it("refuses to make a binder its own parent", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "self");
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      await assert.rejects(
        () => moveBinder(fx.tdb, a.id, a.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_cycle",
      );
      // Unchanged.
      assert.equal((await listAllBinders(fx.tdb)).find((b) => b.id === a.id)!.parent_binder_id, null);
    });
  });

  it("refuses to move a binder under its own direct child", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "direct");
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: a.id, createdBy: fx.admin });
      await assert.rejects(
        () => moveBinder(fx.tdb, a.id, b.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_cycle",
      );
    });
  });

  it("refuses to move a binder under a DEEP descendant, not just a direct child", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "deep");
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: a.id, createdBy: fx.admin });
      const c = await createBinder(fx.tdb, { name: "C", parentBinderId: b.id, createdBy: fx.admin });
      const d = await createBinder(fx.tdb, { name: "D", parentBinderId: c.id, createdBy: fx.admin });

      await assert.rejects(
        () => moveBinder(fx.tdb, a.id, d.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_cycle",
      );
      // And the tree is still a tree: walking up from D reaches the root.
      const all = await listAllBinders(fx.tdb);
      const byId = new Map(all.map((x) => [x.id, x]));
      let cursor: number | null = d.id;
      const seen: number[] = [];
      while (cursor !== null && seen.length < 10) {
        seen.push(cursor);
        cursor = byId.get(cursor)!.parent_binder_id;
      }
      assert.deepEqual(seen, [d.id, c.id, b.id, a.id]);
    });
  });

  it("allows a legitimate move and carries the subtree with it", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "move");
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: null, createdBy: fx.admin });
      const child = await createBinder(fx.tdb, { name: "Child", parentBinderId: a.id, createdBy: fx.admin });

      const moved = await moveBinder(fx.tdb, a.id, b.id);
      assert.equal(moved.parent_binder_id, b.id);

      // The child's own parent pointer is untouched — the subtree moved with A.
      const all = await listAllBinders(fx.tdb);
      assert.equal(all.find((x) => x.id === child.id)!.parent_binder_id, a.id);
    });
  });

  it("moves a binder back to the root", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "toroot");
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: a.id, createdBy: fx.admin });
      assert.equal((await moveBinder(fx.tdb, b.id, null)).parent_binder_id, null);
    });
  });

  it("caps nesting depth", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "depth");
      let parent: number | null = null;
      for (let i = 0; i < MAX_BINDER_DEPTH; i++) {
        const b = await createBinder(fx.tdb, {
          name: `L${i}`,
          parentBinderId: parent,
          createdBy: fx.admin,
        });
        parent = b.id;
      }
      await assert.rejects(
        () => createBinder(fx.tdb, { name: "TooDeep", parentBinderId: parent, createdBy: fx.admin }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_too_deep",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("document binders — membership and visibility", () => {
  it("files a document and reports it back, idempotently", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "file");
      const binder = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
      const roles = await rolesFor(fx, fx.admin);

      assert.equal(
        await addDocumentToBinder(fx.tdb, {
          binderId: binder.id,
          documentId: fx.docOpen,
          addedBy: fx.admin,
          userRoleIds: roles,
        }),
        true,
      );
      // Filing it again is a no-op, not a second row and not an error.
      assert.equal(
        await addDocumentToBinder(fx.tdb, {
          binderId: binder.id,
          documentId: fx.docOpen,
          addedBy: fx.admin,
          userRoleIds: roles,
        }),
        false,
      );

      const docs = await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.admin));
      assert.deepEqual(docs.map((d) => d.id), [fx.docOpen]);

      const binders = await listBindersForDocument(fx.tdb, fx.docOpen);
      assert.deepEqual(binders.map((b) => b.id), [binder.id]);
    });
  });

  it("files one document into SEVERAL binders (many-to-many, not a parent column)", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "many");
      const roles = await rolesFor(fx, fx.admin);
      const launch = await createBinder(fx.tdb, { name: "Launch", parentBinderId: null, createdBy: fx.admin });
      const audit = await createBinder(fx.tdb, { name: "Audit", parentBinderId: null, createdBy: fx.admin });

      for (const b of [launch, audit]) {
        await addDocumentToBinder(fx.tdb, {
          binderId: b.id,
          documentId: fx.docOpen,
          addedBy: fx.admin,
          userRoleIds: roles,
        });
      }
      assert.deepEqual(
        (await listBindersForDocument(fx.tdb, fx.docOpen)).map((b) => b.name).sort(),
        ["Audit", "Launch"],
      );
    });
  });

  it("removes a document; removing again reports 0", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "rm");
      const roles = await rolesFor(fx, fx.admin);
      const binder = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
      await addDocumentToBinder(fx.tdb, {
        binderId: binder.id,
        documentId: fx.docOpen,
        addedBy: fx.admin,
        userRoleIds: roles,
      });

      assert.equal(await removeDocumentFromBinder(fx.tdb, binder.id, fx.docOpen), 1);
      assert.equal(await removeDocumentFromBinder(fx.tdb, binder.id, fx.docOpen), 0);
      assert.deepEqual(await listBindersForDocument(fx.tdb, fx.docOpen), []);
    });
  });

  // -- the load-bearing visibility cases ------------------------------------

  it("a user CANNOT file a document they could not read directly", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "vis1");
      const binder = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });

      // The outsider has no granting path to docSecret at all.
      const outsiderRoles = await rolesFor(fx, fx.outsider);
      await assert.rejects(
        () =>
          addDocumentToBinder(fx.tdb, {
            binderId: binder.id,
            documentId: fx.docSecret,
            addedBy: fx.outsider,
            userRoleIds: outsiderRoles,
          }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "document_not_readable",
      );

      // Nothing was filed.
      assert.deepEqual(
        await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.admin)),
        [],
      );
    });
  });

  it("a binder listing NEVER surfaces a document the caller could not read directly", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "vis2");
      const roles = await rolesFor(fx, fx.admin);
      const binder = await createBinder(fx.tdb, { name: "Mixed", parentBinderId: null, createdBy: fx.admin });

      // The ADMIN files all three — they can read everything, so this is legal.
      for (const id of [fx.docOpen, fx.docCreated, fx.docSecret]) {
        await addDocumentToBinder(fx.tdb, {
          binderId: binder.id,
          documentId: id,
          addedBy: fx.admin,
          userRoleIds: roles,
        });
      }

      // Admin sees all three …
      assert.deepEqual(
        (await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.admin)))
          .map((d) => d.id)
          .sort((a, b) => a - b),
        [fx.docOpen, fx.docCreated, fx.docSecret].sort((a, b) => a - b),
      );

      // … the viewer sees ONLY the one on the stage they have a permission for.
      assert.deepEqual(
        (await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.viewer))).map((d) => d.id),
        [fx.docOpen],
      );

      // … the creator sees ONLY their own document.
      assert.deepEqual(
        (await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.creator))).map((d) => d.id),
        [fx.docCreated],
      );

      // … and the outsider sees nothing, even though the binder is full.
      assert.deepEqual(
        await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.outsider)),
        [],
      );
    });
  });

  it("the document count on a sub-binder is the CALLER-visible count, not the row count", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "vis3");
      const roles = await rolesFor(fx, fx.admin);
      const root = await createBinder(fx.tdb, { name: "Root", parentBinderId: null, createdBy: fx.admin });
      const sub = await createBinder(fx.tdb, { name: "Sub", parentBinderId: root.id, createdBy: fx.admin });
      for (const id of [fx.docOpen, fx.docSecret]) {
        await addDocumentToBinder(fx.tdb, {
          binderId: sub.id,
          documentId: id,
          addedBy: fx.admin,
          userRoleIds: roles,
        });
      }

      const asAdmin = await listBinderContents(fx.tdb, root.id, await visFor(fx, fx.admin));
      assert.equal(asAdmin.binders[0]!.document_count, 2);

      // The viewer can read exactly one of the two. A count of 2 here would
      // advertise the existence of a document they have no path to.
      const asViewer = await listBinderContents(fx.tdb, root.id, await visFor(fx, fx.viewer));
      assert.equal(asViewer.binders[0]!.document_count, 1);
    });
  });

  it("bulk filing skips unreadable documents rather than failing the batch", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "bulk");
      const binder = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });

      // The VIEWER files all three; only docOpen is readable to them.
      const result = await addDocumentsToBinder(fx.tdb, {
        binderId: binder.id,
        documentIds: [fx.docOpen, fx.docCreated, fx.docSecret],
        addedBy: fx.viewer,
        userRoleIds: await rolesFor(fx, fx.viewer),
      });
      assert.deepEqual(result, { added: 1, alreadyPresent: 0, skipped: 2 });

      // And only the readable one actually landed — checked as the admin, who
      // would see the others if they had been filed.
      assert.deepEqual(
        (await listBinderDocuments(fx.tdb, binder.id, await visFor(fx, fx.admin))).map((d) => d.id),
        [fx.docOpen],
      );
    });
  });

  it("listing the root returns root binders and no documents", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "root");
      await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: null, createdBy: fx.admin });
      await createBinder(fx.tdb, { name: "B-child", parentBinderId: b.id, createdBy: fx.admin });

      const contents = await listBinderContents(fx.tdb, null, await visFor(fx, fx.admin));
      assert.deepEqual(contents.binders.map((x) => x.name), ["A", "B"]);
      assert.deepEqual(contents.documents, [], "documents are never loose at the root");
      assert.equal(contents.binders.find((x) => x.name === "B")!.child_binder_count, 1);
      assert.equal(contents.binders.find((x) => x.name === "A")!.child_binder_count, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("document binders — deletion refuses a non-empty binder", () => {
  it("deletes an empty binder", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del1");
      const b = await createBinder(fx.tdb, { name: "Empty", parentBinderId: null, createdBy: fx.admin });
      await deleteBinder(fx.tdb, b.id);
      assert.deepEqual(await listAllBinders(fx.tdb), []);
    });
  });

  it("REFUSES to delete a binder holding sub-binders, and deletes nothing", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del2");
      const parent = await createBinder(fx.tdb, { name: "Parent", parentBinderId: null, createdBy: fx.admin });
      const child = await createBinder(fx.tdb, { name: "Child", parentBinderId: parent.id, createdBy: fx.admin });

      await assert.rejects(
        () => deleteBinder(fx.tdb, parent.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_empty",
      );
      assert.equal((await listAllBinders(fx.tdb)).length, 2, "the subtree survived intact");

      // Emptying it first makes the delete legal — the rule is a gate, not a ban.
      await deleteBinder(fx.tdb, child.id);
      await deleteBinder(fx.tdb, parent.id);
      assert.deepEqual(await listAllBinders(fx.tdb), []);
    });
  });

  it("REFUSES to delete a binder holding documents, and unfiles nothing", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del3");
      const roles = await rolesFor(fx, fx.admin);
      const b = await createBinder(fx.tdb, { name: "Full", parentBinderId: null, createdBy: fx.admin });
      await addDocumentToBinder(fx.tdb, {
        binderId: b.id,
        documentId: fx.docOpen,
        addedBy: fx.admin,
        userRoleIds: roles,
      });

      await assert.rejects(
        () => deleteBinder(fx.tdb, b.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_empty",
      );
      assert.equal((await listAllBinders(fx.tdb)).length, 1);
      assert.deepEqual(
        (await listBinderDocuments(fx.tdb, b.id, await visFor(fx, fx.admin))).map((d) => d.id),
        [fx.docOpen],
        "the membership survived the refused delete",
      );

      // The DOCUMENT is still there too — this was never a document delete.
      const doc = await fx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE id = ?",
        [fx.docOpen],
      );
      assert.equal(Number(doc!.n), 1);
    });
  });

  it("a binder that is not empty to SOMEONE ELSE still refuses deletion", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del4");
      const b = await createBinder(fx.tdb, { name: "Opaque", parentBinderId: null, createdBy: fx.admin });
      // The admin files a document the viewer cannot read.
      await addDocumentToBinder(fx.tdb, {
        binderId: b.id,
        documentId: fx.docSecret,
        addedBy: fx.admin,
        userRoleIds: await rolesFor(fx, fx.admin),
      });

      // To the viewer the binder LOOKS empty …
      assert.deepEqual(
        await listBinderDocuments(fx.tdb, b.id, await visFor(fx, fx.viewer)),
        [],
      );
      // … but emptiness is judged on the real membership, so the delete is
      // refused rather than silently destroying filing information about a
      // document that is none of the viewer's business.
      await assert.rejects(
        () => deleteBinder(fx.tdb, b.id),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_empty",
      );
    });
  });

  it("refuses to delete a binder that does not exist", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "del5");
      await assert.rejects(
        () => deleteBinder(fx.tdb, 999999),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("document binders — tenant isolation", () => {
  it("tenant B cannot see, rename, move, delete or read the contents of tenant A's binder", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoA");
      const b = await seed(db, "isoB");

      const binderA = await createBinder(a.tdb, {
        name: "A-only",
        parentBinderId: null,
        createdBy: a.admin,
      });
      await addDocumentToBinder(a.tdb, {
        binderId: binderA.id,
        documentId: a.docOpen,
        addedBy: a.admin,
        userRoleIds: await rolesFor(a, a.admin),
      });

      // Invisible in the listing …
      assert.deepEqual(await listAllBinders(b.tdb), []);

      // … and unreachable by its exact id, through every mutating path.
      for (const attempt of [
        () => renameBinder(b.tdb, binderA.id, "stolen"),
        () => moveBinder(b.tdb, binderA.id, null),
        () => deleteBinder(b.tdb, binderA.id),
      ]) {
        await assert.rejects(
          attempt,
          (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_found",
        );
      }

      // Contents are empty across the boundary even with the right binder id.
      assert.deepEqual(
        await listBinderDocuments(b.tdb, binderA.id, await visFor(b, b.admin)),
        [],
      );

      // Tenant A's binder is untouched.
      assert.equal((await listAllBinders(a.tdb)).length, 1);
      assert.deepEqual(
        (await listBinderDocuments(a.tdb, binderA.id, await visFor(a, a.admin))).map((d) => d.id),
        [a.docOpen],
      );
    });
  });

  it("a document cannot be filed into another tenant's binder, nor a foreign document into a local one", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoC");
      const b = await seed(db, "isoD");
      const binderB = await createBinder(b.tdb, { name: "B-only", parentBinderId: null, createdBy: b.admin });
      const rolesA = await rolesFor(a, a.admin);
      const rolesB = await rolesFor(b, b.admin);

      // Tenant A, using tenant B's binder id.
      await assert.rejects(
        () =>
          addDocumentToBinder(a.tdb, {
            binderId: binderB.id,
            documentId: a.docOpen,
            addedBy: a.admin,
            userRoleIds: rolesA,
          }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "binder_not_found",
      );

      // Tenant B, using tenant A's document id.
      await assert.rejects(
        () =>
          addDocumentToBinder(b.tdb, {
            binderId: binderB.id,
            documentId: a.docOpen,
            addedBy: b.admin,
            userRoleIds: rolesB,
          }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "document_not_found",
      );
    });
  });

  it("two tenants can hold same-named binders without colliding", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoE");
      const b = await seed(db, "isoF");
      await createBinder(a.tdb, { name: "Shared name", parentBinderId: null, createdBy: a.admin });
      await createBinder(b.tdb, { name: "Shared name", parentBinderId: null, createdBy: b.admin });
      assert.equal((await listAllBinders(a.tdb)).length, 1);
      assert.equal((await listAllBinders(b.tdb)).length, 1);
    });
  });
});
