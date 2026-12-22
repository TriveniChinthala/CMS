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
import { publishToChannel } from "../src/services/publishing/publish-engine.js";
import {
  EXPIRY_THRESHOLDS, ExtendError, checkPublicationExpiry, extendPublication,
  runPublicationExpiry,
} from "../src/services/publishing/expiry-publisher.js";
import { getPublication } from "../src/services/publishing/publication-records.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 5: publication expiry.
//
// The properties that matter:
//
//   1. EXPIRED MATERIAL LEAVES THE MARKET WITHOUT ANYONE DOING ANYTHING. That
//      is the entire feature — an expiry that needs a human is an expiry that
//      does not happen.
//   2. EACH THRESHOLD FIRES ONCE. The sweep runs nightly; without the metadata
//      flags a 90-day window would send ninety identical emails.
//   3. A PUBLICATION CANNOT OUTLIVE ITS APPROVAL. extendPublication refuses to
//      push past the approval code's own expiry, or to extend at all on a
//      revoked/superseded code. Otherwise the extension is a way to put
//      unapproved material in market with a row asserting the opposite — the
//      ten-check gate defeated from behind.
//   4. EXTENDING CLEARS THE THRESHOLD FLAGS, so the warnings fire again against
//      the new date rather than never again.
//   5. IT DOES NOT TOUCH documents.is_expired. That belongs to
//      services/expiry.ts and the two sweeps are independent.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => {
  // MUST clean up after itself. tenant_settings.tenant_id is a bare PRIMARY KEY
  // with NO foreign key to tenants (001_baseline), so the fixture's
  // `TRUNCATE tenants RESTART IDENTITY CASCADE` never reaches it. A row left
  // here for tenant 1 then collides on the primary key with the next suite that
  // creates a tenant — RESTART IDENTITY hands out the same low id again — and
  // takes that whole suite down with a duplicate-key error in its before hook.
  // Found exactly that way: this file broke storageConfig.test.ts.
  await pool.query("DELETE FROM tenant_settings WHERE tenant_id = 1").catch(() => undefined);
  await pool.end().catch(() => undefined);
});

const NOW = new Date("2026-06-15T10:00:00Z");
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

/**
 * A live publication whose approval expires when we say.
 *
 * Published through the real engine so expires_at is carried from the approval
 * code the way production does it — a fixture that wrote the column directly
 * would not catch that link breaking.
 *
 * `publicationExpiresAt` moves the PUBLICATION's expiry afterwards, for the
 * tests that need one already in the past. It cannot be done by back-dating the
 * approval instead, for two independent reasons: the gate refuses to publish
 * expired material in the first place (which is correct, and is what feature 2
 * pins), and approval_codes.expiry_date is guarded by the append-only trigger
 * from migration 002.
 */
async function livePublication(
  ctx: InnovationFixture & { tdb: TenantDb; db: import("../src/db/pg/index.js").Db },
  opts: {
    approvalExpiry: string;
    codeStatus?: string;
    publicationExpiresAt?: string;
  } = { approvalExpiry: "2027-01-10 09:00:00" },
): Promise<{ documentId: number; publicationId: number }> {
  const { tdb } = ctx;
  await tdb.run(
    "INSERT INTO product_registrations (brand_id, country_code, is_registered) VALUES (?, 'IN', 1)",
    [ctx.brands.alpha],
  );
  const documentId = await makeDocument(tdb, ctx, {
    stageId: ctx.stages.approved, createdBy: ctx.users.author,
    brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
    targetCountry: "IN", approvedAt: "2026-01-10 09:00:00",
  });
  const templateId = await defaultCodeTemplate(tdb, ctx);
  await tdb.run(
    `INSERT INTO approval_codes
       (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
     VALUES (?, ?, ?, ?, '2026-01-10 09:00:00', ?, ?)`,
    [
      templateId, documentId, `ALPHA-${documentId}`, ctx.users.medical,
      opts.approvalExpiry, opts.codeStatus ?? "active",
    ],
  );
  await tdb.run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
     VALUES (?, 'artwork.png', 'image/png', ?, ?, ?)`,
    [documentId, `1/${documentId}/artwork.png`, TINY_PNG.length, ctx.users.author],
  );
  const abs = path.join(UPLOADS_ROOT, "1", String(documentId), "artwork.png");
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, TINY_PNG);

  const portal = (await getChannelByCode(tdb, "brand_portal"))!;
  const result = await publishToChannel(
    ctx.db, tdb, 1, documentId, portal.id, ctx.users.admin,
    {
      now: NOW, targetCountries: ["IN"],
      // A near expiry raises the document_expiry warning; acknowledge it so the
      // fixture is about expiry behaviour rather than about the gate.
      acknowledgedWarnings: ["document_expiry"],
    },
  );
  if (opts.publicationExpiresAt) {
    await tdb.run(
      "UPDATE publication_records SET expires_at = CAST(? AS timestamptz) WHERE id = ?",
      [opts.publicationExpiresAt, result.publication_id],
    );
  }
  return { documentId, publicationId: result.publication_id };
}

describe("publication expiry — the sweep", () => {
  it("carries the approval's expiry onto the publication at publish time", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2026-08-01 09:00:00" });
      const pub = (await getPublication(ctx.tdb, publicationId))!;
      // The sweep is one indexed comparison on this column rather than a join
      // back to approval_codes. If this link ever breaks, nothing expires and
      // nothing complains.
      assert.ok(pub.expires_at);
      assert.equal(new Date(pub.expires_at!).toISOString().slice(0, 10), "2026-08-01");
    });
  });

  it("unpublishes a publication whose approval has passed, with a tracking row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00", publicationExpiresAt: "2026-06-01T09:00:00Z",
      });

      const result = await checkPublicationExpiry(ctx.db, 1, NOW);
      assert.equal(result.expired, 1);

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.status, "expired");
      // Nothing is deleted — the market record stays answerable.
      assert.ok(pub.published_file_path);
      assert.ok(pub.approval_code);

      const tracking = await ctx.tdb.all<{ action: string; metadata: Record<string, unknown> }>(
        "SELECT action, metadata FROM distribution_tracking WHERE publication_id = ? AND action = 'expired'",
        [publicationId],
      );
      assert.equal(tracking.length, 1);
      // Unlike a recall, this one really WAS performed by the system.
      assert.equal(tracking[0].metadata.performed_by, "system");
    });
  });

  it("leaves documents.is_expired alone — that is a different sweep's job", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId } = await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00", publicationExpiresAt: "2026-06-01T09:00:00Z",
      });
      await checkPublicationExpiry(ctx.db, 1, NOW);
      const doc = await ctx.tdb.get<{ is_expired: number }>(
        "SELECT is_expired FROM documents WHERE id = ?", [documentId],
      );
      // services/expiry.ts owns documents.is_expired. A publication leaving the
      // market and a document no longer being distributable are independent
      // facts about different rows.
      assert.equal(doc!.is_expired, 0);
    });
  });

  it("is idempotent — a second sweep expires nothing further", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00", publicationExpiresAt: "2026-06-01T09:00:00Z",
      });
      assert.equal((await checkPublicationExpiry(ctx.db, 1, NOW)).expired, 1);
      // The job runs nightly. Without the status predicate it would rewrite and
      // re-notify the same rows every night for ever.
      assert.equal((await checkPublicationExpiry(ctx.db, 1, NOW)).expired, 0);
    });
  });

  it("warns once per threshold, not once per nightly run", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      // The 90-day setting is written EXPLICITLY rather than left to its
      // default, because tenant_settings.tenant_id is a bare PRIMARY KEY with
      // NO foreign key to tenants (001_baseline), so the fixture's
      // `TRUNCATE tenants CASCADE` does not reach it — a row written by the
      // opt-out test below survives into the next run of this one.
      await ctx.db.run(
        `INSERT INTO tenant_settings (tenant_id, publication_expiry_warn_90) VALUES (1, true)
         ON CONFLICT (tenant_id) DO UPDATE SET publication_expiry_warn_90 = true`,
      );
      // 20 days out: inside 90 and 30, outside 7.
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2026-07-05 09:00:00" });

      const first = await checkPublicationExpiry(ctx.db, 1, NOW);
      assert.equal(first.warned, 2, "the 90 and 30 day thresholds both crossed");

      const second = await checkPublicationExpiry(ctx.db, 1, NOW);
      assert.equal(second.warned, 0, "a second run the same night sends nothing");

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.metadata.expiry_notified_90, true);
      assert.equal(pub.metadata.expiry_notified_30, true);
      assert.equal(pub.metadata.expiry_notified_7, undefined, "7 has not been crossed yet");

      // Five days later the 7-day threshold crosses and fires — once.
      const later = new Date("2026-07-01T10:00:00Z");
      assert.equal((await checkPublicationExpiry(ctx.db, 1, later)).warned, 1);
      assert.equal((await checkPublicationExpiry(ctx.db, 1, later)).warned, 0);
    });
  });

  it("honours the tenant's opt-out of the 90-day warning", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await ctx.db.run(
        `INSERT INTO tenant_settings (tenant_id, publication_expiry_warn_90) VALUES (1, false)
         ON CONFLICT (tenant_id) DO UPDATE SET publication_expiry_warn_90 = false`,
      );
      // 60 days out: inside 90 only.
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2026-08-14 09:00:00" });
      assert.equal((await checkPublicationExpiry(ctx.db, 1, NOW)).warned, 0);
      const pub = (await getPublication(ctx.tdb, publicationId))!;
      // Not flagged either — turning the threshold back on must make it fire.
      assert.equal(pub.metadata.expiry_notified_90, undefined);
    });
  });

  it("leaves a publication that is not yet close to expiry entirely alone", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2027-06-01 09:00:00" });
      const result = await checkPublicationExpiry(ctx.db, 1, NOW);
      assert.deepEqual(result, { expired: 0, warned: 0, documentsAffected: [] });
      assert.equal((await getPublication(ctx.tdb, publicationId))!.status, "active");
    });
  });

  it("sweeps every tenant that has live publications", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00", publicationExpiresAt: "2026-06-01T09:00:00Z",
      });
      const result = await runPublicationExpiry(ctx.db, NOW);
      assert.equal(result.expired, 1);
    });
  });

  it("declares 90/30/7 as calendar-day thresholds", () => {
    // Calendar, not working, days — a piece of promotional material is just as
    // live on a Sunday. services/expiry.ts uses working days because ITS
    // thresholds are about getting a re-approval through MLR.
    assert.deepEqual([...EXPIRY_THRESHOLDS], [90, 30, 7]);
  });
});

describe("publication expiry — extension", () => {
  it("pushes the expiry out and clears the threshold flags", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2027-01-10 09:00:00" });
      // Publish it near expiry first so a flag actually gets set.
      await ctx.tdb.run(
        "UPDATE publication_records SET expires_at = CAST('2026-07-05T09:00:00Z' AS timestamptz) WHERE id = ?",
        [publicationId],
      );
      await checkPublicationExpiry(ctx.db, 1, NOW);
      assert.equal((await getPublication(ctx.tdb, publicationId))!.metadata.expiry_notified_30, true);

      const result = await extendPublication(
        ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
        { newExpiryDate: "2026-12-01T00:00:00Z", reason: "Campaign extended to year end." },
        NOW,
      );
      assert.equal(new Date(result.new_expires_at).toISOString().slice(0, 10), "2026-12-01");

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      // The flags MUST clear, or the warnings never fire again against the new
      // date and the material silently expires with no notice at all.
      assert.equal(pub.metadata.expiry_notified_30, undefined);
      assert.equal(pub.metadata.expiry_notified_90, undefined);

      const audit = await ctx.db.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE action = 'publication_expiry_extended' ORDER BY id DESC LIMIT 1",
      );
      assert.equal(audit.length, 1);
    });
  });

  it("REFUSES to extend beyond the approval code's own expiry", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, { approvalExpiry: "2026-09-01 09:00:00" });
      // This is the whole reason extension is a function rather than an
      // editable column: pushing past the approval would put UNAPPROVED
      // material in market with a database row asserting the opposite.
      await assert.rejects(
        () => extendPublication(
          ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "2027-01-01T00:00:00Z", reason: "We would like longer." }, NOW,
        ),
        (e: unknown) => e instanceof ExtendError && e.code === "exceeds_approval",
      );
      // Up to the approval's own date is fine.
      const ok = await extendPublication(
        ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
        { newExpiryDate: "2026-08-31T00:00:00Z", reason: "Right up to the approval." }, NOW,
      );
      assert.ok(ok.new_expires_at);
    });
  });

  it("refuses on a revoked approval, in the past, or with no reason", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId, publicationId } = await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00",
      });

      await assert.rejects(
        () => extendPublication(ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "2026-12-01T00:00:00Z", reason: "" }, NOW),
        (e: unknown) => e instanceof ExtendError && e.code === "reason_required",
      );
      await assert.rejects(
        () => extendPublication(ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "2026-01-01T00:00:00Z", reason: "Backdating." }, NOW),
        (e: unknown) => e instanceof ExtendError && e.code === "date_in_past",
      );
      await assert.rejects(
        () => extendPublication(ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "not a date", reason: "Typo." }, NOW),
        (e: unknown) => e instanceof ExtendError && e.code === "invalid_date",
      );

      await ctx.tdb.run(
        "UPDATE approval_codes SET status = 'revoked' WHERE document_id = ?", [documentId],
      );
      await assert.rejects(
        () => extendPublication(ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "2026-12-01T00:00:00Z", reason: "Still want it out there." }, NOW),
        (e: unknown) => e instanceof ExtendError && e.code === "approval_not_valid",
        "extending a revoked approval would be the gate defeated from behind",
      );
    });
  });

  it("refuses to extend a publication that is already out of market", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await livePublication(ctx, {
        approvalExpiry: "2027-01-10 09:00:00", publicationExpiresAt: "2026-06-01T09:00:00Z",
      });
      await checkPublicationExpiry(ctx.db, 1, NOW);
      await assert.rejects(
        () => extendPublication(ctx.db, ctx.tdb, 1, publicationId, ctx.users.admin,
          { newExpiryDate: "2026-12-01T00:00:00Z", reason: "Bring it back." }, NOW),
        (e: unknown) => e instanceof ExtendError && e.code === "not_extendable",
      );
    });
  });
});

describe("publication expiry — the two EventTypes are complete", () => {
  it("declares publication_expiring and publication_unpublished everywhere", () => {
    for (const key of ["publication_expiring", "publication_unpublished"] as const) {
      assert.ok(isKnownEventType(key));
      assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === key), `${key} in TEMPLATE_REGISTRY`);
      assert.ok(TEMPLATE_TOKENS[key].length > 0, `${key} in TEMPLATE_TOKENS`);
      assert.ok(DEFAULT_EDIT_TEMPLATES[key].subjectTemplate.length > 0);
      assert.ok(sampleContext(key).document_number);
      const push = buildPushPayload({ eventType: key, documentId: 1, context: { document_number: "X-1" } });
      assert.notEqual(push.title, "Sciagen CMS");
      assert.equal(push.body.includes("undefined"), false);
    }
    // They are SEPARATE keys on purpose: one has time left to act on, the other
    // is a statement that the material has already gone.
    assert.notEqual(
      DEFAULT_EDIT_TEMPLATES.publication_expiring.subjectTemplate,
      DEFAULT_EDIT_TEMPLATES.publication_unpublished.subjectTemplate,
    );
  });
});
