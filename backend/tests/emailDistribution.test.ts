import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { createTextAsset, transitionTextAsset } from "../src/services/textAssets.js";
import { assembleDocument } from "../src/services/modularContent.js";
import {
  EmailDistributionError,
  isPromotional,
  addRecipients,
  createDistributionList,
  deleteDistributionList,
  getSentEmail,
  listDistributionLists,
  listRecipients,
  listSendRecipients,
  listSendsForDocument,
  normaliseEmail,
  removeRecipient,
  sendApprovedEmail,
  updateDistributionList,
  type EmailSender,
} from "../src/services/emailDistribution.js";

// ---------------------------------------------------------------------------
// Approved Email distribution — Roadmap #102.
//
// Creation, review and approval of an email-type document ALREADY WORKED before
// this feature — 'email' has been a content_taxonomy subtype since migration
// 037 and createDocument does not special-case content types. None of that is
// retested here. What is new is the SEND, and the things worth pinning about it
// are the ones that would be a compliance incident rather than a bug:
//
//   1. UNAPPROVED MATERIAL MUST NOT LEAVE THE BUILDING. And the gate must be
//      the EXISTING isDocumentEligible, not a second rule that will eventually
//      disagree with it about a superseded or withdrawn document.
//   2. EVERY ATTEMPT IS LOGGED PER RECIPIENT, success or failure. "Was it
//      delivered?" is asked about one named prescriber, not about a batch.
//   3. ONE BAD ADDRESS MUST NOT STOP THE LIST. sendRawEmail returns
//      { sent, error } rather than throwing precisely so this holds.
//   4. WHAT WAS SENT IS SNAPSHOTTED. The modules can be withdrawn and the
//      document amended afterwards, and none of that may change the answer to
//      "what did we put in front of a prescriber on the 14th".
//   5. TENANT ISOLATION — sharper here than anywhere else in this codebase,
//      because a cross-tenant write would mail one tenant's approved material
//      to an address of another tenant's choosing.
//
// The mailer is INJECTED rather than module-mocked, matching the house pattern
// services/reportSchedule.ts established for a suite that runs without
// --experimental-test-module-mocks.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

interface Captured { to: string; subject: string; html: string }

/** A mailer that records every call and succeeds. */
function recordingSender(): { sender: EmailSender; sent: Captured[] } {
  const sent: Captured[] = [];
  const sender: EmailSender = async (opts) => {
    sent.push({ to: opts.to, subject: opts.subject, html: opts.html });
    return { sent: true };
  };
  return { sender, sent };
}

/** A mailer that fails for specific addresses, the way a real provider does. */
function partialSender(failFor: string[]): { sender: EmailSender; sent: Captured[] } {
  const sent: Captured[] = [];
  const sender: EmailSender = async (opts) => {
    sent.push({ to: opts.to, subject: opts.subject, html: opts.html });
    return failFor.includes(opts.to)
      ? { sent: false, error: "550 mailbox unavailable" }
      : { sent: true };
  };
  return { sender, sent };
}

async function approvedModule(
  tdb: TenantDb,
  ctx: InnovationFixture,
  name: string,
  content: string,
): Promise<number> {
  const id = await createTextAsset(tdb, {
    name, assetType: "copy_block", content,
  }, ctx.users.author);
  await transitionTextAsset(tdb, id, "under_review", ctx.users.author);
  await transitionTextAsset(tdb, id, "approved", ctx.users.medical);
  return id;
}

async function emailSubtype(tdb: TenantDb): Promise<number> {
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM content_taxonomy WHERE type_code = 'email'",
  );
  if (existing) return existing.id;
  return Number((await tdb.run(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
     VALUES ('email', 'Email', 'Material', 7, 1, 1)`,
  )).lastInsertRowid);
}

/**
 * An APPROVED email-type document with real assembled content.
 *
 * `stages.approved` is the fixture's terminal stage and has issues_approval_code
 * = 1, which is what isDocumentEligible actually reads — so this document is
 * approved in exactly the sense the rest of the system means.
 */
async function approvedEmailDoc(
  ctx: InnovationFixture & { tdb: TenantDb },
  opts: { title?: string; stageId?: number; contentType?: "promotional" | "non_promotional" } = {},
): Promise<{ documentId: number; moduleIds: number[] }> {
  const documentId = await makeDocument(ctx.tdb, ctx, {
    title: opts.title ?? "Alpha Rep-Triggered Email",
    stageId: opts.stageId ?? ctx.stages.approved,
    createdBy: ctx.users.author,
    brandId: ctx.brands.alpha,
    documentTypeId: await emailSubtype(ctx.tdb),
    approvedAt: opts.stageId === undefined ? "2026-02-01 09:00:00" : null,
  });
  // Only non-promotional material is emailed from the CMS (P0-9); promotional goes through the CRM.
  await ctx.tdb.run("UPDATE documents SET content_type = ? WHERE id = ?", [opts.contentType ?? "non_promotional", documentId]);
  const head = await approvedModule(ctx.tdb, ctx, `Head ${documentId}`, "Once-daily Alpha");
  const body = await approvedModule(ctx.tdb, ctx, `Body ${documentId}`, "ALPHA BODY COPY");
  await assembleDocument(ctx.db, TENANT_ID, documentId, ctx.users.author, {
    moduleIds: [head, body],
  });
  return { documentId, moduleIds: [head, body] };
}

async function listWith(
  tdb: TenantDb,
  ctx: InnovationFixture,
  emails: string[],
  name = "Cardiology HCPs",
): Promise<number> {
  const list = await createDistributionList(tdb, { name, createdBy: ctx.users.admin });
  await addRecipients(tdb, list.id, emails.map((e) => ({ email: e })));
  return list.id;
}

// ---------------------------------------------------------------------------
describe("email distribution — recipient lists", () => {
  it("creates a list and adds recipients, reporting each address's outcome", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Cardiology HCPs", description: "India, Q3", createdBy: ctx.users.admin,
      });
      assert.equal(list.name, "Cardiology HCPs");

      const result = await addRecipients(ctx.tdb, list.id, [
        { email: "a@hospital.test", display_name: "Dr A" },
        { email: "B@Hospital.TEST" },
        { email: "a@hospital.test" },
        { email: "not-an-email" },
      ]);

      // Addresses are lowercased, so B@Hospital.TEST and b@hospital.test are
      // one person — otherwise a re-imported spreadsheet mails them twice,
      // which is the most common way a campaign becomes a complaint.
      assert.deepEqual(result.added.map((r) => r.email).sort(), ["a@hospital.test", "b@hospital.test"]);
      assert.deepEqual(result.duplicates, ["a@hospital.test"]);
      assert.deepEqual(result.invalid, ["not-an-email"]);

      // A batch is not failed as a whole by one bad row: a 400 on a 500-address
      // paste with no indication of which row is wrong is unusable.
      const recipients = await listRecipients(ctx.tdb, list.id);
      assert.equal(recipients.length, 2);
      assert.equal(recipients[0]!.display_name, "Dr A");

      const lists = await listDistributionLists(ctx.tdb);
      assert.equal(Number(lists[0]!.recipient_count), 2);
    });
  });

  it("normalises and validates an address", () => {
    assert.equal(normaliseEmail("  Dr.A@Hospital.TEST "), "dr.a@hospital.test");
    for (const bad of ["", "no-at-sign", "a@b", "a@@b.com", "a b@c.com", null, 42]) {
      assert.throws(
        () => normaliseEmail(bad),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "invalid_email",
      );
    }
  });

  it("refuses a duplicate list name, and renames", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await createDistributionList(ctx.tdb, { name: "HCPs", createdBy: ctx.users.admin });
      await assert.rejects(
        () => createDistributionList(ctx.tdb, { name: "HCPs", createdBy: ctx.users.admin }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "duplicate_name",
      );
      const other = await createDistributionList(ctx.tdb, {
        name: "Nurses", createdBy: ctx.users.admin,
      });
      await assert.rejects(
        () => updateDistributionList(ctx.tdb, other.id, { name: "HCPs" }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "duplicate_name",
      );
      const renamed = await updateDistributionList(ctx.tdb, other.id, { name: "Specialist Nurses" });
      assert.equal(renamed.name, "Specialist Nurses");
    });
  });

  it("removes a recipient, and refuses one that is not on the list", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test", "b@hospital.test"]);
      const recipients = await listRecipients(ctx.tdb, listId);
      await removeRecipient(ctx.tdb, listId, recipients[0]!.id);
      assert.equal((await listRecipients(ctx.tdb, listId)).length, 1);
      await assert.rejects(
        () => removeRecipient(ctx.tdb, listId, 999_999),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "recipient_not_found",
      );
    });
  });

  it("deleting a list keeps the record of what was sent to it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();
      await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender,
      });

      await deleteDistributionList(ctx.tdb, listId);

      // Retiring an audience must not erase the evidence — list_id is ON DELETE
      // SET NULL and list_name is denormalised so the log stays readable.
      const sends = await listSendsForDocument(ctx.tdb, documentId);
      assert.equal(sends.length, 1);
      assert.equal(sends[0]!.list_id, null);
      assert.equal(sends[0]!.list_name, "Cardiology HCPs");
      assert.equal((await listSendRecipients(ctx.tdb, sends[0]!.id)).length, 1);
    });
  });
});

// ---------------------------------------------------------------------------
describe("email distribution — a non-approved email cannot be sent", () => {
  it("refuses a document that is still in review, and sends nothing", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Medical Review is not a stage that issues an approval code, which is
      // what isDocumentEligible actually reads.
      const { documentId } = await approvedEmailDoc(ctx, {
        title: "Draft Email", stageId: ctx.stages.medicalReview,
      });
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender, sent } = recordingSender();

      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_approved",
      );

      // NOTHING left the building, and no send row was written — the gate is
      // before the log, not after it.
      assert.deepEqual(sent, []);
      assert.deepEqual(await listSendsForDocument(ctx.tdb, documentId), []);
    });
  });

  it("refuses a superseded document and a disabled one, using the EXISTING predicate", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender, sent } = recordingSender();

      // Both of these are approved by stage, and both are refused — which is
      // the point of reusing isDocumentEligible rather than writing a fresh
      // "is it approved" check that would only have looked at the stage.
      const superseded = await approvedEmailDoc(ctx, { title: "Superseded Email" });
      await ctx.tdb.run(
        "UPDATE documents SET superseded_at = '2026-06-01 00:00:00' WHERE id = ?",
        [superseded.documentId],
      );
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId: superseded.documentId, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_approved",
      );

      const disabled = await approvedEmailDoc(ctx, { title: "Disabled Email" });
      await ctx.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [disabled.documentId]);
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId: disabled.documentId, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_approved",
      );

      assert.deepEqual(sent, []);
    });
  });

  it("refuses when a module has been withdrawn since assembly, even though the DOCUMENT is approved", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId, moduleIds } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      await transitionTextAsset(ctx.tdb, moduleIds[1]!, "withdrawn", ctx.users.medical, "data superseded");
      const { sender, sent } = recordingSender();

      // This is where the PREVIEW and the SEND deliberately differ. A preview
      // shows the drifted block so the author can see what is actually in the
      // document; the send refuses it, because "this document was approved" and
      // "every module in it is still approved" are different statements and
      // only the second licenses putting it in front of a prescriber.
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError
          && e.code === "module_not_approved"
          && Array.isArray((e.details as { modules: unknown[] }).modules),
      );
      assert.deepEqual(sent, []);
    });
  });

  it("refuses promotional material: it goes to doctors through the CRM, never straight from the CMS", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx, { contentType: "promotional" });
      const listId = await listWith(ctx.tdb, ctx, ["doc@example.com"]);
      const { sender, sent } = recordingSender();
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, { documentId, listId, userId: ctx.users.admin, sender }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "promotional_needs_crm",
      );
      assert.deepEqual(sent, [], "nothing left the building");
      assert.deepEqual(await listSendsForDocument(ctx.tdb, documentId), [], "no send row either");
    });
  });

  it("treats anything but an explicit non_promotional as promotional", () => {
    assert.equal(isPromotional("promotional"), true);
    assert.equal(isPromotional(null), true);
    assert.equal(isPromotional(""), true);
    assert.equal(isPromotional("non_promotional"), false);
  });

  it("refuses an email with no blocks, and an empty list", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const emptyDoc = await makeDocument(ctx.tdb, ctx, {
        title: "Empty Email",
        stageId: ctx.stages.approved,
        createdBy: ctx.users.author,
        documentTypeId: await emailSubtype(ctx.tdb),
        approvedAt: "2026-02-01 09:00:00",
      });
      await ctx.tdb.run("UPDATE documents SET content_type = 'non_promotional' WHERE id = ?", [emptyDoc]);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();

      // Sending an empty email is never what anybody meant, and it would burn a
      // send-once audience.
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId: emptyDoc, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "empty_email",
      );

      const { documentId } = await approvedEmailDoc(ctx);
      const empty = await createDistributionList(ctx.tdb, {
        name: "Nobody", createdBy: ctx.users.admin,
      });
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId, listId: empty.id, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "no_recipients",
      );
    });
  });

  it("refuses a document and a list that do not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId: 999_999, listId, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_found",
      );
      const { documentId } = await approvedEmailDoc(ctx);
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId, listId: 999_999, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "list_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("email distribution — a real send is logged per recipient", () => {
  it("delivers the rendered email to every address and logs one row each", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, [
        "a@hospital.test", "b@hospital.test", "c@hospital.test",
      ]);
      const { sender, sent } = recordingSender();

      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender,
      });

      assert.equal(result.recipientCount, 3);
      assert.equal(result.sent, 3);
      assert.equal(result.failed, 0);

      // The transport really was called, once per address, with the assembled
      // content — not with a placeholder.
      assert.deepEqual(sent.map((s) => s.to).sort(),
        ["a@hospital.test", "b@hospital.test", "c@hospital.test"]);
      for (const message of sent) {
        assert.ok(message.html.includes("ALPHA BODY COPY"));
        assert.ok(message.html.includes("Once-daily Alpha"));
        assert.equal(message.subject, "Alpha Rep-Triggered Email");
      }

      // ONE ROW PER RECIPIENT — "was it delivered?" is asked about one named
      // prescriber, not about a batch.
      const rows = await listSendRecipients(ctx.tdb, result.sendId);
      assert.equal(rows.length, 3);
      assert.ok(rows.every((r) => r.status === "sent"));
      assert.ok(rows.every((r) => r.error === null));

      const sends = await listSendsForDocument(ctx.tdb, documentId);
      assert.equal(sends.length, 1);
      assert.equal(sends[0]!.sent_count, 3);
      assert.equal(sends[0]!.failed_count, 0);
      assert.equal(sends[0]!.list_name, "Cardiology HCPs");
      assert.equal(sends[0]!.initiated_by, ctx.users.admin);
      assert.equal(sends[0]!.initiated_by_name, "Ada Admin");
    });
  });

  it("one bad address fails ONE recipient and the rest of the list still goes out", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, [
        "a@hospital.test", "bounces@hospital.test", "c@hospital.test",
      ]);
      const { sender, sent } = partialSender(["bounces@hospital.test"]);

      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender,
      });

      assert.equal(sent.length, 3, "the send must not abort at the failure");
      assert.equal(result.sent, 2);
      assert.equal(result.failed, 1);

      const rows = await listSendRecipients(ctx.tdb, result.sendId);
      const failure = rows.find((r) => r.email === "bounces@hospital.test")!;
      assert.equal(failure.status, "failed");
      // The transport's own message, kept — it is the only thing that explains
      // WHY to somebody investigating a non-delivery.
      assert.equal(failure.error, "550 mailbox unavailable");
      assert.equal(rows.filter((r) => r.status === "sent").length, 2);
    });
  });

  it("a transport that THROWS still fails only that recipient", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test", "boom@hospital.test", "c@hospital.test"]);
      const thrower: EmailSender = async (opts) => {
        if (opts.to === "boom@hospital.test") throw new Error("socket hang up");
        return { sent: true };
      };

      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender: thrower,
      });

      // The log is the diagnostic, never the delivery — the rule
      // services/webhooks.ts states for its own attempt log.
      assert.equal(result.sent, 2);
      assert.equal(result.failed, 1);
      const rows = await listSendRecipients(ctx.tdb, result.sendId);
      assert.equal(rows.find((r) => r.email === "boom@hospital.test")!.error, "socket hang up");
    });
  });

  it("snapshots the message, so later changes cannot rewrite what was sent", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId, moduleIds } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();

      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, subject: "Introducing Alpha", sender,
      });

      // Everything about the email changes AFTER the send.
      await transitionTextAsset(ctx.tdb, moduleIds[1]!, "withdrawn", ctx.users.medical, "retired");
      await ctx.tdb.run("UPDATE documents SET title = 'Renamed' WHERE id = ?", [documentId]);

      // A regulator asking "what did we put in front of a prescriber on the
      // 14th" is asking about the MESSAGE, not the current state of the library.
      const snapshot = await getSentEmail(ctx.tdb, result.sendId);
      assert.equal(snapshot!.subject, "Introducing Alpha");
      assert.ok(snapshot!.html.includes("ALPHA BODY COPY"));
      assert.ok(snapshot!.html.includes("style="), "the delivered HTML keeps its inline styling");
    });
  });

  it("records the approval code that was live at the moment of sending", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      // approval_codes.template_id is NOT NULL, so the code has to hang off a
      // real template — the same way the engine issues one.
      const templateId = Number((await ctx.tdb.run(
        `INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default)
         VALUES (?, 'Default', '{prefix}-{seq}', 1)`,
        [ctx.objectTypeId],
      )).lastInsertRowid);
      await ctx.tdb.run(
        `INSERT INTO approval_codes (template_id, document_id, code, issued_at, issued_by)
         VALUES (?, ?, 'HET-EM-0001', '2026-02-01 09:00:00', ?)`,
        [templateId, documentId, ctx.users.regulatory],
      );
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();

      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender,
      });
      const sends = await listSendsForDocument(ctx.tdb, documentId);
      assert.equal(sends[0]!.id, result.sendId);
      // The code live at the moment of sending is the material's identity in
      // the market; a later supersession must not rewrite history.
      assert.equal(sends[0]!.approval_code, "HET-EM-0001");
    });
  });

  it("keeps each send separate, newest first", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const first = await listWith(ctx.tdb, ctx, ["a@hospital.test"], "Wave 1");
      const second = await listWith(ctx.tdb, ctx, ["b@hospital.test", "c@hospital.test"], "Wave 2");
      const { sender } = recordingSender();

      await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId: first, userId: ctx.users.admin, sender,
      });
      await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId: second, userId: ctx.users.admin, sender,
      });

      const sends = await listSendsForDocument(ctx.tdb, documentId);
      assert.equal(sends.length, 2);
      assert.deepEqual(sends.map((s) => s.list_name), ["Wave 2", "Wave 1"]);
      assert.deepEqual(sends.map((s) => s.recipient_count), [2, 1]);
    });
  });
});

// ---------------------------------------------------------------------------
describe("email distribution — tenant isolation", () => {
  it("one tenant's lists and recipients are invisible to another", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);
      const otherUser = Number((await otdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('x@other.test', 'x', 'X', 'active')",
      )).lastInsertRowid);

      // The same list NAME is fine across tenants — UNIQUE is (tenant_id, name).
      await createDistributionList(otdb, { name: "Cardiology HCPs", createdBy: otherUser });

      assert.equal((await listDistributionLists(ctx.tdb)).length, 1);
      assert.equal((await listDistributionLists(otdb)).length, 1);
      // And tenant 2 cannot read tenant 1's audience — a distribution list IS a
      // tenant's HCP audience, so this is a data-protection boundary, not a
      // configuration one.
      assert.deepEqual(await listRecipients(otdb, listId), []);
      assert.equal((await listRecipients(ctx.tdb, listId)).length, 1);
    });
  });

  it("cannot send another tenant's document, or to another tenant's list", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const myList = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);
      const otherUser = Number((await otdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('x@other.test', 'x', 'X', 'active')",
      )).lastInsertRowid);
      const theirList = await createDistributionList(otdb, {
        name: "Their HCPs", createdBy: otherUser,
      });
      await addRecipients(otdb, theirList.id, [{ email: "victim@other.test" }]);

      const { sender, sent } = recordingSender();

      // A cross-tenant write here would be a way to have ONE tenant's approved
      // material mailed to an address of ANOTHER tenant's choosing, which is
      // the sharpest version of this risk anywhere in the codebase.
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, TENANT_ID, {
          documentId, listId: theirList.id, userId: ctx.users.admin, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "list_not_found",
      );
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, otherTenant, {
          documentId, listId: theirList.id, userId: otherUser, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_found",
      );
      await assert.rejects(
        () => sendApprovedEmail(ctx.db, otherTenant, {
          documentId, listId: myList, userId: otherUser, sender,
        }),
        (e: unknown) => e instanceof EmailDistributionError && e.code === "document_not_found",
      );

      assert.deepEqual(sent, [], "nothing may be delivered across a tenant boundary");
      const anySends = await ctx.db.all<{ id: number }>("SELECT id FROM email_sends");
      assert.equal(anySends.length, 0);
    });
  });

  it("one tenant's send log is invisible to another", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { documentId } = await approvedEmailDoc(ctx);
      const listId = await listWith(ctx.tdb, ctx, ["a@hospital.test"]);
      const { sender } = recordingSender();
      const result = await sendApprovedEmail(ctx.db, TENANT_ID, {
        documentId, listId, userId: ctx.users.admin, sender,
      });

      const otherTenant = 2;
      await ctx.db.run(
        `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
         VALUES (?, 'Other Pharma', 'other-pharma', 'active')`,
        [otherTenant],
      );
      const otdb = getTenantDb(ctx.db, otherTenant);

      // The send log holds the exact message delivered to each named address.
      assert.deepEqual(await listSendsForDocument(otdb, documentId), []);
      assert.deepEqual(await listSendRecipients(otdb, result.sendId), []);
      assert.equal(await getSentEmail(otdb, result.sendId), null);
      assert.ok(await getSentEmail(ctx.tdb, result.sendId));
    });
  });
});
