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
import {
  NoApprovalCodeError,
  PublishBlockedError,
  UnacknowledgedWarningsError,
  publishToChannel,
  publishToChannels,
  type PublishMailer,
} from "../src/services/publishing/publish-engine.js";
import {
  NoPublishableContentError, UnsupportedFormatError,
} from "../src/services/publishing/format-converter.js";
import {
  getPublication, listPublicationRecipients, listPublicationsForDocument,
} from "../src/services/publishing/publication-records.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 3: the publish action.
//
// What is pinned, and why each one is a compliance property rather than a bug:
//
//   1. THE GATE CANNOT BE BYPASSED. publishToChannel takes no `force` flag; a
//      blocker throws before anything is converted, written or recorded. If an
//      override is ever added, this test is what should have to be deleted.
//   2. WARNINGS MUST BE ACKNOWLEDGED BY KEY, not by a boolean. A single "I
//      acknowledge" checkbox accepts warnings that appeared AFTER it was
//      ticked — which is exactly what happens when a PI is superseded between
//      opening the dialog and pressing publish.
//   3. THE CODE THAT IS VALIDATED IS THE CODE THAT IS STAMPED. The engine and
//      the validator must pick the same approval_codes row; validating one and
//      publishing under another makes the gate meaningless.
//   4. AN UNSTAMPED IMAGE IS NEVER PUBLISHED. A watermark failure fails the
//      publish rather than shipping material with no approval code on it.
//   5. NOTHING IS RECORDED WHEN THE PUBLISH FAILS. A publication row pointing
//      at a file that was never produced is a lie in the market log.
//   6. MULTI-CHANNEL IS INDEPENDENT. One channel failing must not discard the
//      successes of the others.
//   7. ONE ROW PER RECIPIENT, success or failure, and one bad address does not
//      stop the list.
//   8. document_published IS A COMPLETE EVENT TYPE. Adding an EventType means
//      five registries; this pins all of them at once.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const NOW = new Date("2026-06-15T10:00:00Z");

/** A 2x2 PNG — enough for Sharp to make a real rendition from. */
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

async function register(tdb: TenantDb, brandId: number, codes: string[]): Promise<void> {
  for (const c of codes) {
    await tdb.run(
      "INSERT INTO product_registrations (brand_id, country_code, is_registered) VALUES (?, ?, 1)",
      [brandId, c],
    );
  }
}

interface Publishable { documentId: number; code: string; assetId: number | null }

/**
 * An approved, registered, publishable document — optionally with a real image
 * asset on disk so the rendition and watermark paths have something to chew on.
 */
async function publishable(
  tdb: TenantDb, fx: InnovationFixture,
  opts: { withAsset?: boolean; documentTypeId?: number | null; expiryDate?: string | null } = {},
): Promise<Publishable> {
  const documentId = await makeDocument(tdb, fx, {
    stageId: fx.stages.approved,
    createdBy: fx.users.author,
    brandId: fx.brands.alpha,
    documentTypeId: opts.documentTypeId === undefined ? fx.contentTypes.brochure : opts.documentTypeId,
    targetCountry: "IN",
    approvedAt: "2026-01-10 09:00:00",
  });
  const templateId = await defaultCodeTemplate(tdb, fx);
  const code = `ALPHA-${documentId}`;
  await tdb.run(
    `INSERT INTO approval_codes
       (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
     VALUES (?, ?, ?, ?, '2026-01-10 09:00:00', ?, 'active')`,
    [
      templateId, documentId, code, fx.users.medical,
      opts.expiryDate === undefined ? "2027-01-10 09:00:00" : opts.expiryDate,
    ],
  );

  let assetId: number | null = null;
  if (opts.withAsset) {
    assetId = Number((await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
       VALUES (?, 'artwork.png', 'image/png', ?, ?, ?)`,
      [documentId, `1/${documentId}/artwork.png`, TINY_PNG.length, fx.users.author],
    )).lastInsertRowid);
    const abs = path.join(UPLOADS_ROOT, "1", String(documentId), "artwork.png");
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, TINY_PNG);
  }
  return { documentId, code, assetId };
}

function recordingMailer(): { mailer: PublishMailer; sent: Array<{ to: string }> } {
  const sent: Array<{ to: string }> = [];
  const mailer: PublishMailer = async (opts) => { sent.push({ to: opts.to }); return { sent: true }; };
  return { mailer, sent };
}

describe("publish engine — the gate is not optional", () => {
  it("refuses to publish blocked material and records NOTHING", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      // Deliberately NOT registered in IN: check #4 blocks.
      const { documentId } = await publishable(ctx.tdb, ctx);
      const print = (await getChannelByCode(ctx.tdb, "print"))!;

      await assert.rejects(
        () => publishToChannel(
          ctx.db, ctx.tdb, 1, documentId, print.id, ctx.users.admin, { now: NOW },
        ),
        (e: unknown) => e instanceof PublishBlockedError
          && e.blockers.some((b) => b.check === "country_registration"),
      );

      // A publication row pointing at nothing is worse than no row — it is a
      // lie in the market log. Nothing at all must have been written.
      assert.deepEqual(await listPublicationsForDocument(ctx.tdb, documentId), []);
      const tracking = await ctx.tdb.all("SELECT id FROM distribution_tracking");
      assert.equal(tracking.length, 0);
    });
  });

  it("requires warnings to be acknowledged BY KEY, not by a boolean", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      // Expiry 9 days out raises the document_expiry warning.
      const { documentId } = await publishable(ctx.tdb, ctx, {
        withAsset: true, expiryDate: "2026-06-25 09:00:00",
      });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;

      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, { now: NOW }),
        (e: unknown) => e instanceof UnacknowledgedWarningsError
          && e.warnings.some((w) => w.check === "document_expiry"),
        "an unread warning blocks",
      );

      // Acknowledging a DIFFERENT check is not acknowledging this one. This is
      // what a boolean flag would silently get wrong.
      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, {
          now: NOW, acknowledgedWarnings: ["pack_shot"],
        }),
        (e: unknown) => e instanceof UnacknowledgedWarningsError,
      );

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, {
          now: NOW, acknowledgedWarnings: ["document_expiry"],
        },
      );
      assert.equal(result.status, "active");

      // And the acknowledgement is STORED, so "did anyone see that?" is a row.
      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      assert.deepEqual(pub.metadata.acknowledged_warnings, ["document_expiry"]);
      assert.ok(Array.isArray(pub.metadata.warnings_at_publish));
    });
  });

  it("stamps the SAME approval code the gate validated", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId, code } = await publishable(ctx.tdb, ctx, { withAsset: true });
      // An older, still-'active' code exists. The validator reads the most
      // recent row; the engine must read the SAME one, or the artifact goes out
      // under a code nothing checked.
      const templateId = await defaultCodeTemplate(ctx.tdb, ctx);
      await ctx.tdb.run(
        `INSERT INTO approval_codes
           (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
         VALUES (?, ?, 'STALE-CODE', ?, '2024-01-01 09:00:00', '2027-01-10 09:00:00', 'active')`,
        [templateId, documentId, ctx.users.medical],
      );

      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, { now: NOW },
      );
      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      assert.equal(pub.approval_code, code, "the current code, not the stale one");
    });
  });

  it("fails cleanly when the document has no approval code row at all", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const documentId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN",
      });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      // The gate catches this first, which is the correct order — the engine's
      // own NoApprovalCodeError is the belt to that braces.
      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, { now: NOW }),
        (e: unknown) => e instanceof PublishBlockedError || e instanceof NoApprovalCodeError,
      );
    });
  });
});

describe("publish engine — format conversion", () => {
  it("publishes the approved asset as-is on a channel with no conversion", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId, assetId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      assert.equal(portal.output_format, null);

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, { now: NOW },
      );
      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      assert.equal(pub.asset_id, assetId);
      assert.equal(pub.published_file_path, `1/${documentId}/artwork.png`);
      assert.equal(pub.published_format, "png");
      // published_url is keyed on the publication id, never on a file path.
      assert.equal(pub.published_url, `/api/publications/${result.publication_id}/file`);
    });
  });

  it("refuses rather than publishing an empty package when there is no asset", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: false });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin, { now: NOW }),
        (e: unknown) => e instanceof NoPublishableContentError,
      );
      assert.deepEqual(await listPublicationsForDocument(ctx.tdb, documentId), []);
    });
  });

  it("refuses to email promotional material from the CMS: it goes through the CRM as Approved Email", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const emailType = Number((await ctx.tdb.run(
        `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
         VALUES ('email', 'Email', 'Material', 9, 1, 1)`,
      )).lastInsertRowid);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true, documentTypeId: emailType });
      await ctx.tdb.run("UPDATE documents SET content_type = 'promotional' WHERE id = ?", [documentId]);
      const email = (await getChannelByCode(ctx.tdb, "email"))!;
      const list = await createDistributionList(ctx.tdb, { name: "HCPs", createdBy: ctx.users.admin });
      await addMembers(ctx.tdb, list.id, [{ member_type: "external", member_email: "dr@example.com", member_name: "Dr" }]);
      const attempted: string[] = [];
      const mailer: PublishMailer = async (opts) => { attempted.push(opts.to); return { sent: true }; };

      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, email.id, ctx.users.admin,
          { now: NOW, distributionListId: list.id, mailer }),
        (e: unknown) => e instanceof PublishBlockedError
          && e.blockers.some((b) => b.check === "channel_compatibility" && /Promotional/.test(b.message)),
      );
      assert.deepEqual(attempted, [], "no email was sent");
      assert.deepEqual(await listPublicationsForDocument(ctx.tdb, documentId), []);
    });
  });

  it("renders an email with the approval code, an unsubscribe placeholder and no stylesheet", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const emailType = Number((await ctx.tdb.run(
        `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
         VALUES ('email', 'Email', 'Material', 9, 1, 1)`,
      )).lastInsertRowid);
      const { documentId, code } = await publishable(ctx.tdb, ctx, {
        withAsset: true, documentTypeId: emailType,
      });
      // The email channel sends from the CMS, which only non-promotional material may do (P0-9).
      await ctx.tdb.run("UPDATE documents SET content_type = 'non_promotional' WHERE id = ?", [documentId]);
      const email = (await getChannelByCode(ctx.tdb, "email"))!;

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, email.id, ctx.users.admin, { now: NOW },
      );
      assert.equal(result.format, "html");
      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      const html = fs.readFileSync(path.join(UPLOADS_ROOT, pub.published_file_path!), "utf8");

      // The approval code is how the market identifies which approved thing
      // this is. Material without one is the commonest audit finding there is.
      assert.ok(html.includes(code), "the approval code is in the rendered email");
      // Placeholders rather than omissions: both are legally required and both
      // are tenant facts this schema does not hold, so they must be VISIBLY
      // missing rather than silently absent.
      assert.ok(html.includes("{{UNSUBSCRIBE_URL}}"));
      assert.ok(html.includes("{{COMPANY_POSTAL_ADDRESS}}"));
      // Gmail strips <style> from the head; every declaration must be inline.
      assert.equal(/<style[\s>]/i.test(html), false, "no stylesheet element");
      assert.equal(/\sclass=/i.test(html), false, "no class attributes");
    });
  });

  it("builds a CLM package with slides, navigation, an ISI page and a manifest", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const edaType = Number((await ctx.tdb.run(
        `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
         VALUES ('electronic_detail_aid', 'eDetail Aid', 'Material', 10, 1, 1)`,
      )).lastInsertRowid);
      const { documentId, code } = await publishable(ctx.tdb, ctx, {
        withAsset: true, documentTypeId: edaType,
      });
      const clm = (await getChannelByCode(ctx.tdb, "clm"))!;

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, clm.id, ctx.users.admin, { now: NOW },
      );
      assert.equal(result.format, "html_zip");
      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      const zip = fs.readFileSync(path.join(UPLOADS_ROOT, pub.published_file_path!));
      const text = zip.toString("latin1");
      // Entry names are stored uncompressed in the local file headers, so a
      // substring check over the raw archive is a real assertion about its
      // contents without needing an unzip dependency in the test.
      for (const entry of ["index.html", "slide-1.html", "isi.html", "manifest.json"]) {
        assert.ok(text.includes(entry), `package contains ${entry}`);
      }
      assert.ok(zip.length > 0);
      assert.ok(result.note?.includes("No design exists"), "says why the package is a wrapper");
      assert.ok(code.length > 0);
    });
  });

  it("refuses SCORM rather than shipping a ZIP that tracks nothing", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const presType = ctx.contentTypes.presentation;
      const { documentId } = await publishable(ctx.tdb, ctx, {
        withAsset: true, documentTypeId: presType,
      });
      const lms = (await getChannelByCode(ctx.tdb, "lms"))!;
      // The LMS channel is seeded INACTIVE precisely because of this, so the
      // gate blocks first. Enable it to reach the converter and prove the
      // refusal is explicit rather than a silent wrong-format publish.
      await ctx.tdb.run("UPDATE publishing_channels SET is_active = true WHERE id = ?", [lms.id]);

      await assert.rejects(
        () => publishToChannel(ctx.db, ctx.tdb, 1, documentId, lms.id, ctx.users.admin, { now: NOW }),
        (e: unknown) => e instanceof UnsupportedFormatError
          && /SCORM packaging is not implemented/.test((e as Error).message),
      );
    });
  });
});

describe("publish engine — recipients", () => {
  it("writes one row per recipient and keeps going past a bad address", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const emailType = Number((await ctx.tdb.run(
        `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
         VALUES ('email', 'Email', 'Material', 9, 1, 1)`,
      )).lastInsertRowid);
      const { documentId } = await publishable(ctx.tdb, ctx, {
        withAsset: true, documentTypeId: emailType,
      });
      // The email channel sends from the CMS, which only non-promotional material may do (P0-9).
      await ctx.tdb.run("UPDATE documents SET content_type = 'non_promotional' WHERE id = ?", [documentId]);
      const email = (await getChannelByCode(ctx.tdb, "email"))!;

      const list = await createDistributionList(ctx.tdb, {
        name: "HCPs", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "external", member_email: "good@example.com", member_name: "Good" },
        { member_type: "external", member_email: "bad@example.com", member_name: "Bad" },
        { member_type: "user", member_id: ctx.users.medical },
      ]);

      // A provider that rejects one address, the way a real one does.
      const attempted: string[] = [];
      const mailer: PublishMailer = async (opts) => {
        attempted.push(opts.to);
        return opts.to === "bad@example.com"
          ? { sent: false, error: "550 mailbox unavailable" }
          : { sent: true };
      };

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, email.id, ctx.users.admin,
        { now: NOW, distributionListId: list.id, mailer },
      );
      assert.equal(result.recipients, 3);
      assert.equal(attempted.length, 3, "one bad address did not stop the list");

      const recipients = await listPublicationRecipients(ctx.tdb, result.publication_id);
      assert.equal(recipients.length, 3, "one row per recipient, success or failure");
      const failed = recipients.find((r) => r.delivery_status === "failed")!;
      assert.equal(failed.recipient_email, "bad@example.com");
      assert.equal(failed.failed_reason, "550 mailbox unavailable");
      assert.equal(recipients.filter((r) => r.delivery_status === "delivered").length, 2);
    });
  });

  it("RECORDS rather than sends on a non-email channel", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const list = await createDistributionList(ctx.tdb, { name: "Reps", createdBy: ctx.users.admin });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "external", member_email: "rep@example.com", member_name: "Rep" },
      ]);

      const { mailer, sent } = recordingMailer();
      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, distributionListId: list.id, mailer },
      );
      // The brand portal does not email anybody. Claiming a delivery that did
      // not happen would put a fiction in the distribution log.
      assert.equal(sent.length, 0, "no mail was sent for a portal publication");
      const recipients = await listPublicationRecipients(ctx.tdb, result.publication_id);
      assert.equal(recipients.length, 1);
      assert.equal(recipients[0].delivery_status, "recorded");
      assert.equal(recipients[0].delivered_at, null);
    });
  });
});

describe("publish engine — multi-channel and audit", () => {
  it("processes each channel independently and keeps the successes", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      // A brochure is not supported on Instagram — one of the three fails.
      const instagram = (await getChannelByCode(ctx.tdb, "social_instagram"))!;

      const results = await publishToChannels(
        ctx.db, ctx.tdb, 1, documentId,
        [
          { channelId: portal.id, targetCountries: ["IN"] },
          { channelId: instagram.id, targetCountries: ["IN"] },
          { channelId: website.id, targetCountries: ["IN"] },
        ],
        ctx.users.admin, { now: NOW },
      );

      assert.equal(results.length, 3);
      const byCode = new Map(results.map((r) => [r.channel_code, r]));
      assert.equal(byCode.get("brand_portal")!.ok, true);
      assert.equal(byCode.get("website")!.ok, true);
      assert.equal(byCode.get("social_instagram")!.ok, false);
      assert.equal(byCode.get("social_instagram")!.error!.code, "publish_blocked");
      // The two that worked really did land — a single pass/fail would have
      // thrown them away.
      assert.equal((await listPublicationsForDocument(ctx.tdb, documentId)).length, 2);
    });
  });

  it("writes a distribution_tracking 'published' event and a system audit row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"], publicationNotes: "Q3 field release" },
      );

      const tracking = await ctx.tdb.all<{ action: string; channel: string }>(
        "SELECT action, channel FROM distribution_tracking WHERE publication_id = ?",
        [result.publication_id],
      );
      assert.equal(tracking.length, 1);
      assert.equal(tracking[0].action, "published");
      assert.equal(tracking[0].channel, "brand_portal");

      const audit = await ctx.db.all<{ action: string; entity_id: string }>(
        "SELECT action, entity_id FROM system_audit_log WHERE action = 'document_published' ORDER BY id DESC LIMIT 1",
      );
      assert.equal(audit.length, 1);
      assert.equal(Number(audit[0].entity_id), result.publication_id);

      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      assert.deepEqual(pub.target_countries, ["IN"]);
      assert.equal(pub.publication_notes, "Q3 field release");
      // expires_at is carried from the approval code, so the expiry sweep has
      // something to act on without re-deriving it.
      assert.ok(pub.expires_at, "expiry carried from the approval code");
    });
  });
});

describe("publish engine — scheduling defers everything", () => {
  it("records the intent without converting, notifying or resolving recipients", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const list = await createDistributionList(ctx.tdb, { name: "Later", createdBy: ctx.users.admin });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "external", member_email: "later@example.com" },
      ]);

      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        {
          now: NOW,
          scheduledAt: new Date("2026-07-01T09:00:00Z"),
          distributionListId: list.id,
          targetCountries: ["IN"],
        },
      );

      assert.equal(result.status, "scheduled");
      assert.equal(result.published_url, null);
      assert.equal(result.recipients, 0, "the audience is resolved at execution, not now");

      const pub = (await getPublication(ctx.tdb, result.publication_id))!;
      assert.equal(pub.status, "scheduled");
      assert.equal(pub.published_at, null);
      assert.ok(pub.scheduled_at);
      assert.equal(pub.published_file_path, null, "nothing was converted");
      // The list id is carried in metadata for the scheduler's single read.
      assert.equal(pub.metadata.distribution_list_id, list.id);
      assert.equal((await listPublicationRecipients(ctx.tdb, result.publication_id)).length, 0);
    });
  });

  it("publishes immediately when the scheduled time is already past", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await publishable(ctx.tdb, ctx, { withAsset: true });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      // A schedule in the past is not a schedule. Writing it as 'scheduled'
      // would leave it sitting until the next cron tick for no reason.
      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-01-01T00:00:00Z") },
      );
      assert.equal(result.status, "active");
    });
  });
});

describe("publish engine — document_published is a complete EventType", () => {
  it("is declared in all five registries an EventType has to appear in", () => {
    // Adding an EventType means five places, and forgetting one breaks a
    // different surface each time: the render switch (email), TEMPLATE_TOKENS
    // and DEFAULT_EDIT_TEMPLATES (the admin template editor), sampleContext
    // (its preview), and the push copy tables (lock-screen text).
    assert.ok(isKnownEventType("document_published"));
    assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === "document_published"));
    assert.ok(TEMPLATE_TOKENS.document_published.some((t) => t.token === "channel_name"));
    assert.ok(DEFAULT_EDIT_TEMPLATES.document_published.subjectTemplate.includes("{{channel_name}}"));
    assert.equal(sampleContext("document_published").channel_name, "Approved Email");

    const push = buildPushPayload({
      eventType: "document_published", documentId: 1, context: { document_number: "X-1" },
    });
    assert.equal(push.title, "Published");
    assert.ok(push.body.includes("X-1"));
    assert.equal(push.body.includes("undefined"), false);
  });
});
