import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  exportSolutionTemplate,
  importSolutionTemplate,
  type TemplateTxRunner,
} from "../src/services/solutionTemplate.js";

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

const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

function bindDb(db: Db): TemplateTxRunner {
  return async (fn) => fn(db);
}

async function newTenant(db: Db, tag: string) {
  const rid = Math.random().toString(36).slice(2, 8);
  const tenantId = num(await db.run(
    "INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')",
    [`Tpl ${tag} ${rid}`, `tpl-${tag}-${rid}`],
  ));
  return { tenantId, rid };
}

describe("solution template tenant-to-tenant copy", () => {
  it("copies structure and catalog with remapped foreign keys", async () => {
    await withRollback(pool, async (_c, db) => {
      const src = await newTenant(db, "src");
      const dst = await newTenant(db, "dst");

      const otId = num(await db.run(
        `INSERT INTO object_types (tenant_id, name, slug, id_prefix, sequence_counter, content_type_flag)
         VALUES (?, 'Promotional Material', 'promotional-material', 'PM', 42, 'promotional')`,
        [src.tenantId],
      ));
      await db.run(
        `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, category, display_order, is_active, is_standard, content_type_flag)
         VALUES (?, 'leave_behind', 'Leave Behind', 'Material', 10, 1, 0, 'promotional')`,
        [src.tenantId],
      );
      const parentTa = num(await db.run(
        "INSERT INTO therapy_areas (tenant_id, name, status) VALUES (?, 'Immunology', 'active')",
        [src.tenantId],
      ));
      num(await db.run(
        "INSERT INTO therapy_areas (tenant_id, name, parent_id, status) VALUES (?, 'Rheumatology', ?, 'active')",
        [src.tenantId, parentTa],
      ));
      const molId = num(await db.run(
        `INSERT INTO molecules (tenant_id, inn_name, therapy_area_id, strengths, parent_molecule_ids, status)
         VALUES (?, 'examplumab', ?, '["50 mg"]', '[]', 'active')`,
        [src.tenantId, parentTa],
      ));
      const brandId = num(await db.run(
        `INSERT INTO brands (tenant_id, name, molecule_id, status, registered_countries)
         VALUES (?, 'Examplumab', ?, 'active', '["IN"]')`,
        [src.tenantId, molId],
      ));
      await db.run(
        `INSERT INTO skus (tenant_id, brand_id, code, label, strength, pack_size, dosage_form, is_active)
         VALUES (?, ?, 'EXA-50-10T', 'Examplumab 50 mg', '50 mg', '10', 'Tablet', 1)`,
        [src.tenantId, brandId],
      );
      const buId = num(await db.run(
        "INSERT INTO business_units (tenant_id, name, slug, status) VALUES (?, 'Oncology Business', 'oncology-business', 'active')",
        [src.tenantId],
      ));
      const divId = num(await db.run(
        "INSERT INTO divisions (tenant_id, name, slug, status, business_unit_id) VALUES (?, 'Oncology', 'oncology', 'active', ?)",
        [src.tenantId, buId],
      ));
      await db.run(
        "INSERT INTO division_brands (tenant_id, division_id, brand_id) VALUES (?, ?, ?)",
        [src.tenantId, divId, brandId],
      );

      const tpl = await exportSolutionTemplate(db, src.tenantId, "src", true);
      assert.equal(tpl.include_data, true);
      assert.ok((tpl.structure.object_types?.length ?? 0) >= 1);
      assert.ok((tpl.data?.brands?.length ?? 0) >= 1);
      assert.ok((tpl.data?.division_brands?.length ?? 0) >= 1);
      // Source ids must not appear as live ids in the payload rows.
      assert.equal("id" in (tpl.data?.brands?.[0]?.row ?? {}), false);

      const result = await importSolutionTemplate(db, dst.tenantId, tpl, { runTx: bindDb(db) });
      assert.ok(result.inserted.object_types >= 1);
      assert.ok(result.inserted.brands >= 1);
      assert.ok(result.inserted.skus >= 1);
      assert.ok(result.inserted.division_brands >= 1);
      assert.equal(result.skipped.brands ?? 0, 0);

      const dstBrand = await db.get<{ molecule_id: number | null; name: string }>(
        "SELECT name, molecule_id FROM brands WHERE tenant_id = ? AND name = ?",
        [dst.tenantId, "Examplumab"],
      );
      const dstMol = await db.get<{ id: number; therapy_area_id: number | null }>(
        "SELECT id, therapy_area_id FROM molecules WHERE tenant_id = ? AND inn_name = ?",
        [dst.tenantId, "examplumab"],
      );
      assert.ok(dstBrand && dstMol);
      assert.equal(Number(dstBrand.molecule_id), Number(dstMol.id));
      assert.notEqual(Number(dstMol.id), molId);

      const dstChild = await db.get<{ parent_id: number | null }>(
        "SELECT parent_id FROM therapy_areas WHERE tenant_id = ? AND name = ?",
        [dst.tenantId, "Rheumatology"],
      );
      const dstParent = await db.get<{ id: number }>(
        "SELECT id FROM therapy_areas WHERE tenant_id = ? AND name = ?",
        [dst.tenantId, "Immunology"],
      );
      assert.equal(Number(dstChild?.parent_id), Number(dstParent?.id));

      const dstOt = await db.get<{ sequence_counter: number }>(
        "SELECT sequence_counter FROM object_types WHERE tenant_id = ? AND slug = ?",
        [dst.tenantId, "promotional-material"],
      );
      assert.equal(Number(dstOt?.sequence_counter ?? -1), 0);

      const links = await db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM division_brands db
          JOIN divisions d ON d.id = db.division_id
          JOIN brands b ON b.id = db.brand_id
         WHERE d.tenant_id = ? AND d.slug = 'oncology' AND b.name = 'Examplumab'`,
        [dst.tenantId],
      );
      assert.equal(Number(links?.n ?? 0), 1);

      void otId;
    });
  });

  it("carries CRM Email states and workflows: states by slug, stage mappings remapped, imported inactive", async () => {
    await withRollback(pool, async (_c, db) => {
      const src = await newTenant(db, "crmsrc");
      const dst = await newTenant(db, "crmdst");

      const roleId = num(await db.run(
        "INSERT INTO roles (tenant_id, name, slug) VALUES (?, 'Medical Approver', 'medical-approver')",
        [src.tenantId],
      ));
      const stateId = num(await db.run(
        "INSERT INTO crm_email_states (tenant_id, name, slug, color, sort_order) VALUES (?, 'Medical Review', 'medical-review', '#0284C7', 1)",
        [src.tenantId],
      ));
      const lcId = num(await db.run(
        "INSERT INTO lifecycles (tenant_id, object_type_id, applies_to, name, slug, version, is_active) VALUES (?, NULL, 'crm_email', 'CRM Email MLR flow', 'crm-email-mlr-flow', 1, 1)",
        [src.tenantId],
      ));
      const medStage = num(await db.run(
        "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id, crm_email_state_id) VALUES (?, ?, 'Medical review', 'medical-review', 0, ?, ?)",
        [src.tenantId, lcId, roleId, stateId],
      ));
      const finStage = num(await db.run(
        "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, ?, 'Final approval', 'final-approval', 1, ?)",
        [src.tenantId, lcId, roleId],
      ));
      await db.run(
        "INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type) VALUES (?, ?, ?, ?, 'Forward', 'forward')",
        [src.tenantId, lcId, medStage, finStage],
      );

      const tpl = await exportSolutionTemplate(db, src.tenantId, "crm-src", false);
      assert.ok(tpl.structure.crm_email_states?.length === 1, "the states travel");
      await importSolutionTemplate(db, dst.tenantId, tpl, { runTx: bindDb(db) });

      const state = (await db.get(
        "SELECT id, name, color FROM crm_email_states WHERE tenant_id = ? AND slug = 'medical-review'",
        [dst.tenantId],
      )) as { id: number; name: string; color: string } | undefined;
      assert.ok(state, "the state imported by slug");
      assert.equal(state!.color, "#0284C7");

      const lc = (await db.get(
        "SELECT id, applies_to, object_type_id, is_active FROM lifecycles WHERE tenant_id = ? AND slug = 'crm-email-mlr-flow'",
        [dst.tenantId],
      )) as { id: number; applies_to: string; object_type_id: number | null; is_active: number } | undefined;
      assert.ok(lc, "the CRM workflow imported");
      assert.equal(lc!.applies_to, "crm_email");
      assert.equal(lc!.object_type_id, null);
      assert.equal(Number(lc!.is_active), 0, "imported inactive: activation re-validates on the target tenant");

      const stage = (await db.get(
        "SELECT crm_email_state_id FROM stages WHERE tenant_id = ? AND lifecycle_id = ? AND slug = 'medical-review'",
        [dst.tenantId, lc!.id],
      )) as { crm_email_state_id: number | null } | undefined;
      assert.equal(Number(stage!.crm_email_state_id), state!.id, "the stage points at the TARGET tenant's state");

      const transitions = (await db.all(
        "SELECT action_type FROM transitions WHERE tenant_id = ? AND lifecycle_id = ?",
        [dst.tenantId, lc!.id],
      )) as Array<{ action_type: string }>;
      assert.equal(transitions.length, 1);
    });
  });

  it("reuses natural keys instead of duplicating on a second import", async () => {
    await withRollback(pool, async (_c, db) => {
      const src = await newTenant(db, "src2");
      const dst = await newTenant(db, "dst2");
      await db.run(
        "INSERT INTO roles (tenant_id, name, slug, description, is_system) VALUES (?, 'Reviewer', 'medical-reviewer', '', 0)",
        [src.tenantId],
      );
      const tpl = await exportSolutionTemplate(db, src.tenantId, "src2", false);
      const first = await importSolutionTemplate(db, dst.tenantId, tpl, { runTx: bindDb(db) });
      const second = await importSolutionTemplate(db, dst.tenantId, tpl, { runTx: bindDb(db) });
      assert.ok((first.inserted.roles ?? 0) >= 1);
      assert.equal(second.inserted.roles ?? 0, 0);
      assert.ok((second.reused.roles ?? 0) >= 1);
      const count = await db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM roles WHERE tenant_id = ? AND slug = 'medical-reviewer'",
        [dst.tenantId],
      );
      assert.equal(Number(count?.n ?? 0), 1);
    });
  });
});
