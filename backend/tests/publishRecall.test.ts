import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture, makeDocument, type InnovationFixture,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import { TEMPLATE_REGISTRY } from "../src/services/notifications.js";
import {
  TEMPLATE_TOKENS, DEFAULT_EDIT_TEMPLATES, sampleContext, isKnownEventType,
} from "../src/services/emailTemplates.js";
import { buildPushPayload } from "../src/services/pushNotifications.js";
import { ensurePublishingChannels, getChannelByCode } from "../src/services/publishing/channels.js";
import {
  createDistributionList, addMembers,
} from "../src/services/publishing/distribution-lists.js";
import { publishToChannel } from "../src/services/publishing/publish-engine.js";
import {
  MIN_RECALL_REASON, RecallError, canRecall, listRecalls, recallContent,
} from "../src/services/publishing/recall-engine.js";
import {
  getPublication, listPublicationsForDocument,
} from "../src/services/publishing/publication-records.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 4: content recall.
//
// The properties worth pinning here are all about a recall being TRUE rather
// than merely recorded:
//
//   1. A SCHEDULED PUBLICATION IS RECALLED TOO. Without this, recalling
//      material on Monday still publishes it on Thursday — the single worst
//      thing this function could fail to do, and completely invisible.
//   2. NOTHING IS DELETED. "What was in market on the 14th" must stay
//      answerable AFTER a recall; that is precisely when it gets asked.
//   3. EVERY CHANNEL ACTION IS HONEST. This deployment has no Instagram or CRM
//      integration, so each action is reported as manual_action_required. A
//      screen that says "unpublished from 6 channels" after writing six rows
//      tells a compliance officer the material is out of market when it is
//      still on a website.
//   4. A SHORT REASON IS REFUSED. It goes to every recipient and into the audit
//      trail; three characters looks answered and says nothing.
//   5. TRANSLATIONS ARE FLAGGED. A translation of recalled material is recalled
//      material in another language.
//   6. RECALL IS COMPLIANCE-GATED, and more narrowly than publishing.
//   7. THE STAGE IS NOT FORCIBLY TRANSITIONED — see the engine's header. The
//      withdrawn stage is REPORTED so a person can take it with a signature.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const NOW = new Date("2026-06-15T10:00:00Z");
const GOOD_REASON = "Superseded safety information in section 4.4 of the label.";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  "base64",
);

async function defaultCodeTemplate(tdb: TenantDb, fx: InnovationFixture): Promise<number> {
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM approval_code_templates WHERE object_type_id = ? AND name = 'Default'",
    [fx.objectTypeId],
  );
  if (existing) return existing.id;
  return Number((await tdb.run(
    `INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter)
     VALUES (?, 'Default', '{BRAND}-{SEQ}', 1, 1)`,
    [fx.objectTypeId],
  )).lastInsertRowid);
}

async function publishedDocument(
  tdb: TenantDb, db: InnovationFixture & { db: import("../src/db/pg/index.js").Db },
): Promise<{ documentId: number; publicationId: number }> {
  const fx = db;
  await tdb.run(
    "INSERT INTO product_registrations (brand_id, country_code, is_registered) VALUES (?, 'IN', 1)",
    [fx.brands.alpha],
  );
  const documentId = await makeDocument(tdb, fx, {
    stageId: fx.stages.approved, createdBy: fx.users.author,
    brandId: fx.brands.alpha, documentTypeId: fx.contentTypes.brochure,
    targetCountry: "IN", approvedAt: "2026-01-10 09:00:00",
  });
  const templateId = await defaultCodeTemplate(tdb, fx);
  await tdb.run(
    `INSERT INTO approval_codes
       (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
     VALUES (?, ?, ?, ?, '2026-01-10 09:00:00', '2027-01-10 09:00:00', 'active')`,
    [templateId, documentId, `ALPHA-${documentId}`, fx.users.medical],
  );
  await tdb.run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
     VALUES (?, 'artwork.png', 'image/png', ?, ?, ?)`,
    [documentId, `1/${documentId}/artwork.png`, TINY_PNG.length, fx.users.author],
  );
  const abs = path.join(UPLOADS_ROOT, "1", String(documentId), "artwork.png");
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, TINY_PNG);

  const portal = (await getChannelByCode(tdb, "brand_portal"))!;
  const result = await publishToChannel(
    db.db, tdb, 1, documentId, portal.id, fx.users.admin,
    { now: NOW, targetCountries: ["IN"] },
  );
  return { documentId, publicationId: result.publication_id };
}

describe("recall — what it actually withdraws", () => {
  it("recalls ACTIVE and SCHEDULED publications alike", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);

      // A second publication, scheduled for next month. Leaving this alone
      // would mean the recalled material publishes ITSELF in three weeks —
      // invisible, and the worst possible failure of this function.
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      const scheduled = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-07-15T09:00:00Z"), targetCountries: ["IN"] },
      );
      assert.equal(scheduled.status, "scheduled");

      const result = await recallContent(
        ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW },
      );

      assert.equal(result.publications_recalled, 2, "the scheduled one too");
      const publications = await listPublicationsForDocument(ctx.tdb, documentId);
      assert.equal(publications.length, 2, "nothing was deleted");
      for (const p of publications) {
        assert.equal(p.status, "recalled");
        assert.equal(p.recall_reason, GOOD_REASON);
        assert.equal(p.recalled_by, ctx.users.admin);
        assert.ok(p.recalled_at);
        // The market record survives intact — this is exactly when it is asked
        // for.
        assert.ok(p.approval_code.length > 0);
      }
    });
  });

  it("reports every channel action as manual, because nothing here can perform one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);

      const result = await recallContent(
        ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW },
      );

      assert.equal(result.actions_taken.length, 1);
      const action = result.actions_taken[0];
      assert.equal(action.channel_code, "brand_portal");
      // There is no live portal integration to call. Claiming otherwise would
      // tell a compliance officer the material is gone when it is not.
      assert.equal(action.performed_by, "manual_action_required");
      assert.match(action.action, /brand portal/i);
      assert.deepEqual(result.channels_affected, ["Brand Portal"]);

      // The instruction is recorded on the tracking row too, so it survives the
      // browser tab being closed.
      const tracking = await ctx.tdb.all<{ action: string; metadata: Record<string, unknown> }>(
        "SELECT action, metadata FROM distribution_tracking WHERE action = 'recalled'",
      );
      assert.equal(tracking.length, 1);
      assert.equal(tracking[0].metadata.performed_by, "manual_action_required");
      assert.equal(tracking[0].metadata.reason, GOOD_REASON);
    });
  });

  it("refuses a reason too short to mean anything, and an unknown urgency", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);

      await assert.rejects(
        () => recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
          { reason: "bad", urgency: "immediate", now: NOW }),
        (e: unknown) => e instanceof RecallError && e.code === "reason_too_short",
      );
      assert.ok(MIN_RECALL_REASON >= 20);

      await assert.rejects(
        () => recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
          { reason: GOOD_REASON, urgency: "whenever", now: NOW }),
        (e: unknown) => e instanceof RecallError && e.code === "invalid_urgency",
      );

      // And a rejected recall changed nothing.
      const [pub] = await listPublicationsForDocument(ctx.tdb, documentId);
      assert.equal(pub.status, "active");
    });
  });

  it("refuses when there is nothing in market", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
      });
      await assert.rejects(
        () => recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
          { reason: GOOD_REASON, urgency: "immediate", now: NOW }),
        (e: unknown) => e instanceof RecallError && e.code === "nothing_to_recall",
      );
    });
  });

  it("rejects a replacement that is the document itself, or does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);
      await assert.rejects(
        () => recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
          reason: GOOD_REASON, urgency: "immediate",
          replacementDocumentId: documentId, now: NOW,
        }),
        (e: unknown) => e instanceof RecallError && e.code === "replacement_is_self",
      );
      await assert.rejects(
        () => recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
          reason: GOOD_REASON, urgency: "immediate",
          replacementDocumentId: 999999, now: NOW,
        }),
        (e: unknown) => e instanceof RecallError && e.code === "replacement_not_found",
      );
    });
  });
});

describe("recall — downstream effects", () => {
  it("flags the document and every translation of it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);
      await ctx.tdb.run(
        `INSERT INTO document_translations
           (source_document_id, target_language_code, target_language_label,
            target_country_code, translation_status)
         VALUES (?, 'hi', 'Hindi', 'IN', 'approved')`,
        [documentId],
      );

      const result = await recallContent(
        ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "end_of_day", now: NOW },
      );
      assert.equal(result.translations_flagged, 1);

      // A translation of recalled material IS recalled material.
      const t = await ctx.tdb.get<{ requires_update: boolean; update_reason: string }>(
        "SELECT requires_update, update_reason FROM document_translations WHERE source_document_id = ?",
        [documentId],
      );
      assert.equal(t!.requires_update, true);
      assert.match(t!.update_reason, /Source document recalled/);

      // The EXISTING needs_re_review pair, not a fourth parallel flag — the
      // document page already renders a banner from it.
      const doc = await ctx.tdb.get<{ needs_re_review: number; re_review_reason: string }>(
        "SELECT needs_re_review, re_review_reason FROM documents WHERE id = ?", [documentId],
      );
      assert.equal(doc!.needs_re_review, 1);
      assert.match(doc!.re_review_reason, /Recalled from distribution \(end_of_day\)/);
    });
  });

  it("REPORTS the withdrawn stage rather than forcing a transition into it", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);
      const before = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [documentId],
      );

      // Give the lifecycle a real Withdrawn stage.
      const stateId = Number((await ctx.tdb.run(
        "INSERT INTO document_states (name, slug, sort_order) VALUES ('Withdrawn', 'withdrawn', 99)",
      )).lastInsertRowid);
      const stageId = Number((await ctx.tdb.run(
        `INSERT INTO stages (lifecycle_id, name, slug, order_index, document_state_id)
         VALUES (?, 'Withdrawn', 'withdrawn', 99, ?)`,
        [ctx.lifecycleId, stateId],
      )).lastInsertRowid);

      const result = await recallContent(
        ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW },
      );

      assert.deepEqual(result.withdrawn_stage, { id: stageId, name: "Withdrawn" });
      // The stage is UNCHANGED. Writing current_stage_id directly would bypass
      // the e-signature capture and the document_transitions hash chain — an
      // unsigned, unchained state change in a 21 CFR Part 11 workflow.
      const after = await ctx.tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [documentId],
      );
      assert.equal(after!.current_stage_id, before!.current_stage_id);
      const transitions = await ctx.tdb.all(
        "SELECT id FROM document_transitions WHERE document_id = ?", [documentId],
      );
      assert.equal(transitions.length, 0, "no transition row was forged");
    });
  });

  it("counts the recipients it notified and writes an audit row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);

      // A second publication with a real audience, so there are recipients to
      // reach. A recall goes to everyone who RECEIVED it, not just the owner —
      // that is the difference between a recall and an expiry.
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      const list = await createDistributionList(ctx.tdb, { name: "Field", createdBy: ctx.users.admin });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "user", member_id: ctx.users.medical },
        { member_type: "user", member_id: ctx.users.regulatory },
      ]);
      await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"], distributionListId: list.id },
      );

      const result = await recallContent(
        ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW },
      );
      assert.equal(result.recipients_notified, 2);
      // Owner + actor + signers + admins/compliance officers.
      assert.ok(result.stakeholders_notified >= 2);

      const audit = await ctx.db.all<{ action: string; reason: string | null; target_id: number }>(
        "SELECT action, reason, target_id FROM system_audit_log WHERE action = 'content_recalled' ORDER BY id DESC LIMIT 1",
      );
      assert.equal(audit.length, 1);
      assert.equal(audit[0].target_id, documentId);
      assert.equal(audit[0].reason, GOOD_REASON);
    });
  });

  it("lists recalls newest-first with the document and channel named", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await publishedDocument(ctx.tdb, ctx);
      assert.deepEqual(await listRecalls(ctx.tdb), []);

      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW });

      const recalls = await listRecalls(ctx.tdb);
      assert.equal(recalls.length, 1);
      assert.equal(recalls[0].document_id, documentId);
      assert.equal(recalls[0].channel_name, "Brand Portal");
      assert.equal(recalls[0].recall_reason, GOOD_REASON);
      assert.equal(recalls[0].recalled_by_name, "Ada Admin");
    });
  });
});

describe("recall — authorization", () => {
  it("is limited to the compliance roles, more narrowly than publishing is", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // The author can publish their own material (it is their document); they
      // cannot declare that something already in market is a problem.
      assert.equal(await canRecall(ctx.tdb, ctx.users.author), false);
      assert.equal(await canRecall(ctx.tdb, ctx.users.medical), false);
      assert.equal(await canRecall(ctx.tdb, ctx.users.admin), true, "tenant-admin may");

      const complianceRole = Number((await ctx.tdb.run(
        "INSERT INTO roles (name, slug, description, is_system) VALUES ('Compliance Officer', 'compliance-officer', '', 0)",
      )).lastInsertRowid);
      await ctx.tdb.run(
        "INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)",
        [ctx.users.regulatory, complianceRole],
      );
      assert.equal(await canRecall(ctx.tdb, ctx.users.regulatory), true, "compliance-officer may");
    });
  });
});

describe("recall — content_recalled is a complete EventType", () => {
  it("is declared in all five registries", () => {
    assert.ok(isKnownEventType("content_recalled"));
    assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === "content_recalled"));
    assert.ok(TEMPLATE_TOKENS.content_recalled.some((t) => t.token === "recall_reason"));
    assert.ok(DEFAULT_EDIT_TEMPLATES.content_recalled.subjectTemplate.includes("RECALLED"));
    assert.equal(sampleContext("content_recalled").recall_urgency, "immediate");

    const push = buildPushPayload({
      eventType: "content_recalled", documentId: 1, context: { document_number: "X-1" },
    });
    assert.match(push.title, /URGENT/);
    assert.ok(push.body.includes("X-1"));
    assert.equal(push.body.includes("undefined"), false);
  });
});

describe("recall — the publication is still readable afterwards", () => {
  it("keeps the file, the code and the countries on a recalled publication", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId, publicationId } = await publishedDocument(ctx.tdb, ctx);
      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin,
        { reason: GOOD_REASON, urgency: "immediate", now: NOW });

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.status, "recalled");
      // Everything a regulator would ask about survives: what went out, under
      // which code, to which markets, and in what format.
      assert.ok(pub.published_file_path);
      assert.ok(pub.approval_code);
      assert.deepEqual(pub.target_countries, ["IN"]);
      assert.equal(pub.published_format, "png");
    });
  });
});
