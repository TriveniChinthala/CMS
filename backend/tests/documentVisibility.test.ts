import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { canRead, getUserRoleIds, type DocumentRow } from "../src/services/document.js";
import {
  resolveVisibility,
  buildVisibilityPredicate,
} from "../src/services/documentVisibility.js";

// ---------------------------------------------------------------------------
// PARITY TEST — the safety net for CMS-68.
//
// buildVisibilityPredicate() is a SECOND implementation of the read policy that
// canRead() already implements imperatively. The paginated documents list uses
// the predicate; every single-document surface still uses canRead. If the two
// disagree, documents either leak to users who should not see them or vanish
// from users who should.
//
// So rather than asserting hand-written expectations, this test asserts
// AGREEMENT: for every (document, user) pair in the fixture, the set of ids the
// SQL predicate returns must equal the set canRead approves.
//
// A failure here is a policy bug in the predicate. Do not relax the assertion.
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
  users: Record<string, number>;
  documents: number[];
}

/**
 * A fixture exercising every path in the policy at least once, plus documents
 * that no path reaches (so "invisible" is also covered).
 */
async function seed(db: Db): Promise<Fixture> {
  const rid = Math.random().toString(36).slice(2, 8);
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

  const tenantId = num(await db.run(
    "INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')",
    [`Vis ${rid}`, `vis-${rid}`],
  ));

  // --- roles ---------------------------------------------------------------
  const role = async (name: string, slug: string) => num(await db.run(
    "INSERT INTO roles (tenant_id, name, slug, description, is_system) VALUES (?, ?, ?, '', 0)",
    [tenantId, name, slug],
  ));
  const rAdmin    = await role("Tenant Admin", "tenant-admin");
  const rOwner    = await role("Stage Owner", "stage-owner");
  const rViewer   = await role("Viewer", "viewer");
  const rBrandMgr = await role("Brand Manager", "brand-manager");
  const rMedical  = await role("Medical", "medical-advisor");
  const rNobody   = await role("Nobody", "nobody");

  // Content-type access: 'medical' sees both, everyone else promotional only.
  await db.run(
    `UPDATE roles SET content_type_access = 'promotional'
      WHERE tenant_id = ? AND slug IN ('stage-owner','viewer','brand-manager','nobody')`,
    [tenantId],
  );

  // --- users ---------------------------------------------------------------
  const user = async (label: string) => num(await db.run(
    "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', ?, 'active')",
    [tenantId, `${label}-${rid}@vis.test`, label],
  ));
  const grant = async (uid: number, roleId: number, scope: string | null = null) => {
    await db.run(
      "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, ?) RETURNING id",
      [tenantId, uid, roleId, scope],
    );
  };

  const uAdmin     = await user("admin");     await grant(uAdmin, rAdmin);
  const uOwner     = await user("owner");     await grant(uOwner, rOwner);
  const uViewer    = await user("viewer");    await grant(uViewer, rViewer);
  const uCreator   = await user("creator");   await grant(uCreator, rNobody);
  const uActor     = await user("actor");     await grant(uActor, rNobody);
  const uNobody    = await user("nobody");    await grant(uNobody, rNobody);
  const uMedical   = await user("medical");   await grant(uMedical, rMedical);
  const uRoleless  = await user("roleless");
  const uBrandMgr  = await user("brandmgr");  // brand-scoped below

  // --- reference data ------------------------------------------------------
  const otId = num(await db.run(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES (?, 'Promo', ?, 'VIS', 24, 0)",
    [tenantId, `promo-${rid}`],
  ));
  const lcId = num(await db.run(
    "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES (?, ?, 'Std', ?, 1, 1)",
    [tenantId, otId, `std-${rid}`],
  ));
  const stage = async (name: string, order: number, ownerRoleId: number | null) => num(await db.run(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0)`,
    [tenantId, lcId, name, `${name.toLowerCase()}-${rid}`, order, ownerRoleId],
  ));
  const sOwned  = await stage("Owned", 1, rOwner);   // uOwner owns this stage
  const sPlain  = await stage("Plain", 2, null);     // nobody owns it

  // uViewer has an explicit view permission on the Plain stage
  await db.run(
    "INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?, ?, ?, 'view', 1)",
    [tenantId, sPlain, rViewer],
  );

  // CRITICAL for test teeth: a narrowing gate (brand / division / content) can
  // only be observed on a document the user could otherwise REACH. Give the
  // brand manager and the medical role a granting path on both stages, so the
  // brand and content-type scopes actually decide the outcome rather than being
  // masked by "no access anyway". Without this the parity test passes even when
  // a gate is deleted outright — verified by mutation.
  for (const roleId of [rBrandMgr, rMedical]) {
    for (const stageId of [sOwned, sPlain]) {
      await db.run(
        "INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?, ?, ?, 'view', 1)",
        [tenantId, stageId, roleId],
      );
    }
  }

  const brandA = num(await db.run(
    "INSERT INTO brands (tenant_id, name, status, registered_countries) VALUES (?, 'Brand A', 'active', '[]')",
    [tenantId],
  ));
  const brandB = num(await db.run(
    "INSERT INTO brands (tenant_id, name, status, registered_countries) VALUES (?, 'Brand B', 'active', '[]')",
    [tenantId],
  ));
  // uBrandMgr is scoped to Brand A only
  await grant(uBrandMgr, rBrandMgr, JSON.stringify({ brand_ids: [brandA] }));

  const divCommon = num(await db.run(
    "INSERT INTO divisions (tenant_id, name, slug, status) VALUES (?, 'Common', 'common', 'active')",
    [tenantId],
  ));
  const divOnc = num(await db.run(
    "INSERT INTO divisions (tenant_id, name, slug, status) VALUES (?, 'Onc', ?, 'active')",
    [tenantId, `onc-${rid}`],
  ));

  // --- documents -----------------------------------------------------------
  let seq = 0;
  const doc = async (opts: {
    stageId: number;
    createdBy: number;
    brandId?: number | null;
    divisionId?: number | null;
    contentType?: string;
  }) => num(await db.run(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, brand_id, division_id, content_type, created_at, updated_at,
        needs_re_review, expiry_notified_days, is_expired, version_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0, 0, 0, 1)`,
    [
      tenantId, otId, lcId, `VIS-${rid}-${++seq}`, `Doc ${seq}`, opts.stageId,
      opts.createdBy, opts.brandId ?? null, opts.divisionId ?? null,
      opts.contentType ?? "promotional",
    ],
  ));

  const documents: number[] = [];
  // 1: on the owned stage           -> uOwner via stage ownership
  documents.push(await doc({ stageId: sOwned, createdBy: uNobody }));
  // 2: on the plain stage           -> uViewer via stage_permissions
  documents.push(await doc({ stageId: sPlain, createdBy: uNobody }));
  // 3: created by uCreator          -> uCreator via creator path
  documents.push(await doc({ stageId: sPlain, createdBy: uCreator }));
  // 4: Brand A                      -> visible to the brand-scoped manager
  documents.push(await doc({ stageId: sOwned, createdBy: uNobody, brandId: brandA }));
  // 5: Brand B                      -> hidden from the brand-scoped manager
  documents.push(await doc({ stageId: sOwned, createdBy: uNobody, brandId: brandB }));
  // 6: non-promotional              -> hidden from promotional-only roles
  documents.push(await doc({ stageId: sOwned, createdBy: uNobody, contentType: "non_promotional" }));
  // 7: division Onc                 -> exercises division scope
  documents.push(await doc({ stageId: sPlain, createdBy: uNobody, divisionId: divOnc }));
  // 8: NULL division (Common)       -> always division-visible
  documents.push(await doc({ stageId: sPlain, createdBy: uNobody, divisionId: null }));
  // 9: reachable by nobody          -> the "invisible" case
  documents.push(await doc({ stageId: sPlain, createdBy: uAdmin, contentType: "non_promotional" }));

  // uActor performed a transition on document 9 -> lifetime view grant
  const versionId = num(await db.run(
    `INSERT INTO document_versions (tenant_id, document_id, version_number, data_json, created_by, created_at, version_status)
     VALUES (?, ?, 1, '{}', ?, '2026-01-01 00:00:00', 'draft')`,
    [tenantId, documents[8], uAdmin],
  ));
  const transitionId = num(await db.run(
    `INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type)
     VALUES (?, ?, ?, ?, 'Advance', 'forward')`,
    [tenantId, lcId, sOwned, sPlain],
  ));
  await db.run(
    `INSERT INTO document_transitions (tenant_id, document_id, document_version_id, transition_id, from_stage_id, to_stage_id, performed_by, performed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '2026-01-02 00:00:00')`,
    [tenantId, documents[8], versionId, transitionId, sOwned, sPlain, uActor],
  );

  // Division assignments: uViewer is in Onc only. Division scope is only
  // enforced when the tenant flag is on, which a dedicated case below toggles.
  await db.run(
    "INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES (?, ?, ?) RETURNING id",
    [tenantId, uViewer, divOnc],
  );
  void divCommon;

  return {
    tenantId,
    users: {
      admin: uAdmin, owner: uOwner, viewer: uViewer, creator: uCreator,
      actor: uActor, nobody: uNobody, medical: uMedical, roleless: uRoleless,
      brandmgr: uBrandMgr,
    },
    documents,
  };
}

/** Ids canRead() approves — the reference implementation. */
async function idsViaCanRead(db: Db, tenantId: number, userId: number): Promise<number[]> {
  const tdb = getTenantDb(db, tenantId);
  const roleIds = await getUserRoleIds(tdb, userId);
  const rows = await tdb.all<DocumentRow>("SELECT * FROM documents ORDER BY id");
  const out: number[] = [];
  for (const d of rows) {
    if (await canRead(tdb, roleIds, d, userId)) out.push(d.id);
  }
  return out;
}

/** Ids the SQL predicate returns — the implementation under test. */
async function idsViaPredicate(db: Db, tenantId: number, userId: number): Promise<number[]> {
  const tdb = getTenantDb(db, tenantId);
  const roleIds = await getUserRoleIds(tdb, userId);
  const v = await resolveVisibility(tdb, userId, roleIds);
  assert.equal(v.usePredicate, true, "fixture users must all be on the predicate path");
  const { sql, params } = buildVisibilityPredicate(v, "d");
  const rows = await tdb.all<{ id: number }>(
    `SELECT d.id FROM documents d WHERE ${sql} ORDER BY d.id`,
    params,
  );
  return rows.map((r) => r.id);
}

async function assertParity(db: Db, f: Fixture, label: string) {
  for (const [name, userId] of Object.entries(f.users)) {
    const expected = await idsViaCanRead(db, f.tenantId, userId);
    const actual = await idsViaPredicate(db, f.tenantId, userId);
    assert.deepEqual(
      actual, expected,
      `${label}: predicate disagrees with canRead for user "${name}" (${userId}).\n` +
      `  canRead   -> [${expected.join(", ")}]\n` +
      `  predicate -> [${actual.join(", ")}]`,
    );
  }
}

describe("buildVisibilityPredicate agrees with canRead", () => {
  it("matches for every user, division scoping off", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      await assertParity(db, f, "division scope off");
    });
  });

  it("matches for every user, division scoping on", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      await db.run(
        "INSERT INTO tenant_settings (tenant_id, enforce_division_scope) VALUES (?, 1) RETURNING tenant_id",
        [f.tenantId],
      );
      await assertParity(db, f, "division scope on");
    });
  });

  it("matches when a role grants access to both content types", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      await db.run(
        "UPDATE roles SET content_type_access = 'both' WHERE tenant_id = ?",
        [f.tenantId],
      );
      await assertParity(db, f, "content access both");
    });
  });

  it("matches when every role is restricted to non-promotional", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      await db.run(
        "UPDATE roles SET content_type_access = 'non_promotional' WHERE tenant_id = ? AND slug <> 'tenant-admin'",
        [f.tenantId],
      );
      await assertParity(db, f, "content access non_promotional");
    });
  });

  it("matches when a brand scope selects no brands at all", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      await db.run(
        "UPDATE user_roles SET scope_json = ? WHERE tenant_id = ? AND user_id = ?",
        [JSON.stringify({ brand_ids: [] }), f.tenantId, f.users.brandmgr],
      );
      await assertParity(db, f, "empty brand scope");
    });
  });

  it("matches when a document is disabled -- invisible to non-admins, still visible to the tenant admin", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      // documents[0] is on the owned stage -> normally visible to uOwner via
      // stage ownership. Disabling it must remove it from uOwner's view (and
      // the parity check) while leaving the tenant admin unaffected.
      await db.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [f.documents[0]]);
      await assertParity(db, f, "one document disabled");

      const ownerIds = await idsViaCanRead(db, f.tenantId, f.users.owner);
      assert.ok(!ownerIds.includes(f.documents[0]), "disabled document leaked to a non-admin via canRead");

      const adminIds = await idsViaCanRead(db, f.tenantId, f.users.admin);
      assert.ok(adminIds.includes(f.documents[0]), "tenant admin lost visibility into a disabled document");
    });
  });

  it("the predicate is always parenthesised, so tenant injection cannot be bypassed", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await seed(db);
      const tdb = getTenantDb(db, f.tenantId);
      const roleIds = await getUserRoleIds(tdb, f.users.viewer);
      const v = await resolveVisibility(tdb, f.users.viewer, roleIds);
      const { sql } = buildVisibilityPredicate(v, "d");
      assert.ok(sql.startsWith("(") && sql.endsWith(")"), `not wrapped: ${sql}`);

      // The outer parens must actually enclose the WHOLE expression, not just
      // be a leading and a trailing group like "(a) AND (b)". If they don't,
      // tenantDb's appended `AND tenant_id = N` binds to the last operand only
      // and the first branch escapes tenant isolation.
      let depth = 0;
      let enclosesAll = true;
      for (let i = 0; i < sql.length; i++) {
        if (sql[i] === "(") depth++;
        else if (sql[i] === ")") depth--;
        if (depth === 0 && i < sql.length - 1) { enclosesAll = false; break; }
      }
      assert.ok(enclosesAll, `outer parens do not enclose the whole predicate: ${sql}`);
    });
  });
});
