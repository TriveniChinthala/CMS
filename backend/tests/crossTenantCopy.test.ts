import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { db as appRawDb, pool as appPool } from "../src/db/pg/index.js";
import platformDocumentCopyRouter from "../src/routes/platformDocumentCopy.js";
import {
  withInnovationFixture,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  CrossTenantCopyError,
  copyDocumentAcrossTenants,
  listCrossTenantCopies,
  planCrossTenantCopy,
  type ReferenceMap,
} from "../src/services/crossTenantCopy.js";

// ---------------------------------------------------------------------------
// Cross-Tenant Document Copy — Roadmap #100.
//
// The things that would actually hurt if they broke:
//
//   1. THE REMAP. Every metadata value on a document is a foreign key into a
//      tenant-scoped table. If an id crosses unchanged, one company's approved
//      material is filed against another company's brand — silently, and with
//      nothing in the system that could notice afterwards.
//   2. FAILING CLOSED. An unmapped reference must refuse. The tempting
//      alternative — match by name, or drop the value — is worse than not
//      having the feature: a wrong-but-plausible mapping is never reviewed.
//   3. THE GATE. This is the one operation that spans tenants. If a tenant user
//      can reach it, tenant isolation is over.
//   4. THE SOURCE IS READ-ONLY. Copying out of a tenant must leave that tenant
//      byte-identical. A regulated library that mutates when someone else
//      copies from it is not an evidence store.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const TARGET_TENANT = 2;
const SUPER_ADMIN_ID = 900;

interface TargetTenant {
  tenantId: number;
  tdb: TenantDb;
  userId: number;
  objectTypeId: number;
  lifecycleId: number;
  draftStageId: number;
  brandId: number;
  moleculeId: number;
  therapyAreaId: number;
  contentTypeId: number;
  divisionId: number;
  methodId: number;
}

/**
 * A second, fully independent tenant.
 *
 * Built with DIFFERENT ids from tenant 1's for every reference — the identity
 * sequences are global, so tenant 2's brand is never brand 1's id. That is the
 * point: a test where both tenants happened to use the same integers would pass
 * even if the remap did nothing at all.
 *
 * `OVERRIDING SYSTEM VALUE` on the tenant insert for the same reason
 * innovationFixture.ts uses it: it does not advance the identity sequence, so a
 * plain INSERT would be handed id 1 and collide with the fixture's tenant.
 */
async function seedTargetTenant(db: Db): Promise<TargetTenant> {
  await db.run(
    `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
     VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
    [TARGET_TENANT],
  );
  const tdb = getTenantDb(db, TARGET_TENANT);

  const userId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('owner@other.test', 'x', 'Olive Owner', 'active')",
  )).lastInsertRowid);

  const therapyAreaId = Number((await tdb.run(
    "INSERT INTO therapy_areas (name) VALUES ('Respiratory')",
  )).lastInsertRowid);
  const moleculeId = Number((await tdb.run(
    "INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('gammacillin', ?, 'active')",
    [therapyAreaId],
  )).lastInsertRowid);
  const brandId = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id) VALUES ('Gamma', 'active', ?)",
    [moleculeId],
  )).lastInsertRowid);
  const divisionId = Number((await tdb.run(
    "INSERT INTO divisions (name, slug) VALUES ('Respiratory Division', 'resp')",
  )).lastInsertRowid);
  const contentTypeId = Number((await tdb.run(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
     VALUES ('brochure', 'Brochure', 'Material', 2, 1, 1)`,
  )).lastInsertRowid);
  const methodId = Number((await tdb.run(
    "INSERT INTO methods_of_delivery (name, slug) VALUES ('Email', 'email')",
  )).lastInsertRowid);
  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('IN', 'India', 1)",
  );
  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('GB', 'United Kingdom', 0)",
  );

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'OTH', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);
  const draftStageId = Number((await tdb.run(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Draft', 'draft', 0)",
    [lifecycleId],
  )).lastInsertRowid);

  // The same field SLUGS as the source object type below — slug is the only
  // identifier a field has that is stable across tenants. `legacy-note` is
  // deliberately absent so the dropped-field path is exercised.
  await defineFields(tdb, objectTypeId);

  return {
    tenantId: TARGET_TENANT, tdb, userId, objectTypeId, lifecycleId, draftStageId,
    brandId, moleculeId, therapyAreaId, contentTypeId, divisionId, methodId,
  };
}

async function defineFields(tdb: TenantDb, objectTypeId: number): Promise<void> {
  const field = async (slug: string, name: string, type: string, order: number) =>
    tdb.run(
      `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [objectTypeId, name, slug, type, order],
    );
  await field("brand", "Brand", "brand_picker", 1);
  await field("molecule", "Molecule", "molecule_picker", 2);
  await field("therapy-area", "Therapy Area", "therapy_area_picker", 3);
  await field("countries", "Countries", "country_multi_picker", 4);
  await field("key-message", "Key Message", "text", 5);
}

/** Tenant 1's object type gains the same fields plus one the target lacks. */
async function defineSourceFields(ctx: InnovationFixture & { tdb: TenantDb }): Promise<void> {
  await defineFields(ctx.tdb, ctx.objectTypeId);
  await ctx.tdb.run(
    `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index)
     VALUES (?, 'Legacy Note', 'legacy-note', 'text', 0, 9)`,
    [ctx.objectTypeId],
  );
}

/** A realistic source document: denorm columns, data_json, method of delivery. */
async function seedSource(
  ctx: InnovationFixture & { tdb: TenantDb },
  overrides: Record<string, unknown> = {},
): Promise<{ documentId: number; methodId: number; data: Record<string, unknown> }> {
  const documentId = await makeDocument(ctx.tdb, ctx, {
    title: "Alpha Launch Brochure",
    stageId: ctx.stages.approved,
    createdBy: ctx.users.author,
    brandId: ctx.brands.alpha,
    moleculeId: ctx.molecules.alpha,
    therapyAreaId: ctx.therapyAreas.cardio,
    documentTypeId: ctx.contentTypes.brochure,
    targetCountry: "IN",
    contentType: "promotional",
    approvedAt: "2026-02-01 09:00:00",
  });

  const divisionId = Number((await ctx.tdb.run(
    "INSERT INTO divisions (name, slug) VALUES ('Cardio Division', 'cardio')",
  )).lastInsertRowid);
  await ctx.tdb.run("UPDATE documents SET division_id = ? WHERE id = ?", [divisionId, documentId]);

  const methodId = Number((await ctx.tdb.run(
    "INSERT INTO methods_of_delivery (name, slug) VALUES ('Print', 'print')",
  )).lastInsertRowid);
  await ctx.tdb.run(
    "INSERT INTO document_methods_of_delivery (document_id, method_id) VALUES (?, ?)",
    [documentId, methodId],
  );

  const data: Record<string, unknown> = {
    brand: ctx.brands.alpha,
    molecule: ctx.molecules.alpha,
    "therapy-area": ctx.therapyAreas.cardio,
    countries: ["IN", "GB"],
    "key-message": "Once-daily dosing",
    "legacy-note": "kept only in the source tenant",
    ...overrides,
  };
  const doc = await ctx.tdb.get<{ current_version_id: number }>(
    "SELECT current_version_id FROM documents WHERE id = ?", [documentId],
  );
  await ctx.tdb.run(
    "UPDATE document_versions SET data_json = ? WHERE id = ?",
    [JSON.stringify(data), doc!.current_version_id],
  );

  return { documentId, methodId, data };
}

/** A complete, correct mapping from the fixture tenant into the target. */
function fullMapping(
  ctx: InnovationFixture,
  target: TargetTenant,
  sourceDivisionId: number,
  sourceMethodId: number,
): ReferenceMap {
  return {
    object_type: { [String(ctx.objectTypeId)]: target.objectTypeId },
    content_taxonomy: { [String(ctx.contentTypes.brochure)]: target.contentTypeId },
    division: { [String(sourceDivisionId)]: target.divisionId },
    brand: { [String(ctx.brands.alpha)]: target.brandId },
    molecule: { [String(ctx.molecules.alpha)]: target.moleculeId },
    therapy_area: { [String(ctx.therapyAreas.cardio)]: target.therapyAreaId },
    country: { IN: "IN", GB: "GB" },
    method_of_delivery: { [String(sourceMethodId)]: target.methodId },
  };
}

async function sourceDivisionOf(tdb: TenantDb, documentId: number): Promise<number> {
  const row = await tdb.get<{ division_id: number }>(
    "SELECT division_id FROM documents WHERE id = ?", [documentId],
  );
  return row!.division_id;
}

// ---------------------------------------------------------------------------
describe("cross-tenant copy — the plan", () => {
  it("names every tenant-scoped reference the source carries, with its source label", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const { documentId } = await seedSource(ctx);

      const plan = await planCrossTenantCopy(ctx.db, TENANT_ID, documentId);

      assert.equal(plan.sourceDocumentId, documentId);
      assert.equal(plan.sourceContentType, "promotional");

      const byKind = new Map(
        plan.requiredReferences.map((r) => [`${r.kind}:${r.sourceValue}`, r]),
      );
      // The object type is always required — it IS the document's shape.
      assert.ok(byKind.has(`object_type:${ctx.objectTypeId}`));
      assert.ok(byKind.has(`brand:${ctx.brands.alpha}`));
      assert.ok(byKind.has(`molecule:${ctx.molecules.alpha}`));
      assert.ok(byKind.has(`therapy_area:${ctx.therapyAreas.cardio}`));
      assert.ok(byKind.has(`content_taxonomy:${ctx.contentTypes.brochure}`));
      assert.ok(byKind.has("country:IN"));
      assert.ok(byKind.has("country:GB"));

      // Labels come from the SOURCE tenant so the operator can read the form.
      assert.equal(byKind.get(`brand:${ctx.brands.alpha}`)!.sourceLabel, "Alpha");
      assert.equal(byKind.get(`molecule:${ctx.molecules.alpha}`)!.sourceLabel, "alphacillin");
      assert.equal(byKind.get("country:IN")!.sourceLabel, "India");

      // Plain fields carry no reference and are listed as portable.
      assert.ok(plan.portableFields.includes("key-message"));
      assert.ok(plan.portableFields.includes("legacy-note"));
      assert.ok(!plan.portableFields.includes("brand"));
    });
  });

  it("finds a reference that lives ONLY in data_json, not in a denorm column", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      // An indication_picker value: deriveDenormCols has no case for it, so it
      // reaches `documents` nowhere. Scanning only the denorm columns — the
      // obvious shortcut — would carry this id into the target tenant untouched.
      await ctx.tdb.run(
        `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index)
         VALUES (?, 'Indications', 'indications', 'indication_picker', 0, 6)`,
        [ctx.objectTypeId],
      );
      const indicationId = Number((await ctx.tdb.run(
        "INSERT INTO indications (molecule_id, code, label) VALUES (?, 'HTN', 'Hypertension')",
        [ctx.molecules.alpha],
      )).lastInsertRowid);
      const { documentId } = await seedSource(ctx, { indications: [indicationId] });

      const plan = await planCrossTenantCopy(ctx.db, TENANT_ID, documentId);
      const found = plan.requiredReferences.find(
        (r) => r.kind === "indication" && r.sourceValue === String(indicationId),
      );
      assert.ok(found, "indication_picker value must be discovered");
      assert.equal(found!.sourceLabel, "Hypertension");
      assert.deepEqual(found!.origins, ["field: indications"]);
    });
  });

  it("refuses to plan a document that does not exist in the named tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => planCrossTenantCopy(ctx.db, TENANT_ID, 999_999),
        (e: unknown) => e instanceof CrossTenantCopyError && e.code === "source_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("cross-tenant copy — the copy lands correctly remapped", () => {
  it("creates the document in the TARGET tenant with every reference remapped", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const result = await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });

      assert.equal(result.targetTenantId, target.tenantId);

      // It is in tenant 2 — read through tenant 2's wrapper, which is the only
      // way that proves it rather than assuming it.
      const copy = await target.tdb.get<{
        id: number; tenant_id: number; title: string; object_type_id: number;
        document_type_id: number | null; division_id: number | null;
        brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null;
        content_type: string; created_by: number; approved_at: string | null;
        parent_document_id: number | null; document_number: string;
      }>("SELECT * FROM documents WHERE id = ?", [result.targetDocumentId]);
      assert.ok(copy, "the copy must be readable through the target tenant's wrapper");
      assert.equal(copy!.tenant_id, target.tenantId);
      assert.equal(copy!.title, "Alpha Launch Brochure");

      // THE WHOLE POINT: target ids, not source ids.
      assert.equal(copy!.object_type_id, target.objectTypeId);
      assert.equal(copy!.document_type_id, target.contentTypeId);
      assert.equal(copy!.division_id, target.divisionId);
      assert.equal(copy!.brand_id, target.brandId);
      assert.equal(copy!.molecule_id, target.moleculeId);
      assert.equal(copy!.therapy_area_id, target.therapyAreaId);
      // And explicitly NOT the source's.
      assert.notEqual(copy!.brand_id, ctx.brands.alpha);
      assert.notEqual(copy!.object_type_id, ctx.objectTypeId);

      // content_type is a fixed vocabulary in every tenant — it carries over.
      assert.equal(copy!.content_type, "promotional");

      // A copy is a new document in a library that never reviewed it: it must
      // not inherit approval, and it must not join a version family.
      assert.equal(copy!.approved_at, null);
      assert.equal(copy!.parent_document_id, null);
      assert.equal(copy!.created_by, target.userId);
      // The target tenant's own numbering series, not the source's.
      assert.ok(copy!.document_number.startsWith("OTH-"), copy!.document_number);

      // data_json: picker values remapped, plain text carried, shape preserved.
      const version = await target.tdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?", [result.targetVersionId],
      );
      const data = JSON.parse(version!.data_json) as Record<string, unknown>;
      assert.equal(data.brand, target.brandId);
      assert.equal(data.molecule, target.moleculeId);
      assert.equal(data["therapy-area"], target.therapyAreaId);
      assert.equal(data["key-message"], "Once-daily dosing");
      assert.deepEqual(data.countries, ["IND", "GBR"]); // M13 — createDocument stores canonical codes
      // A multi picker stays an array and a scalar picker stays scalar —
      // deriveDenormCols and the form renderer both read the shape.
      assert.ok(Array.isArray(data.countries));
      assert.ok(!Array.isArray(data.brand));

      // The method of delivery link is remapped row by row.
      const mods = await target.tdb.all<{ method_id: number }>(
        "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?",
        [result.targetDocumentId],
      );
      assert.deepEqual(mods.map((m) => m.method_id), [target.methodId]);
    });
  });

  it("drops — and reports — a field the target object type does not define", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const result = await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });

      // `legacy-note` exists on tenant 1's object type and not on tenant 2's.
      assert.deepEqual(result.droppedFields, ["legacy-note"]);
      const version = await target.tdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?", [result.targetVersionId],
      );
      const data = JSON.parse(version!.data_json) as Record<string, unknown>;
      assert.equal("legacy-note" in data, false);

      // Reported, not silent: the log row carries it too.
      const [logged] = await listCrossTenantCopies(ctx.db, {});
      assert.deepEqual(logged!.dropped_fields, ["legacy-note"]);
    });
  });

  it("writes a platform log row naming both sides and the mapping used", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);
      const mapping = fullMapping(ctx, target, sourceDivision, methodId);

      const result = await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: mapping,
      });

      const rows = await listCrossTenantCopies(ctx.db, {});
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row.id, result.copyLogId);
      assert.equal(row.source_tenant_id, TENANT_ID);
      assert.equal(row.target_tenant_id, target.tenantId);
      assert.equal(row.target_document_id, result.targetDocumentId);
      assert.equal(row.performed_by, SUPER_ADMIN_ID);
      assert.equal(row.source_tenant_name, "Hetero");
      assert.equal(row.target_tenant_name, "Other Pharma");
      // Both numbers are denormalised so the log stays readable if either
      // document is later deleted.
      assert.ok(row.source_document_number?.startsWith("HET-"));
      assert.ok(row.target_document_number?.startsWith("OTH-"));

      // The mapping is stored, because it is the only durable answer to "why
      // is this filed under that brand" — it cannot be recomputed later.
      const stored = await ctx.db.get<{ mapping_json: Record<string, unknown> }>(
        "SELECT mapping_json FROM cross_tenant_document_copies WHERE id = $1", [row.id],
      );
      const storedMap = stored!.mapping_json as Record<string, Record<string, number>>;
      assert.equal(storedMap.brand![String(ctx.brands.alpha)], target.brandId);
      assert.equal(storedMap.object_type![String(ctx.objectTypeId)], target.objectTypeId);
    });
  });
});

// ---------------------------------------------------------------------------
describe("cross-tenant copy — an unmapped reference fails cleanly", () => {
  it("refuses, naming every missing mapping at once, and creates nothing", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const partial = fullMapping(ctx, target, sourceDivision, methodId);
      delete partial.brand;
      delete partial.molecule;

      const before = await target.tdb.all<{ id: number }>("SELECT id FROM documents");

      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: target.tenantId,
          targetCreatedBy: target.userId,
          performedBy: SUPER_ADMIN_ID,
          references: partial,
        }),
        (e: unknown) => {
          if (!(e instanceof CrossTenantCopyError)) return false;
          if (e.code !== "unmapped_reference") return false;
          const kinds = (e.details?.unmapped ?? []).map((u) => u.kind).sort();
          // BOTH are reported, not just the first: an operator fixing one
          // mapping per round-trip is a worse experience than one list.
          assert.deepEqual(kinds, ["brand", "molecule"]);
          // And each carries the source label, so the message is actionable.
          const brand = e.details!.unmapped!.find((u) => u.kind === "brand")!;
          assert.equal(brand.sourceLabel, "Alpha");
          assert.ok(brand.origins.length > 0);
          return true;
        },
      );

      // Nothing was created. The refusal happens before createDocument, so
      // there is no half-built document to clean up.
      const after = await target.tdb.all<{ id: number }>("SELECT id FROM documents");
      assert.equal(after.length, before.length);
      const logs = await listCrossTenantCopies(ctx.db, {});
      assert.equal(logs.length, 0);
    });
  });

  it("never name-matches: an identically-named brand in the target is not a mapping", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      // Tenant 2 now has a brand called "Alpha" too. Two companies using the
      // same trade name is not evidence they are the same product, and the
      // copy must still demand an explicit mapping.
      await target.tdb.run(
        "INSERT INTO brands (name, status, molecule_id) VALUES ('Alpha', 'active', ?)",
        [target.moleculeId],
      );
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);
      const partial = fullMapping(ctx, target, sourceDivision, methodId);
      delete partial.brand;

      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: target.tenantId,
          targetCreatedBy: target.userId,
          performedBy: SUPER_ADMIN_ID,
          references: partial,
        }),
        (e: unknown) => e instanceof CrossTenantCopyError && e.code === "unmapped_reference",
      );
    });
  });

  it("refuses a mapping whose TARGET value does not exist in the target tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const wrong = fullMapping(ctx, target, sourceDivision, methodId);
      // Point the brand mapping at the SOURCE tenant's brand id — the exact
      // mistake an operator makes when they copy the wrong column. Without the
      // target-side existence check the mapping would merely have moved the
      // guessing from the system to the human.
      wrong.brand = { [String(ctx.brands.alpha)]: ctx.brands.alpha };

      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: target.tenantId,
          targetCreatedBy: target.userId,
          performedBy: SUPER_ADMIN_ID,
          references: wrong,
        }),
        (e: unknown) =>
          e instanceof CrossTenantCopyError
          && e.code === "invalid_target_reference"
          && (e.details?.invalidTargets ?? []).some((d) => d.kind === "brand"),
      );
    });
  });

  it("refuses a target owner who belongs to the source tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: target.tenantId,
          // A real, active user — in the WRONG tenant.
          targetCreatedBy: ctx.users.author,
          performedBy: SUPER_ADMIN_ID,
          references: fullMapping(ctx, target, sourceDivision, methodId),
        }),
        (e: unknown) => e instanceof CrossTenantCopyError && e.code === "target_user_not_found",
      );
    });
  });

  it("refuses a same-tenant copy, which belongs to the #21 feature", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const { documentId } = await seedSource(ctx);
      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: TENANT_ID,
          targetCreatedBy: ctx.users.author,
          performedBy: SUPER_ADMIN_ID,
          references: {},
        }),
        (e: unknown) => e instanceof CrossTenantCopyError && e.code === "same_tenant",
      );
    });
  });

  it("refuses a tenant that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const { documentId } = await seedSource(ctx);
      await assert.rejects(
        () => copyDocumentAcrossTenants(ctx.db, {
          sourceTenantId: TENANT_ID,
          sourceDocumentId: documentId,
          targetTenantId: 987_654,
          targetCreatedBy: 1,
          performedBy: SUPER_ADMIN_ID,
          references: {},
        }),
        (e: unknown) => e instanceof CrossTenantCopyError && e.code === "invalid_tenant",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("cross-tenant copy — the source is never mutated", () => {
  it("leaves the source document, its version and its links byte-identical", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const snapshot = async () => ({
        doc: await ctx.tdb.get<Record<string, unknown>>(
          "SELECT * FROM documents WHERE id = ?", [documentId],
        ),
        versions: await ctx.tdb.all<Record<string, unknown>>(
          "SELECT * FROM document_versions WHERE document_id = ? ORDER BY id", [documentId],
        ),
        mods: await ctx.tdb.all<Record<string, unknown>>(
          "SELECT * FROM document_methods_of_delivery WHERE document_id = ? ORDER BY method_id",
          [documentId],
        ),
        docCount: await ctx.tdb.all<{ id: number }>("SELECT id FROM documents ORDER BY id"),
      });

      const before = await snapshot();
      await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });
      const after = await snapshot();

      assert.deepEqual(after.doc, before.doc);
      assert.deepEqual(after.versions, before.versions);
      assert.deepEqual(after.mods, before.mods);
      // Nothing new appeared in the source tenant either — in particular no
      // content_reuse_metrics row, which is the same-tenant feature's record
      // and would be a lie about this tenant's own reuse rate.
      assert.deepEqual(after.docCount, before.docCount);
      const reuse = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM content_reuse_metrics WHERE source_document_id = ?", [documentId],
      );
      assert.equal(reuse.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
describe("cross-tenant copy — tenant isolation of everything else", () => {
  it("a tenant's ordinary wrapper still cannot see the other tenant's copy", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const result = await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });

      // The copy exists, but not for tenant 1 — the wrapper's injected
      // predicate is unchanged by this feature, which is the point: the
      // exception lives in ONE service reached only by a super admin, not in
      // the isolation mechanism itself.
      const fromSource = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM documents WHERE id = ?", [result.targetDocumentId],
      );
      assert.equal(fromSource, undefined);

      // And symmetrically, tenant 2 cannot see the original.
      const fromTarget = await target.tdb.get<{ id: number }>(
        "SELECT id FROM documents WHERE id = ?", [documentId],
      );
      assert.equal(fromTarget, undefined);
    });
  });

  it("the copy is scoped to the target tenant's reference data, not the source's", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      const result = await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });

      // Join the copy to brands THROUGH the target wrapper: if the copy
      // carried a source brand id, this resolves to nothing.
      const joined = await target.tdb.get<{ brand_name: string }>(
        `SELECT (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name
           FROM documents d WHERE d.id = ?`,
        [result.targetDocumentId],
      );
      assert.equal(joined!.brand_name, "Gamma");
    });
  });

  it("history can be filtered to one side without leaking the other's rows", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);
      await copyDocumentAcrossTenants(ctx.db, {
        sourceTenantId: TENANT_ID,
        sourceDocumentId: documentId,
        targetTenantId: target.tenantId,
        targetCreatedBy: target.userId,
        performedBy: SUPER_ADMIN_ID,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });

      assert.equal((await listCrossTenantCopies(ctx.db, { sourceTenantId: TENANT_ID })).length, 1);
      assert.equal((await listCrossTenantCopies(ctx.db, { targetTenantId: TENANT_ID })).length, 0);
      assert.equal((await listCrossTenantCopies(ctx.db, { targetTenantId: target.tenantId })).length, 1);
    });
  });
});

// ---------------------------------------------------------------------------
// The gate.
//
// Dispatched as REAL HTTP against the REAL router, not by calling the service
// directly — because the service deliberately takes both tenant ids as
// arguments and has no session concept at all. The only thing standing between
// a tenant user and a cross-tenant copy is requireSuperAdmin on this router, so
// that is the thing worth testing, and re-issuing the service call would pass
// even if the router lost its gate tomorrow.
//
// Harness matches tests/contentSubtypeAdmin.test.ts: the shipping router,
// mounted as routes/index.ts mounts it, with the session supplied directly.
// ---------------------------------------------------------------------------
describe("cross-tenant copy — only a super admin may call it", () => {
  let server: http.Server;
  let baseUrl: string;
  /** Mutated per test; the harness middleware reads it on every request. */
  let session: Record<string, unknown>;

  before(async () => {
    await ensurePgMigrations(pool);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = {
        ...session,
        destroy: (cb: () => void) => cb(),
      };
      (req as unknown as { log: unknown }).log = {
        info() {}, warn() {}, error() {}, debug() {},
      };
      next();
    });
    app.use("/api/platform", platformDocumentCopyRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function post(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api/platform/cross-tenant-copy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {} };
  }

  async function get(path: string): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api/platform${path}`);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {} };
  }

  it("refuses an ordinary tenant user — on every route, not just the write", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      // The most privileged person inside tenant 1 — a tenant admin — is still
      // not a super admin, and the copy is a PLATFORM operation.
      session = { userType: "user", userId: ctx.users.admin, tenantId: TENANT_ID };

      const write = await post({
        source_tenant_id: TENANT_ID,
        source_document_id: documentId,
        target_tenant_id: target.tenantId,
        target_created_by: target.userId,
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });
      assert.equal(write.status, 401);
      assert.equal(write.json.error, "unauthenticated");

      // The read routes are gated too: the plan enumerates a tenant's brands
      // and molecules by name, and the source picker lists its whole library.
      assert.equal((await get("/cross-tenant-copy/plan?source_tenant_id=1&source_document_id=1")).status, 401);
      assert.equal((await get(`/tenants/${TENANT_ID}/copyable-documents`)).status, 401);
      assert.equal((await get("/cross-tenant-copy/history")).status, 401);

      // And nothing was created in the target tenant.
      const docs = await target.tdb.all<{ id: number }>("SELECT id FROM documents");
      assert.equal(docs.length, 0);
    });
  });

  it("refuses an unauthenticated caller and a stale admin session alike", async () => {
    await withInnovationFixture(pool, appDb, async () => {
      session = {};
      assert.equal((await post({})).status, 401);

      // userType="admin" with an adminId that no longer has a super_admins row
      // — the session-revoked path. Claiming to be a super admin is not being
      // one; requireSuperAdmin re-reads the row on every request.
      session = { userType: "admin", adminId: 4242 };
      const revoked = await post({});
      assert.equal(revoked.status, 401);
      assert.equal(revoked.json.error, "session_revoked");
    });
  });

  it("lets a real super admin through, and the copy lands in the target tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);

      // super_admins is a PLATFORM table — no tenant_id — so it is written
      // through the raw Db, never a TenantDb.
      const adminId = Number((await appRawDb.run(
        "INSERT INTO super_admins (email, password_hash, name) VALUES ('sa@platform.test', 'x', 'Sam Super')",
      )).lastInsertRowid);
      session = { userType: "admin", adminId };

      const plan = await get(
        `/cross-tenant-copy/plan?source_tenant_id=${TENANT_ID}&source_document_id=${documentId}`,
      );
      assert.equal(plan.status, 200);
      assert.ok(Array.isArray(plan.json.requiredReferences));

      const res = await post({
        source_tenant_id: TENANT_ID,
        source_document_id: documentId,
        target_tenant_id: target.tenantId,
        target_created_by: target.userId,
        title: "Gamma Launch Brochure",
        references: fullMapping(ctx, target, sourceDivision, methodId),
      });
      assert.equal(res.status, 201);

      const copy = await target.tdb.get<{ title: string; brand_id: number }>(
        "SELECT title, brand_id FROM documents WHERE id = ?",
        [res.json.targetDocumentId as number],
      );
      assert.equal(copy!.title, "Gamma Launch Brochure");
      assert.equal(copy!.brand_id, target.brandId);

      // The history route now answers, through the same gate.
      const history = await get("/cross-tenant-copy/history");
      assert.equal(history.status, 200);
      assert.equal((history.json.copies as unknown[]).length, 1);

      await appRawDb.run("DELETE FROM super_admins WHERE id = ?", [adminId]);
    });
  });

  it("returns 422 with the full missing list when the mapping is incomplete", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await defineSourceFields(ctx);
      const target = await seedTargetTenant(ctx.db);
      const { documentId, methodId } = await seedSource(ctx);
      const sourceDivision = await sourceDivisionOf(ctx.tdb, documentId);
      const adminId = Number((await appRawDb.run(
        "INSERT INTO super_admins (email, password_hash, name) VALUES ('sa2@platform.test', 'x', 'Sam Super')",
      )).lastInsertRowid);
      session = { userType: "admin", adminId };

      const partial = fullMapping(ctx, target, sourceDivision, methodId);
      delete partial.brand;

      const res = await post({
        source_tenant_id: TENANT_ID,
        source_document_id: documentId,
        target_tenant_id: target.tenantId,
        target_created_by: target.userId,
        references: partial,
      });
      // 422, not 400: the request is well-formed and the intent is clear — it
      // is the mapping that is incomplete, and the body says exactly what to fix.
      assert.equal(res.status, 422);
      assert.equal(res.json.error, "unmapped_reference");
      const details = res.json.details as { unmapped: Array<{ kind: string }> };
      assert.ok(details.unmapped.some((u) => u.kind === "brand"));

      await appRawDb.run("DELETE FROM super_admins WHERE id = ?", [adminId]);
    });
  });
});
