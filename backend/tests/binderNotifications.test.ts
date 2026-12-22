import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  TENANT_ID, appDb, api, as, makeDoc, startHarness, stopHarness, withBinderFixture, type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { refreshAutoFiling, setFilingRule } from "../src/services/binderAutoFiling.js";
import { createBinder } from "../src/services/documentBinder.js";
import { listDocumentAuditTrail } from "../src/services/documentAuditTrail.js";
import { isKnownEventType } from "../src/services/emailTemplates.js";
import { TEMPLATE_REGISTRY } from "../src/services/notifications.js";

// ---------------------------------------------------------------------------
// Owner notifications for MANUAL binder membership changes. The owner is
// documents.created_by; nobody is told about their own action; auto-filing
// never raises these.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([["/api/document-binders", documentBindersRouter]]);
});
after(async () => { await stopHarness(); });

async function inApp(fx: BinderFixture, userId: number) {
  return fx.tdb.all<{ type: string; message: string; doc_id: number | null; link_url: string | null }>(
    "SELECT type, message, doc_id, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id",
    [userId],
  );
}
async function emails(fx: BinderFixture, userId: number) {
  return fx.tdb.all<{ event_type: string; subject: string; document_id: number | null }>(
    "SELECT event_type, subject, document_id FROM email_log WHERE recipient_user_id = ? ORDER BY id",
    [userId],
  );
}

describe("binder notifications — manual add / remove / move", () => {
  it("notifies the document owner (in-app + email) when someone else files, moves and removes it", async () => {
    await withBinderFixture(async (fx) => {
      const doc = await makeDoc(fx, { createdBy: fx.spoc, title: "Glycomet leave-behind" });
      const root = await createBinder(fx.tdb, { name: "Launch", parentBinderId: null, createdBy: fx.admin });
      const sec = await createBinder(fx.tdb, { name: "Print", parentBinderId: root.id, createdBy: fx.admin });
      await fx.tdb.run("UPDATE users SET display_name = 'Asha Admin' WHERE id = ?", [fx.admin]);
      as(fx.admin);

      assert.equal((await api("POST", `/api/document-binders/${root.id}/documents`, { document_id: doc })).status, 201);
      let rows = await inApp(fx, fx.spoc);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.type, "binders");
      assert.equal(rows[0]!.doc_id, doc);
      assert.equal(rows[0]!.link_url, `/app/binders/${root.id}`);
      assert.equal(rows[0]!.message, "Document filed into binder: your document 'Glycomet leave-behind' was filed into 'Launch' by Asha Admin.");

      assert.equal((await api("POST", `/api/document-binders/${root.id}/documents/${doc}/move`, { to_binder_id: sec.id })).status, 200);
      rows = await inApp(fx, fx.spoc);
      assert.equal(rows.length, 2);
      assert.equal(rows[1]!.message, "Document moved between binders: your document 'Glycomet leave-behind' was moved from 'Launch' to 'Launch › Print' by Asha Admin.");
      assert.equal(rows[1]!.link_url, `/app/binders/${sec.id}`);

      assert.equal((await api("DELETE", `/api/document-binders/${sec.id}/documents/${doc}`)).status, 204);
      rows = await inApp(fx, fx.spoc);
      assert.equal(rows.length, 3);
      assert.match(rows[2]!.message, /^Document removed from binder: your document 'Glycomet leave-behind' was removed from 'Launch › Print' by Asha Admin\.$/);

      const mail = await emails(fx, fx.spoc);
      assert.deepEqual(mail.map((m) => m.event_type), ["binder_document_filed", "binder_document_moved", "binder_document_removed"]);
      assert.ok(mail.every((m) => m.document_id === doc));
      assert.match(mail[0]!.subject, /Document filed into binder/);

      assert.equal((await inApp(fx, fx.admin)).length, 0, "the actor is never notified");

      // The per-document audit trail is unchanged by this feature.
      // Audit writes are fire-and-forget in places; give them a moment.
      await new Promise((res) => setTimeout(res, 200));
      const trail = await listDocumentAuditTrail(fx.tdb, TENANT_ID, doc);
      const actions = trail.map((e) => e.action);
      for (const a of ["document.binder.add_document", "document.binder.move_document", "document.binder.remove_document"]) {
        assert.ok(actions.includes(a), `${a} on the document's own audit trail`);
      }
    });
  });

  it("does not notify on a self-action, or when a re-file changes nothing", async () => {
    await withBinderFixture(async (fx) => {
      const mine = await makeDoc(fx, { createdBy: fx.spoc });
      const b = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: fx.spoc });
      as(fx.spoc);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: mine })).status, 201);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: mine })).status, 200);
      assert.equal((await api("DELETE", `/api/document-binders/${b.id}/documents/${mine}`)).status, 204);
      assert.equal((await inApp(fx, fx.spoc)).length, 0);
      assert.equal((await emails(fx, fx.spoc)).length, 0);

      as(fx.admin);
      await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: mine });
      await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: mine }); // already there
      assert.equal((await inApp(fx, fx.spoc)).length, 1, "an idempotent re-file is not a change");
    });
  });

  it("notifies each owner ONCE on a multi-document add (one digest, in the background — M7)", async () => {
    await withBinderFixture(async (fx) => {
      const d1 = await makeDoc(fx, { createdBy: fx.spoc });
      const d2 = await makeDoc(fx, { createdBy: fx.spoc });
      const own = await makeDoc(fx, { createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "Bulk", parentBinderId: null, createdBy: fx.admin });
      as(fx.admin);
      const r = await api("POST", `/api/document-binders/${b.id}/documents`, { document_ids: [d1, d2, own] });
      assert.equal(r.body.added, 3);
      let rows: Awaited<ReturnType<typeof inApp>> = [];
      for (let i = 0; i < 40 && rows.length < 1; i++) {
        await new Promise((res) => setTimeout(res, 50));
        rows = await inApp(fx, fx.spoc);
      }
      await new Promise((res) => setTimeout(res, 200));
      rows = await inApp(fx, fx.spoc);
      // Both documents in one notice, not one per document.
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.type, "binders");
      assert.match(rows[0]!.message, /2 of your documents were filed into 'Bulk'/);
      const mail = await emails(fx, fx.spoc);
      assert.deepEqual(mail.map((m) => m.event_type), ["bulk_documents_digest"]);
      assert.equal((await inApp(fx, fx.admin)).length, 0);
    });
  });

  it("auto-filing never raises an owner notification", async () => {
    await withBinderFixture(async (fx) => {
      const doc = await makeDoc(fx, { createdBy: fx.spoc, brandId: fx.brandA });
      const b = await createBinder(fx.tdb, { name: "Glycomet", parentBinderId: null, createdBy: fx.admin });
      const actor = { actorId: fx.admin, tenantId: TENANT_ID, source: "api" as const };
      await setFilingRule(fx.tdb, appDb, actor, b.id, { criteria: { brand_id: [fx.brandA] } });
      const vis = await resolveVisibility(fx.tdb, fx.admin, await getUserRoleIds(fx.tdb, fx.admin));
      const out = await refreshAutoFiling(appDb, TENANT_ID, actor, b.id, vis);
      assert.equal(out.added, 1);
      const member = await fx.tdb.get<{ origin: string }>("SELECT origin FROM document_binder_members WHERE binder_id = ? AND document_id = ?", [b.id, doc]);
      assert.equal(member?.origin, "auto");
      assert.equal((await inApp(fx, fx.spoc)).length, 0);
      assert.equal((await emails(fx, fx.spoc)).filter((m) => m.event_type.startsWith("binder_")).length, 0);
    });
  });

  it("registers the three event types completely", () => {
    for (const k of ["binder_document_filed", "binder_document_removed", "binder_document_moved"]) {
      assert.ok(isKnownEventType(k), k);
      assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === k), k);
    }
  });
});
