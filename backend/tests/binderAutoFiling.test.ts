import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import {
  OTHER_TENANT_ID, TENANT_ID, appDb, api, as, makeDoc, makeVersion, startHarness, stopHarness,
  withBinderFixture, type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import binderTemplatesRouter from "../src/routes/admin/binder-templates.js";
import { requireUser } from "../src/middleware/auth.js";
import { Router } from "express";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { searchDocumentIds } from "../src/services/documentSearch.js";
import { waitForBulkJobsIdle, getBulkJob, createBulkJob, startBulkJob } from "../src/services/bulkJobs.js";
import {
  MAX_RULES_PER_TREE, refreshAutoFiling, setFilingRule,
} from "../src/services/binderAutoFiling.js";
import {
  BinderValidationError, addDocumentToBinder, createBinder,
} from "../src/services/documentBinder.js";
import { setBinding } from "../src/services/binderBinding.js";
import { archiveBinder, restoreBinder } from "../src/services/binderLifecycle.js";

// ---------------------------------------------------------------------------
// Group 3 — rule-based auto-filing with visibility-safe refresh, binder
// templates, planned document slots.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    // As in routes/admin/index.ts: requireUser (tenant wrapper) first.
    ["/api/admin/binder-templates", Router().use(requireUser, binderTemplatesRouter)],
  ]);
});
after(async () => { await stopHarness(); });

const actor = (fx: BinderFixture, userId = fx.admin) => ({ actorId: userId, tenantId: TENANT_ID, source: "api" as const });
async function visFor(fx: BinderFixture, userId: number) {
  return resolveVisibility(fx.tdb, userId, await getUserRoleIds(fx.tdb, userId));
}
async function members(fx: BinderFixture, binderId: number) {
  return fx.tdb.all<{ document_id: number; origin: string }>(
    "SELECT document_id, origin FROM document_binder_members WHERE binder_id = ? ORDER BY document_id", [binderId]);
}
const ids = (rows: Array<{ document_id: number }>) => rows.map((r) => Number(r.document_id)).sort((a, b) => a - b);
const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

describe("auto-filing — rule evaluation, visibility and exclusions", () => {
  it("files exactly what the Library search matches for the actor, with origin 'auto'", async () => {
    await withBinderFixture(async (fx) => {
      const a1 = await makeDoc(fx, { brandId: fx.brandA });
      const a2 = await makeDoc(fx, { brandId: fx.brandA, documentTypeId: fx.docTypeLeaflet });
      await makeDoc(fx, { brandId: fx.brandB });
      const aHidden = await makeDoc(fx, { brandId: fx.brandA, stage: fx.stageReview }); // admin only
      const b = await createBinder(fx.tdb, { name: "Glycomet", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });

      // As the SPOC: the admin-only document must never be filed.
      const spocVis = await visFor(fx, fx.spoc);
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx, fx.spoc), b.id, spocVis);
      assert.equal(out.added, 2);
      const expected = await searchDocumentIds(appDb, TENANT_ID, spocVis, { brandIds: [fx.brandA] }, 100);
      assert.deepEqual(ids(await members(fx, b.id)), sorted(expected.ids));
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2]));
      assert.ok(!(await members(fx, b.id)).some((m) => m.document_id === aHidden), "never files what the actor cannot read");
      assert.ok((await members(fx, b.id)).every((m) => m.origin === "auto"));

      // Idempotent: a second refresh changes nothing.
      const again = await refreshAutoFiling(appDb, TENANT_ID, actor(fx, fx.spoc), b.id, spocVis);
      assert.deepEqual([again.added, again.removed], [0, 0]);

      // The admin's refresh files the hidden one too.
      const adminOut = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, await visFor(fx, fx.admin));
      assert.equal(adminOut.added, 1);
      const row = await fx.tdb.get<{ last_auto_filed_by: number }>("SELECT last_auto_filed_by FROM document_binders WHERE id = ?", [b.id]);
      assert.equal(row!.last_auto_filed_by, fx.admin);
    });
  });

  it("a document type includes its subtypes; unknown criteria fields are rejected", async () => {
    await withBinderFixture(async (fx) => {
      const sub = Number((await fx.tdb.run(
        "INSERT INTO content_taxonomy (type_code, type_label, category, display_order, parent_id) VALUES ('LEAF-A5', 'A5 leaflet', 'Print', 3, ?)",
        [fx.docTypeLeaflet])).lastInsertRowid);
      const d1 = await makeDoc(fx, { documentTypeId: fx.docTypeLeaflet });
      const d2 = await makeDoc(fx, { documentTypeId: sub });
      await makeDoc(fx, { documentTypeId: fx.docTypeVisual });
      const b = await createBinder(fx.tdb, { name: "Leaflets", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { document_type_id: fx.docTypeLeaflet });
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, await visFor(fx, fx.admin));
      assert.deepEqual(ids(await members(fx, b.id)), sorted([d1, d2]));
      as(fx.admin);
      const bad = await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: { title: ["x"] } });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error, "unknown_criteria_field");
      const foreign = await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: { brand_id: [fx.otherTenantBrand] } });
      assert.equal(foreign.status, 400, "another tenant's brand id does not exist here");
    });
  });

  it("excludes archived, withdrawn, expired and legally held documents, with reasons", async () => {
    await withBinderFixture(async (fx) => {
      const stWithdrawn = Number((await fx.tdb.run("INSERT INTO document_states (name, slug) VALUES ('Withdrawn', 'withdrawn')")).lastInsertRowid);
      const stageW = Number((await fx.tdb.run(
        "INSERT INTO stages (lifecycle_id, name, slug, order_index, document_state_id) VALUES (?, 'Withdrawn', 'withdrawn', 9, ?)",
        [fx.lifecycleId, stWithdrawn])).lastInsertRowid);
      const ok = await makeDoc(fx, { brandId: fx.brandA });
      const archived = await makeDoc(fx, { brandId: fx.brandA, disabled: true });
      const withdrawn = await makeDoc(fx, { brandId: fx.brandA, stage: stageW });
      const expired = await makeDoc(fx, { brandId: fx.brandA, expired: true });
      const held = await makeDoc(fx, { brandId: fx.brandA });
      const hold = Number((await fx.tdb.run("INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('H', 'lit', 'active', ?)", [fx.admin])).lastInsertRowid);
      await fx.tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [hold, held]);
      const b = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });
      const skipped: Array<{ document_id: number; error?: string }> = [];
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, await visFor(fx, fx.admin), async (e) => { if (!e.ok) skipped.push(e); });
      assert.deepEqual(ids(await members(fx, b.id)), [ok]);
      const reason = new Map(skipped.map((s) => [s.document_id, s.error]));
      assert.equal(reason.get(archived), "archived");
      assert.equal(reason.get(withdrawn), "withdrawn");
      assert.equal(reason.get(expired), "expired");
      assert.equal(reason.get(held), "legal_hold");
    });
  });

  it("removes only auto-filed members that no longer match — never manual, bound, held or locked ones", async () => {
    await withBinderFixture(async (fx) => {
      const autoA = await makeDoc(fx, { brandId: fx.brandA });
      const boundA = await makeDoc(fx, { brandId: fx.brandA });
      await makeVersion(fx, boundA, { major: 1, minor: 0, status: "steady_state" });
      const manualA = await makeDoc(fx, { brandId: fx.brandA });
      const heldA = await makeDoc(fx, { brandId: fx.brandA });
      const root = await createBinder(fx.tdb, { name: "Root", parentBinderId: null, createdBy: fx.admin });
      const lockedSec = await createBinder(fx.tdb, { name: "Frozen", parentBinderId: root.id, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), root.id, { criteria: { brand_id: [fx.brandA] } });
      await setFilingRule(fx.tdb, appDb, actor(fx), lockedSec.id, { criteria: { brand_id: [fx.brandA] } });
      await addDocumentToBinder(fx.tdb, { binderId: root.id, documentId: manualA, addedBy: fx.admin, userRoleIds: await getUserRoleIds(fx.tdb, fx.admin) });
      const vis = await visFor(fx, fx.admin);
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), root.id, vis);
      assert.deepEqual(ids(await members(fx, root.id)), sorted([autoA, boundA, manualA, heldA]));
      assert.equal((await members(fx, lockedSec.id)).length, 4);
      // Bind one auto member; hold another; lock the subsection.
      await setBinding(fx.tdb, appDb, actor(fx), { binderId: root.id, scope: "document", documentId: boundA, mode: "latest_steady_state", overwrite: true, visibility: vis });
      const hold = Number((await fx.tdb.run("INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('H', 'lit', 'active', ?)", [fx.admin])).lastInsertRowid);
      await fx.tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [hold, heldA]);
      await fx.tdb.run("UPDATE document_binders SET locked_at = now(), locked_by = ? WHERE id = ?", [fx.admin, lockedSec.id]);

      // The rule now matches brand B: every brand-A member stops matching.
      await setFilingRule(fx.tdb, appDb, actor(fx), root.id, { criteria: { brand_id: [fx.brandB] } });
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), root.id, vis);
      assert.deepEqual(ids(await members(fx, root.id)), sorted([boundA, manualA, heldA]), "only the plain auto member was removed");
      assert.equal(out.removed, 1);
      assert.equal((await members(fx, lockedSec.id)).length, 4, "the locked subsection is untouched");
      assert.equal(out.sections.find((s) => s.binder_id === lockedSec.id)?.note, "locked");
    });
  });

  it("propagates field values to subsections (child values win) and respects the auto-file cap", async () => {
    await withBinderFixture(async (fx) => {
      const leafA = await makeDoc(fx, { brandId: fx.brandA, documentTypeId: fx.docTypeLeaflet, country: "IN" });
      await makeDoc(fx, { brandId: fx.brandB, documentTypeId: fx.docTypeLeaflet, country: "IN" });
      const visA = await makeDoc(fx, { brandId: fx.brandA, documentTypeId: fx.docTypeVisual, country: "IN" });
      const leafAvn = await makeDoc(fx, { brandId: fx.brandA, documentTypeId: fx.docTypeLeaflet, country: "VN" });
      const root = await createBinder(fx.tdb, { name: "Glycomet", parentBinderId: null, createdBy: fx.admin });
      const child = await createBinder(fx.tdb, { name: "Leaflets", parentBinderId: root.id, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), root.id, {
        allow_auto_filing: false, propagate_to_subsections: true, criteria: { brand_id: [fx.brandA], target_country: ["IN"] },
      });
      await setFilingRule(fx.tdb, appDb, actor(fx), child.id, { document_type_id: fx.docTypeLeaflet, criteria: { target_country: ["VN"] } });
      const vis = await visFor(fx, fx.admin);
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), root.id, vis);
      assert.deepEqual(ids(await members(fx, root.id)), [], "allow_auto_filing=false files nothing itself");
      assert.deepEqual(ids(await members(fx, child.id)), [leafAvn], "brand A propagated; the child's own country wins; leaflets only");
      assert.ok(![leafA, visA].includes(ids(await members(fx, child.id))[0]!));

      // Cap (lowered for the test): a section stops at N auto-filed docs.
      const capped = await createBinder(fx.tdb, { name: "Capped", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), capped.id, { criteria: { brand_id: [fx.brandA] } }); // 3 matches
      const skipped: string[] = [];
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), capped.id, vis, async (e) => { if (e.error) skipped.push(e.error); }, { maxAutoFiled: 2 });
      assert.equal((await members(fx, capped.id)).length, 2);
      assert.deepEqual(skipped, ["auto_file_cap"]);
    });
  });

  it(`caps filing rules at ${MAX_RULES_PER_TREE} per binder tree`, async () => {
    await withBinderFixture(async (fx) => {
      const root = await createBinder(fx.tdb, { name: "Big", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), root.id, { criteria: { brand_id: [fx.brandA] } });
      for (let i = 1; i < MAX_RULES_PER_TREE; i++) {
        const s = await createBinder(fx.tdb, { name: `S${i}`, parentBinderId: root.id, createdBy: fx.admin });
        await setFilingRule(fx.tdb, appDb, actor(fx), s.id, { criteria: { brand_id: [fx.brandA] } });
      }
      const extra = await createBinder(fx.tdb, { name: "One too many", parentBinderId: root.id, createdBy: fx.admin });
      await assert.rejects(() => setFilingRule(fx.tdb, appDb, actor(fx), extra.id, { criteria: { brand_id: [fx.brandA] } }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "rule_cap_reached");
    });
  });
});

describe("auto-filing — job, notification, lock", () => {
  it("runs as a bulk job, notifies the requester with the outcome, and audits per document", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      const d = await makeDoc(fx, { brandId: fx.brandA });
      const b = await createBinder(fx.tdb, { name: "ZZ pack", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });
      as(fx.admin);
      const r = await api("POST", `/api/document-binders/${b.id}/auto-file`);
      assert.equal(r.status, 202);
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, r.body.job_id);
      assert.equal(job!.status, "completed");
      assert.equal(job!.summary!.added, 1);
      const note = await fx.tdb.get<{ message: string; link_url: string }>(
        "SELECT message, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1", [fx.admin]);
      assert.match(note!.message, /Auto-filing "ZZ pack" finished: 1 added, 0 removed, 0 skipped/);
      assert.equal(note!.link_url, `/app/binders/${b.id}`);
      const trail = await appDb.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE tenant_id = ? AND target_type = 'document' AND target_id = ? AND created_at >= ?",
        [TENANT_ID, d, testStart]);
      assert.ok(trail.some((t) => t.action === "document.binder.auto_file_add"));
    });
  });

  it("refuses to auto-file a locked binder (deliberate deviation from Veeva)", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Locked", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });
      await fx.tdb.run("UPDATE document_binders SET locked_at = now(), locked_by = ? WHERE id = ?", [fx.admin, b.id]);
      as(fx.admin);
      const r = await api("POST", `/api/document-binders/${b.id}/auto-file`);
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "binder_locked");
      const direct = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, await visFor(fx, fx.admin));
      assert.equal(direct.status, "locked");
      assert.equal((await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: {} })).status, 409);
    });
  });
});

describe("binder templates and planned documents", () => {
  const structure = (fx: BinderFixture) => ({
    filing_rule: { allow_auto_filing: false, propagate_to_subsections: true, criteria: { brand_id: [fx.brandA] } },
    planned_documents: [{ title: "Cover letter" }],
    sections: [
      { name: "Print", section_number: "1", filing_rule: { document_type_id: fx.docTypeLeaflet },
        planned_documents: [{ title: "Launch leaflet", object_type_id: fx.objectTypeId, document_type_id: fx.docTypeLeaflet }],
        sections: [{ name: "A5", section_number: "1.1" }] },
      { name: "Digital", section_number: "2" },
    ],
  });

  it("tenant admins create, edit, copy, disable and delete templates; others cannot", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.spoc);
      assert.equal((await api("POST", "/api/admin/binder-templates", { label: "X" })).status, 403);
      as(fx.admin);
      const c = await api("POST", "/api/admin/binder-templates", { label: "Launch pack", structure: structure(fx), brand_id: fx.brandA });
      assert.equal(c.status, 201);
      assert.equal(c.body.template.name, "launch_pack");
      const dup = await api("POST", "/api/admin/binder-templates", { label: "Launch pack" });
      assert.equal(dup.status, 409);
      const bad = await api("POST", "/api/admin/binder-templates", { label: "Bad", structure: { sections: [{ name: "A" }, { name: "A" }] } });
      assert.equal(bad.status, 400, "sibling names must be unique");
      const copy = await api("POST", `/api/admin/binder-templates/${c.body.template.id}/copy`, { label: "Launch pack v2" });
      assert.equal(copy.status, 201);
      assert.deepEqual(copy.body.template.structure_json, c.body.template.structure_json);
      const dis = await api("PUT", `/api/admin/binder-templates/${copy.body.template.id}`, { status: "disabled" });
      assert.equal(dis.body.template.status, "disabled");
      const list = await api("GET", "/api/document-binders/templates");
      assert.deepEqual(list.body.templates.map((t: { label: string }) => t.label), ["Launch pack"], "users only see active templates");
      assert.equal(list.body.templates[0].section_count, 3);
      assert.equal((await api("DELETE", `/api/admin/binder-templates/${copy.body.template.id}`)).status, 204);
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("GET", `/api/admin/binder-templates/${c.body.template.id}`)).status, 403, "other tenant user is not an admin here");
      assert.equal((await api("GET", "/api/document-binders/templates")).body.templates.length, 0);
    });
  });

  it("creates a binder from a template (sections, numbers, rules, planned slots) independent of the template", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.admin);
      const t = (await api("POST", "/api/admin/binder-templates", { label: "Launch pack", structure: structure(fx), target_country: "IN" })).body.template;
      const r = await api("POST", "/api/document-binders/from-template", { template_id: t.id, name: "Glycomet launch 2026" });
      assert.equal(r.status, 201);
      assert.deepEqual([r.body.sections, r.body.rules, r.body.planned], [3, 2, 2]);
      assert.equal(r.body.binder.target_country, "IND"); // M13 — stored canonical
      const outline = await api("GET", `/api/document-binders/${r.body.binder.id}/outline`);
      assert.deepEqual(outline.body.sections.map((s: { section_number: string | null; name: string }) => `${s.section_number ?? ""} ${s.name}`.trim()),
        ["Glycomet launch 2026", "1 Print", "1.1 A5", "2 Digital"]);
      assert.equal(outline.body.sections[1].planned[0].title, "Launch leaflet");
      const audit = await appDb.get<{ after_json: string }>(
        "SELECT after_json FROM system_audit_log WHERE tenant_id = ? AND action = 'document.binder.create_from_template' AND target_id = ? ORDER BY id DESC LIMIT 1",
        [TENANT_ID, r.body.binder.id]);
      assert.match(audit!.after_json, /Binder created from template \\"Launch pack\\"/);
      // Editing the binder does not touch the template.
      await api("PATCH", `/api/document-binders/${outline.body.sections[1].id}`, { name: "Print (edited)" });
      const again = await api("GET", `/api/admin/binder-templates/${t.id}`);
      assert.equal(again.body.template.structure_json.sections[0].name, "Print");
      // A disabled template cannot be used.
      await api("PUT", `/api/admin/binder-templates/${t.id}`, { status: "disabled" });
      assert.equal((await api("POST", "/api/document-binders/from-template", { template_id: t.id, name: "Another" })).status, 409);
    });
  });

  it("a planned slot is filled by a new document as a manual member; unfilled slots keep the section non-empty", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.admin);
      const b = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
      const slot = (await api("POST", `/api/document-binders/${b.id}/planned`, { title: "Leave-behind", document_type_id: fx.docTypeLeaflet })).body.planned;
      assert.equal((await api("DELETE", `/api/document-binders/${b.id}`)).status, 409, "an unfilled planned slot keeps the binder non-empty");
      const d = await makeDoc(fx, { documentTypeId: fx.docTypeLeaflet });
      const filled = await api("POST", `/api/document-binders/planned/${slot.id}/fill`, { document_id: d });
      assert.equal(filled.status, 200);
      assert.equal(filled.body.planned.resulting_document_id, d);
      assert.deepEqual((await members(fx, b.id)).map((m) => [m.document_id, m.origin]), [[d, "manual"]]);
      assert.equal((await api("POST", `/api/document-binders/planned/${slot.id}/fill`, { document_id: d })).status, 409);
      // Auto-filing never removes it (manual).
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandB] } });
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, await visFor(fx, fx.admin));
      assert.deepEqual(ids(await members(fx, b.id)), [d]);
      // Another tenant cannot fill or delete it.
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("DELETE", `/api/document-binders/planned/${slot.id}`)).status, 404);
    });
  });

  it("tenant isolation: rules and auto-file are invisible and unusable across tenants", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: fx.admin });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });
      await appDb.run("UPDATE users SET password_hash = ? WHERE id = ?", [bcrypt.hashSync("x", 4), fx.other]);
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("GET", `/api/document-binders/${b.id}/filing-rule`)).status, 404);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/auto-file`)).status, 404);
      assert.equal((await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: {} })).status, 404);
      assert.equal((await fx.otherTdb.all("SELECT id FROM binder_filing_rules")).length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// M11 — an archived binder (rules switched off) is never "orphan"-cleaned.
// ---------------------------------------------------------------------------
describe("auto-filing — archived binders and disabled rules (M11)", () => {
  async function filedPack(fx: BinderFixture) {
    const a1 = await makeDoc(fx, { brandId: fx.brandA });
    const a2 = await makeDoc(fx, { brandId: fx.brandA });
    const b = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
    const sec = await createBinder(fx.tdb, { name: "Sec", parentBinderId: b.id, createdBy: fx.admin });
    await fx.tdb.run("UPDATE document_binders SET lifecycle_status = 'active' WHERE id IN (?, ?)", [b.id, sec.id]);
    await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandA] } });
    await setFilingRule(fx.tdb, appDb, actor(fx), sec.id, { criteria: { brand_id: [fx.brandA] } });
    const vis = await visFor(fx, fx.admin);
    await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis);
    assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2]));
    assert.deepEqual(ids(await members(fx, sec.id)), sorted([a1, a2]));
    return { a1, a2, b, sec, vis };
  }

  it("a job queued before the binder was archived runs as a no-op and says so", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, sec } = await filedPack(fx);
      const jobId = await createBulkJob(appDb, TENANT_ID, fx.admin, { action: "binder_autofile", documentIds: [], params: { binder_id: b.id } });
      await archiveBinder(fx.tdb, appDb, actor(fx), { binderId: b.id, reason: "Campaign ended" });
      startBulkJob(appDb, TENANT_ID, jobId);
      await waitForBulkJobsIdle();
      const job = await getBulkJob(appDb, TENANT_ID, jobId);
      assert.equal(job!.status, "completed", "skipped, not failed");
      assert.equal(job!.summary!.status, "archived");
      assert.equal(job!.summary!.removed, 0);
      assert.match(String(job!.summary!.notification_message), /binder archived — auto-filing skipped/);
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2]), "no member removed");
      assert.deepEqual(ids(await members(fx, sec.id)), sorted([a1, a2]), "no section member removed");
    });
  });

  it("refreshAutoFiling on an archived binder (or a section in one) is a no-op", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, sec, vis } = await filedPack(fx);
      const extra = await makeDoc(fx, { brandId: fx.brandA });
      await archiveBinder(fx.tdb, appDb, actor(fx), { binderId: b.id, reason: "Pause" });
      const stampBefore = (await fx.tdb.get<{ t: string | null }>("SELECT last_auto_filed_at AS t FROM document_binders WHERE id = ?", [b.id]))!.t;
      for (const target of [b.id, sec.id]) {
        const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), target, vis);
        assert.equal(out.status, "archived");
        assert.deepEqual([out.added, out.removed, out.sections.length], [0, 0, 0]);
      }
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2]));
      assert.deepEqual(ids(await members(fx, sec.id)), sorted([a1, a2]));
      assert.ok(!(await members(fx, b.id)).some((m) => Number(m.document_id) === extra), "nothing added either");
      const stampAfter = (await fx.tdb.get<{ t: string | null }>("SELECT last_auto_filed_at AS t FROM document_binders WHERE id = ?", [b.id]))!.t;
      assert.deepEqual(stampAfter, stampBefore);
    });
  });

  it("a binder archived while the refresh runs stops before removing anything", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, vis } = await filedPack(fx);
      // The rule now matches brand B: a1/a2 would be removed, newB added.
      const newB = await makeDoc(fx, { brandId: fx.brandB });
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { criteria: { brand_id: [fx.brandB] } });
      let archived = false;
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis, async () => {
        if (archived) return;
        archived = true; // archive right after the first addition, before the removal pass
        await archiveBinder(fx.tdb, appDb, actor(fx), { binderId: b.id, reason: "Mid-run" });
      });
      assert.ok(archived);
      assert.equal(out.status, "archived");
      assert.equal(out.removed, 0);
      assert.ok(out.sections.some((x) => x.note === "binder_archived"), JSON.stringify(out.sections));
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2, newB]), "the archive won: nothing was removed");
    });
  });

  it("a rule switched off (or removed) by hand never makes its auto-filed members orphans", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, sec, vis } = await filedPack(fx);
      await setFilingRule(fx.tdb, appDb, actor(fx), b.id, { allow_auto_filing: false, criteria: { brand_id: [fx.brandA] } });
      await fx.tdb.run("DELETE FROM binder_filing_rules WHERE binder_id = ?", [sec.id]);
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis);
      assert.equal(out.status, "completed");
      assert.equal(out.removed, 0);
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a2]));
      assert.deepEqual(ids(await members(fx, sec.id)), sorted([a1, a2]));
    });
  });

  it("an enabled rule that no longer matches still removes its stale auto-filed members", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, vis } = await filedPack(fx);
      await fx.tdb.run("UPDATE documents SET brand_id = ? WHERE id = ?", [fx.brandB, a2]);
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis);
      assert.equal(out.status, "completed");
      assert.equal(out.removed, 2, "a2 left the root and the section");
      assert.deepEqual(ids(await members(fx, b.id)), [a1]);
    });
  });

  it("after restore, auto-filing preserves members, re-matches and removes only true non-matches", async () => {
    await withBinderFixture(async (fx) => {
      const { a1, a2, b, sec, vis } = await filedPack(fx);
      await archiveBinder(fx.tdb, appDb, actor(fx), { binderId: b.id, reason: "Pause" });
      await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis);
      await fx.tdb.run("UPDATE documents SET brand_id = ? WHERE id = ?", [fx.brandB, a2]);
      const a3 = await makeDoc(fx, { brandId: fx.brandA });
      await restoreBinder(fx.tdb, appDb, actor(fx), b.id);
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor(fx), b.id, vis);
      assert.equal(out.status, "completed");
      assert.deepEqual(ids(await members(fx, b.id)), sorted([a1, a3]));
      assert.deepEqual(ids(await members(fx, sec.id)), sorted([a1, a3]));
      assert.ok((await members(fx, b.id)).every((m) => m.origin === "auto"));
    });
  });
});
