import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  assertApprovalBinding,
  computeBindingHash,
  updateApprovalValidity,
  validityWidened,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";

// Sprint 2, P0-5: one hash binds an approval to everything that is sent, and the validity may only be narrowed.

const BASE = {
  render_hash: "abc",
  body_html_snapshot: "<p>Hi</p>",
  body_text_frozen: null,
  subject_snapshot: "Hello",
  preheader_snapshot: "Pre",
  headline_snapshot: "Head",
  footer_text: "Company\nStreet",
  product_id: 7,
  cms_document_id: "T_E-1",
  version: 1,
} as const;
// Validity edits must lie in the future.
const FUTURE = { from: "2027-01-01 00:00:00", until: "2027-12-31 23:59:59" };
const WINDOW = { validFrom: "2026-01-01 00:00:00", validUntil: "2026-12-31 00:00:00", documentVersions: { "D-1": 10 } };

describe("Approved Email: binding hash (migration 185)", () => {
  it("changes with anything that is sent or approved, and not with key order", () => {
    const h = computeBindingHash(BASE, WINDOW);
    assert.equal(h, computeBindingHash({ ...BASE }, { ...WINDOW, documentVersions: { "D-1": 10 } }));
    for (const change of [
      { render_hash: "abd" }, { subject_snapshot: "Hello!" }, { preheader_snapshot: "x" }, { headline_snapshot: "x" },
      { footer_text: "Other address" }, { product_id: 8 },
    ]) {
      assert.notEqual(computeBindingHash({ ...BASE, ...change }, WINDOW), h, JSON.stringify(change));
    }
    assert.notEqual(computeBindingHash(BASE, { ...WINDOW, validUntil: "2027-01-01 00:00:00" }), h, "validity");
    assert.notEqual(computeBindingHash(BASE, { ...WINDOW, documentVersions: { "D-1": 11 } }), h, "document version");
    const two = computeBindingHash(BASE, { ...WINDOW, documentVersions: { "D-2": 3, "D-1": 10 } });
    assert.equal(two, computeBindingHash(BASE, { ...WINDOW, documentVersions: { "D-1": 10, "D-2": 3 } }));
  });

  it("a plain template (no frozen render) is bound by its stored body", () => {
    const plain = { ...BASE, render_hash: null };
    assert.notEqual(computeBindingHash(plain, WINDOW), computeBindingHash({ ...plain, body_html_snapshot: "<p>Changed</p>" }, WINDOW));
  });

  it("a window is widened by an earlier start or a later / open end", () => {
    const [f, u] = [WINDOW.validFrom, WINDOW.validUntil];
    assert.equal(validityWidened(f, u, f, u), false);
    assert.equal(validityWidened(f, u, "2026-02-01 00:00:00", "2026-06-30 00:00:00"), false, "narrower");
    assert.equal(validityWidened(f, u, f, "2027-01-01 00:00:00"), true, "later end");
    assert.equal(validityWidened(f, u, f, null), true, "open end");
    assert.equal(validityWidened(f, u, "2025-12-01 00:00:00", u), true, "earlier start");
    assert.equal(validityWidened(null, null, null, null), false, "nothing approved, nothing to widen");
  });

  it("publish refuses a template that differs from its approval, or whose validity was widened", () => {
    const approved = {
      ...BASE, valid_from: WINDOW.validFrom, valid_until: WINDOW.validUntil,
      approved_document_versions: JSON.stringify(WINDOW.documentVersions),
      approved_valid_from: WINDOW.validFrom, approved_valid_until: WINDOW.validUntil,
      approved_binding_hash: computeBindingHash(BASE, WINDOW),
    } as unknown as CrmEmailTemplateLifecycle;
    assert.doesNotThrow(() => assertApprovalBinding(approved));
    assert.doesNotThrow(() => assertApprovalBinding({ ...approved, valid_until: "2026-06-30 00:00:00" }), "shortened is fine");
    const code = (lc: CrmEmailTemplateLifecycle) => { try { assertApprovalBinding(lc); return null; } catch (e) { return (e as CrmEmailTemplateServiceError).code; } };
    assert.equal(code({ ...approved, subject_snapshot: "Changed" }), "render_changed");
    assert.equal(code({ ...approved, approved_document_versions: JSON.stringify({ "D-1": 99 }) }), "render_changed", "the recorded versions are bound too");
    assert.equal(code({ ...approved, valid_until: "2027-06-30 00:00:00" }), "validity_extended");
    assert.equal(code({ ...approved, approved_binding_hash: null }), null, "rows approved before migration 185 keep the older check");
  });

  describe("editing the validity after approval", () => {
    const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
    const rawDb: Db = makeDb(pool);
    let tdb: TenantDb;
    let tenantId: number;
    let lifecycleId: number;
    before(async () => { await ensurePgMigrations(pool); });
    after(async () => { await pool.end(); });
    beforeEach(async () => {
      await truncateAllTenants(pool);
      tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Bind', 'bind') RETURNING id"))!.id;
      tdb = getTenantDb(rawDb, tenantId);
      lifecycleId = Number((await tdb.get<{ id: number }>(
        `INSERT INTO crm_email_template_lifecycle
           (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, valid_from, valid_until,
            approved_binding_hash, approved_valid_from, approved_valid_until)
         VALUES ('k', 1, 'S', '<p>B</p>', 'approved', ?, ?, 'h', ?, ?) RETURNING id`,
        [FUTURE.from, FUTURE.until, FUTURE.from, FUTURE.until],
      ))!.id);
    });

    it("shortening is allowed; extending needs a new review", async () => {
      const short = await updateApprovalValidity(tdb, { lifecycleId, tenantId, actorId: 1, validFrom: "2027-01-01", validUntil: "2027-06-30" });
      assert.match(String(short.valid_until), /^2027-06-30/);
      await assert.rejects(
        () => updateApprovalValidity(tdb, { lifecycleId, tenantId, actorId: 1, validFrom: "2027-01-01", validUntil: "2028-06-30" }),
        (e: unknown) => e instanceof CrmEmailTemplateServiceError && e.code === "validity_extension_needs_review",
      );
      // Back up to the approved end is still within the approval.
      const back = await updateApprovalValidity(tdb, { lifecycleId, tenantId, actorId: 1, validFrom: "2027-01-01", validUntil: "2027-12-31" });
      assert.match(String(back.valid_until), /^2027-12-3/);
    });
  });
});
