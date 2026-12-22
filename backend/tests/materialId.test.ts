// ---------------------------------------------------------------------------
// Roadmap #71 — configurable Material ID.
//
// The four things that actually matter, and what would be wrong if they broke:
//
//   1. The configured template renders the value the tenant asked for. A
//      Material ID goes on printed artwork; "close enough" is not a category.
//   2. The sequence increments ATOMICALLY. Two documents created at the same
//      instant must not be given the same identifier, so the concurrency test
//      below fires real parallel creations rather than asserting on a comment.
//   3. A tenant with no configured template gets NULL and nothing breaks. This
//      is every tenant on the day the feature ships.
//   4. It is a THIRD identifier: the document number and the Material ID are
//      independent, and neither is derived from the other.
//
// Builds its own randomly-named tenants rather than truncating, so it coexists
// with the rest of the suite.
// ---------------------------------------------------------------------------

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { createDocument } from "../src/services/document.js";
import {
  buildMaterialIdContext,
  generateMaterialIdForDocument,
  getDefaultTemplate,
  nextMaterialId,
  setDefaultTemplate,
  templateHasSequence,
  type MaterialIdTemplateRow,
} from "../src/services/materialId.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 10, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

const rid = Math.random().toString(36).slice(2, 8);

/** Tenant A configures a Material ID template. Tenant B deliberately does not. */
let tenantA: number;
let tenantB: number;
let tdbA: TenantDb;
let tdbB: TenantDb;
let userA: number;
let userB: number;
let otA: number;            // tenant A object type WITH a template
let otAUnconfigured: number; // tenant A object type WITHOUT one
let otB: number;            // tenant B object type, no template anywhere
let brandA: number;
let moleculeA: number;
let templateId: number;

async function seedTenant(slugBase: string, prefix: string) {
  const t = await pool.query(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [slugBase],
  );
  const tenantId = t.rows[0].id as number;
  const tdb = getTenantDb(db, tenantId);
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,$2,'x','U','active') RETURNING id",
    [tenantId, `u@${slugBase}.test`],
  );
  // Each object type gets its OWN id_prefix: documents is UNIQUE
  // (tenant_id, document_number), and nextDocumentNumber's counter is
  // per object type, so two object types sharing a prefix would collide
  // on their first document.
  const mkObjectType = async (slug: string, idPrefix: string = prefix) => {
    const otId = Number((await tdb.run(
      "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ('Promo', ?, ?, 24, 0)",
      [slug, idPrefix],
    )).lastInsertRowid);
    const lcId = Number((await tdb.run(
      "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', ?, 1, 1)",
      [otId, `lc-${slug}`],
    )).lastInsertRowid);
    await tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, layout_x, layout_y,
                           requires_assets_before_entry, requires_claims_before_entry)
       VALUES (?, 'Draft', ?, 0, 0, 0, 0, 0)`,
      [lcId, `draft-${slug}`],
    );
    return otId;
  };
  return { tenantId, tdb, userId: u.rows[0].id as number, mkObjectType };
}

before(async () => {
  await ensurePgMigrations(pool);

  const a = await seedTenant(`matid-a-${rid}`, "AAA");
  tenantA = a.tenantId; tdbA = a.tdb; userA = a.userId;
  otA = await a.mkObjectType(`ot-a-${rid}`);
  otAUnconfigured = await a.mkObjectType(`ot-a2-${rid}`, "AAZ");

  const b = await seedTenant(`matid-b-${rid}`, "BBB");
  tenantB = b.tenantId; tdbB = b.tdb; userB = b.userId;
  otB = await b.mkObjectType(`ot-b-${rid}`);

  moleculeA = Number((await tdbA.run(
    "INSERT INTO molecules (inn_name, status) VALUES ('alphacillin', 'active')",
  )).lastInsertRowid);
  brandA = Number((await tdbA.run(
    "INSERT INTO brands (name, status, molecule_id, registered_countries) VALUES ('Alphamax', 'active', ?, '[]')",
    [moleculeA],
  )).lastInsertRowid);

  templateId = Number((await tdbA.run(
    `INSERT INTO material_id_templates (object_type_id, name, template_string, is_default, sequence_counter)
     VALUES (?, 'House format', '{BRAND:4}-{COUNTRY}-{YYYY}-{SEQ:5}', 1, 0)`,
    [otA],
  )).lastInsertRowid);
});

after(async () => {
  // No tenant delete: roles/object_types have no ON DELETE CASCADE off tenants,
  // and this suite avoids TRUNCATE precisely so it does not destroy another
  // suite's fixture in the same run. See mlrChecklistExport.test.ts.
  await pool.end();
});

// ---------------------------------------------------------------------------

describe("materialId — template interpretation", () => {
  it("renders the tenant's configured format into a real value", async () => {
    const ctx = await buildMaterialIdContext(tdbA, tenantA, {
      objectTypeId: otA,
      brandId: brandA,
      moleculeId: moleculeA,
      country: "IND",
      now: new Date("2026-05-14T10:00:00Z"),
    });
    // Rendered from the stored template, NOT reimplemented here: this is the
    // one interpreter (approvalCode.ts's interpretTemplate) the whole codebase
    // uses, so a change to it shows up as a change here.
    const { materialId, sequence } = await nextMaterialId(tdbA, templateId, ctx);
    assert.equal(sequence, 1);
    assert.equal(materialId, "ALPH-IND-2026-00001");
  });

  it("resolves the tenant prefix from the server's own view of the tenant", async () => {
    const ctx = await buildMaterialIdContext(tdbA, tenantA, { objectTypeId: otA });
    // deriveTenantPrefix over tenants.slug — never a caller-supplied value,
    // because this string ends up printed on artwork.
    assert.equal(ctx.tenant.id_prefix, "MAT");
  });

  it("renders an absent brand or country as padding rather than failing", async () => {
    const ctx = await buildMaterialIdContext(tdbA, tenantA, {
      objectTypeId: otA, brandId: null, moleculeId: null, country: null,
      now: new Date("2026-05-14T10:00:00Z"),
    });
    const { materialId } = await nextMaterialId(tdbA, templateId, ctx);
    assert.match(materialId, /^XXXX-XXX-2026-\d{5}$/,
      "a document with no brand yet still gets an id, with that segment visibly unfilled");
  });

  it("requires a {SEQ} token — a template without one is not an identifier", () => {
    assert.equal(templateHasSequence("{BRAND:4}-{SEQ:5}"), true);
    assert.equal(templateHasSequence("{BRAND:4}-{seq}"), true, "case-insensitive, like the interpreter");
    assert.equal(templateHasSequence("MAT-{BRAND:4}-{YYYY}"), false);
  });
});

// ---------------------------------------------------------------------------

describe("materialId — sequence", () => {
  it("increments monotonically, one number per id issued", async () => {
    const before = (await getDefaultTemplate(tdbA, otA))!.sequence_counter;
    const ctx = await buildMaterialIdContext(tdbA, tenantA, { objectTypeId: otA, brandId: brandA });
    const first = await nextMaterialId(tdbA, templateId, ctx);
    const second = await nextMaterialId(tdbA, templateId, ctx);
    assert.equal(first.sequence, before + 1);
    assert.equal(second.sequence, before + 2);
    assert.notEqual(first.materialId, second.materialId);
    const after = (await getDefaultTemplate(tdbA, otA))!.sequence_counter;
    assert.equal(after, before + 2, "the counter records exactly the ids issued");
  });

  it("never hands the same number to two concurrent callers", async () => {
    // The real test of the UPDATE ... RETURNING pattern. A read-then-write
    // implementation passes every sequential assertion above and fails here.
    // Each call gets its OWN pooled connection, so these genuinely race.
    const CONCURRENCY = 25;
    const ctx = await buildMaterialIdContext(tdbA, tenantA, { objectTypeId: otA, brandId: brandA });
    const before = (await getDefaultTemplate(tdbA, otA))!.sequence_counter;

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () => nextMaterialId(tdbA, templateId, ctx)),
    );

    const sequences = results.map((r) => r.sequence).sort((x, y) => x - y);
    assert.equal(new Set(sequences).size, CONCURRENCY, "every caller got a distinct sequence number");
    assert.equal(new Set(results.map((r) => r.materialId)).size, CONCURRENCY,
      "and therefore a distinct Material ID");
    // A contiguous run with no gaps and no repeats.
    assert.deepEqual(
      sequences,
      Array.from({ length: CONCURRENCY }, (_, i) => before + 1 + i),
    );
    assert.equal((await getDefaultTemplate(tdbA, otA))!.sequence_counter, before + CONCURRENCY);
  });
});

// ---------------------------------------------------------------------------

describe("materialId — at document creation", () => {
  it("stamps the configured Material ID onto a new document", async () => {
    const result = await createDocument(db, tenantA, userA, {
      objectTypeId: otA,
      title: "Alphamax detail aid",
      data: {},
    }, new Date("2026-03-02T09:00:00Z"));

    assert.ok(result.materialId, "a tenant with a configured template gets a Material ID");
    assert.match(result.materialId!, /^XXXX-XXX-2026-\d{5}$/);

    const row = await tdbA.get<{ material_id: string | null; document_number: string }>(
      "SELECT material_id, document_number FROM documents WHERE id = ?", [result.documentId],
    );
    assert.equal(row!.material_id, result.materialId, "persisted, not just returned");

    // THREE IDENTIFIERS, not one renamed. The document number keeps its own
    // fixed object_types.id_prefix + year + counter shape and owes nothing to
    // the Material ID's format.
    assert.match(row!.document_number, /^AAA-2026-\d{4}$/);
    assert.notEqual(row!.document_number, row!.material_id);
  });

  it("leaves material_id NULL for an object type with no configured template", async () => {
    const result = await createDocument(db, tenantA, userA, {
      objectTypeId: otAUnconfigured,
      title: "Unconfigured object type",
      data: {},
    });
    assert.equal(result.materialId, null);
    const row = await tdbA.get<{ material_id: string | null }>(
      "SELECT material_id FROM documents WHERE id = ?", [result.documentId],
    );
    assert.equal(row!.material_id, null);
  });

  it("leaves a tenant that has configured nothing completely unaffected", async () => {
    // The state of every tenant on the day this ships: creation works exactly
    // as before, with no Material ID and no error.
    const result = await createDocument(db, tenantB, userB, {
      objectTypeId: otB,
      title: "Tenant B document",
      data: {},
    });
    assert.equal(result.materialId, null);
    const row = await tdbB.get<{ material_id: string | null; document_number: string }>(
      "SELECT material_id, document_number FROM documents WHERE id = ?", [result.documentId],
    );
    assert.equal(row!.material_id, null);
    assert.match(row!.document_number, /^BBB-\d{4}-\d{4}$/, "the document number is unaffected");
  });

  it("gives consecutive documents consecutive Material IDs", async () => {
    const a = await createDocument(db, tenantA, userA, { objectTypeId: otA, title: "One" });
    const b = await createDocument(db, tenantA, userA, { objectTypeId: otA, title: "Two" });
    const seqOf = (id: string) => Number(id.slice(id.lastIndexOf("-") + 1));
    assert.equal(seqOf(b.materialId!), seqOf(a.materialId!) + 1);
  });
});

// ---------------------------------------------------------------------------

describe("materialId — tenant isolation", () => {
  it("does not see another tenant's template", async () => {
    // Same object_type_id number space; tenant B must still find nothing.
    assert.equal(await getDefaultTemplate(tdbB, otA), undefined);
    assert.equal(await generateMaterialIdForDocument(tdbB, tenantB, { objectTypeId: otA }), null);
  });

  it("does not let another tenant consume its sequence", async () => {
    const before = (await getDefaultTemplate(tdbA, otA))!.sequence_counter;
    const ctx = await buildMaterialIdContext(tdbB, tenantB, { objectTypeId: otA });
    await assert.rejects(
      () => nextMaterialId(tdbB, templateId, ctx),
      /material_id_template .* not found/,
      "tenant B addressing tenant A's template id by number must not increment it",
    );
    assert.equal((await getDefaultTemplate(tdbA, otA))!.sequence_counter, before,
      "and the counter must be untouched");
  });

  it("lists only its own templates", async () => {
    const aRows = await tdbA.all<MaterialIdTemplateRow>("SELECT id FROM material_id_templates");
    const bRows = await tdbB.all<MaterialIdTemplateRow>("SELECT id FROM material_id_templates");
    assert.ok(aRows.some((r) => r.id === templateId));
    assert.equal(bRows.length, 0);
  });
});

// ---------------------------------------------------------------------------

describe("materialId — at most one default per object type", () => {
  it("clears the incumbent when a second template is made the default", async () => {
    const second = Number((await tdbA.run(
      `INSERT INTO material_id_templates (object_type_id, name, template_string, is_default, sequence_counter)
       VALUES (?, 'Alternate format', 'ALT-{YY}-{SEQ:4}', 0, 0)`,
      [otA],
    )).lastInsertRowid);

    await setDefaultTemplate(tdbA, otA, second);

    const def = await getDefaultTemplate(tdbA, otA);
    assert.equal(def!.id, second, "the newly-flagged template is the default");
    const defaults = await tdbA.all<{ id: number }>(
      "SELECT id FROM material_id_templates WHERE object_type_id = ? AND is_default = 1", [otA],
    );
    assert.equal(defaults.length, 1, "exactly one, so generation has no ambiguity to resolve");

    // Generation now uses the new format — and its own, independent counter.
    const generated = await generateMaterialIdForDocument(tdbA, tenantA, { objectTypeId: otA });
    assert.match(generated!, /^ALT-\d{2}-0001$/);

    // Put the original back for any later reader of this fixture.
    await setDefaultTemplate(tdbA, otA, templateId);
  });
});
