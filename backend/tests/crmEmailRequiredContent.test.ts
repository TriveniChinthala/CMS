import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  assertRequiredContent,
  companyAddressFor,
  normaliseForMatch,
  requiredContentFor,
  requiredContentIssues,
  saveRequiredContent,
} from "../src/services/crmEmailRequiredContent.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { renderThemedEmail, getTheme } from "../src/services/crmEmailThemes.js";
import type { CrmEmailTemplateLifecycle } from "../src/services/crmEmailTemplates.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 2, P0-6: the content every Approved Email of a product must carry, from approved documents, never from code.

describe("Approved Email: required content (migration 186)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let adminId: number;
  let productA: number;
  let productB: number;
  let isiDoc: number;
  let piDoc: number;
  let addressDoc: number;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    const tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Req', 'req') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    adminId = Number((await tdb.get<{ id: number }>("INSERT INTO users (email, password_hash, name, status) VALUES ('a@req.test', 'x', 'A', 'active') RETURNING id"))!.id);
    const brand = Number((await tdb.get<{ id: number }>("INSERT INTO brands (name) VALUES ('BrandOne') RETURNING id"))!.id);
    const ta = Number((await tdb.get<{ id: number }>("INSERT INTO therapy_areas (name) VALUES ('Allergy') RETURNING id"))!.id);
    const mol = Number((await tdb.get<{ id: number }>("INSERT INTO molecules (inn_name) VALUES ('examplemab') RETURNING id"))!.id);
    const product = async (name: string) => Number((await tdb.get<{ id: number }>(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code) VALUES (?, ?, ?, ?, ?) RETURNING id",
      [brand, ta, mol, name, name.toUpperCase().replace(/\s+/g, "")],
    ))!.id);
    productA = await product("Prod A");
    productB = await product("Prod B");
    isiDoc = await seedLinkedDocument(tdb, "REQ_ISI-0001", adminId);
    piDoc = await seedLinkedDocument(tdb, "REQ_PI-0001", adminId);
    addressDoc = await seedLinkedDocument(tdb, "REQ_ADDR-0001", adminId);
  });

  const email = (over: Partial<CrmEmailTemplateLifecycle> = {}): CrmEmailTemplateLifecycle => ({
    product_id: productA,
    render_frozen: null,
    body_html_snapshot: "<p>Dear Doctor,</p><p>Important&nbsp;Safety   Information: do not use in children.</p>",
    body_text_frozen: null,
    footer_text: "Example Pharma Ltd\n1 Main Street, 10001 City",
    allowed_content_ids: JSON.stringify(["REQ_PI-0001"]),
    source_document_id: null,
    theme_id: null,
    ...over,
  } as unknown as CrmEmailTemplateLifecycle);

  it("each item needs a known kind, an approved source document and its wording", async () => {
    const code = async (input: Parameters<typeof saveRequiredContent>[1]) => {
      try { await saveRequiredContent(tdb, input); return null; } catch (e) { return (e as CrmEmailTemplateServiceError).code; }
    };
    assert.equal(await code({ productId: null, kind: "footer", documentId: isiDoc, text: "x", actorId: adminId }), "invalid_required_content");
    assert.equal(await code({ productId: null, kind: "isi", documentId: isiDoc, text: "", actorId: adminId }), "invalid_required_content", "wording required");
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [isiDoc]);
    assert.equal(await code({ productId: null, kind: "isi", documentId: isiDoc, text: "ISI", actorId: adminId }), "invalid_required_content", "not an approved document");
    await tdb.run("UPDATE documents SET is_disabled = 0 WHERE id = ?", [isiDoc]);
    assert.equal(await code({ productId: null, kind: "pi_link", documentId: piDoc, actorId: adminId }), null, "a PI link needs no wording");
  });

  it("a product's own item replaces the all-products one; the address comes from here", async () => {
    await saveRequiredContent(tdb, { productId: null, kind: "company_address", documentId: addressDoc, text: "Group Pharma\nHQ Road 1", actorId: adminId });
    await saveRequiredContent(tdb, { productId: productA, kind: "company_address", documentId: addressDoc, text: "Example Pharma Ltd\n1 Main Street, 10001 City", actorId: adminId });
    assert.equal(await companyAddressFor(tdb, productA), "Example Pharma Ltd\n1 Main Street, 10001 City");
    assert.equal(await companyAddressFor(tdb, productB), "Group Pharma\nHQ Road 1");
    assert.equal((await requiredContentFor(tdb, productA)).length, 1);
    // Saving the same kind again replaces it.
    await saveRequiredContent(tdb, { productId: productA, kind: "company_address", documentId: addressDoc, text: "New Name\nNew Street", actorId: adminId });
    assert.equal(await companyAddressFor(tdb, productA), "New Name\nNew Street");
  });

  it("an email must carry the approved wording, link the PI document and show the address", async () => {
    await saveRequiredContent(tdb, { productId: null, kind: "isi", documentId: isiDoc, text: "Important Safety Information: do not use in children.", actorId: adminId });
    await saveRequiredContent(tdb, { productId: productA, kind: "pi_link", documentId: piDoc, actorId: adminId });
    await saveRequiredContent(tdb, { productId: null, kind: "company_address", documentId: addressDoc, text: "Example Pharma Ltd\n1 Main Street, 10001 City", actorId: adminId });
    assert.deepEqual(await requiredContentIssues(tdb, email()), [], "spacing, entities and case do not matter");

    const kinds = async (lc: CrmEmailTemplateLifecycle) => (await requiredContentIssues(tdb, lc)).map((i) => i.kind).sort();
    assert.deepEqual(await kinds(email({ body_html_snapshot: "<p>Dear Doctor</p>" })), ["isi"]);
    assert.deepEqual(await kinds(email({ allowed_content_ids: "[]" })), ["pi_link"]);
    assert.deepEqual(await kinds(email({ footer_text: "Someone Else" })), ["company_address"]);
    assert.deepEqual(await kinds(email({ product_id: productB, allowed_content_ids: "[]" })), [], "the PI link is Prod A's requirement only");

    await assert.rejects(
      () => assertRequiredContent(tdb, email({ body_html_snapshot: "<p>Hi</p>" }), "publish"),
      (e: unknown) => e instanceof CrmEmailTemplateServiceError && e.code === "mandatory_content_missing" && /Cannot publish/.test(e.message),
    );

    // The source document is withdrawn: the requirement can no longer be met with approved wording.
    await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [isiDoc]);
    assert.match((await requiredContentIssues(tdb, email()))[0].message, /no longer approved/);
  });

  it("a branded email with no footer is refused, and the renderer never invents an address", async () => {
    const theme = getTheme("allergovit") ?? null;
    if (theme) {
      const html = renderThemedEmail({ theme, subject: "S", headline: "", preheader: "", bodyHtml: "<p>x</p>", footerLines: undefined, documents: null });
      assert.ok(!/Allergopharma GmbH|Reinbek/.test(html), "no hardcoded address");
    }
    assert.deepEqual((await requiredContentIssues(tdb, email({ theme_id: "allergovit", footer_text: null }))).map((i) => i.kind), ["company_address"]);
    assert.equal(normaliseForMatch("A&nbsp;B · <b>C</b>"), "a b c");
  });
});
