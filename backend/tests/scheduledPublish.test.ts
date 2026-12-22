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
import type { Db } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import { TEMPLATE_REGISTRY } from "../src/services/notifications.js";
import {
  TEMPLATE_TOKENS, DEFAULT_EDIT_TEMPLATES, sampleContext, isKnownEventType,
} from "../src/services/emailTemplates.js";
import { buildPushPayload } from "../src/services/pushNotifications.js";
import { ensurePublishingChannels, getChannelByCode } from "../src/services/publishing/channels.js";
import { publishToChannel } from "../src/services/publishing/publish-engine.js";
import {
  processScheduledPublications, processScheduledPublicationsForTenant,
} from "../src/services/publishing/scheduled-publisher.js";
import {
  getPublication, listPublicationsForDocument,
} from "../src/services/publishing/publication-records.js";
import {
  createDistributionList, addMembers,
} from "../src/services/publishing/distribution-lists.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 8: scheduled publishing.
//
// One property matters more than everything else here:
//
//   THE GATE IS RE-RUN AT EXECUTION TIME. A publication booked on the 1st for
//   the 15th was validated against the facts of the 1st, and seven of the ten
//   checks are about things that change on their own. A scheduler that trusted
//   the booking-time validation would be a way to publish revoked material by
//   scheduling it before the revocation — a hole in the compliance gate, not a
//   convenience. Tests: "refuses to publish material whose approval was revoked
//   after booking" and "treats a NEW warning as unacknowledged".
//
// And three supporting ones:
//
//   * ONE ROW, NOT TWO. The booked row becomes the live one; a second row would
//     leave a 'scheduled' record sitting behind a live one.
//   * A FAILURE IS TERMINAL AND ANNOUNCED. Leaving it 'scheduled' retries every
//     five minutes for ever; leaving it silently 'failed' means whoever booked
//     it finds out when someone asks why the campaign never went live.
//   * NOTHING DUE IS NOTHING DONE. The tick runs every five minutes and on
//     almost all of them must do nothing at all.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const BOOKED_AT = new Date("2026-06-01T10:00:00Z");
const DUE_AT = new Date("2026-06-15T09:00:00Z");
const AFTER_DUE = new Date("2026-06-15T09:04:00Z");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  "base64",
);

async function approvedDoc(
  ctx: InnovationFixture & { tdb: TenantDb; db: Db },
): Promise<number> {
  const { tdb } = ctx;
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM product_registrations WHERE brand_id = ? AND country_code = 'IN'",
    [ctx.brands.alpha],
  );
  if (!existing) {
    await tdb.run(
      "INSERT INTO product_registrations (brand_id, country_code, is_registered) VALUES (?, 'IN', 1)",
      [ctx.brands.alpha],
    );
  }
  const documentId = await makeDocument(tdb, ctx, {
    stageId: ctx.stages.approved, createdBy: ctx.users.author,
    brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
    targetCountry: "IN", approvedAt: "2026-05-10 09:00:00",
  });
  let templateId = (await tdb.get<{ id: number }>(
    "SELECT id FROM approval_code_templates WHERE object_type_id = ? AND name = 'Default'",
    [ctx.objectTypeId],
  ))?.id;
  if (!templateId) {
    templateId = Number((await tdb.run(
      `INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter)
       VALUES (?, 'Default', '{BRAND}-{SEQ}', 1, 1)`,
      [ctx.objectTypeId],
    )).lastInsertRowid);
  }
  await tdb.run(
    `INSERT INTO approval_codes
       (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
     VALUES (?, ?, ?, ?, '2026-05-10 09:00:00', '2027-05-10 09:00:00', 'active')`,
    [templateId, documentId, `ALPHA-${documentId}`, ctx.users.medical],
  );
  await tdb.run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
     VALUES (?, 'artwork.png', 'image/png', ?, ?, ?)`,
    [documentId, `1/${documentId}/artwork.png`, TINY_PNG.length, ctx.users.author],
  );
  const abs = path.join(UPLOADS_ROOT, "1", String(documentId), "artwork.png");
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, TINY_PNG);
  return documentId;
}

/** Book a publication for DUE_AT. */
async function schedule(
  ctx: InnovationFixture & { tdb: TenantDb; db: Db },
  documentId: number,
  opts: { distributionListId?: number } = {},
): Promise<number> {
  const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
  const result = await publishToChannel(
    ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
    {
      now: BOOKED_AT, scheduledAt: DUE_AT, targetCountries: ["IN"],
      distributionListId: opts.distributionListId ?? null,
      publicationNotes: "Booked for the campaign launch.",
    },
  );
  assert.equal(result.status, "scheduled");
  return result.publication_id;
}

describe("scheduled publish — the gate is re-run at execution time", () => {
  it("publishes a still-compliant booking into the SAME row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);

      const before = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(before.published_file_path, null, "nothing converted at booking time");

      const run = await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      assert.deepEqual(run, { processed: 1, published: 1, failed: 0 });

      // ONE row, not two: a second would leave a 'scheduled' record sitting
      // behind a live one and every "what is in market" query would have to
      // learn the difference.
      const all = await listPublicationsForDocument(ctx.tdb, documentId);
      assert.equal(all.length, 1);

      const after = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(after.status, "active");
      assert.ok(after.published_at, "published_at is stamped at execution");
      assert.ok(after.published_file_path, "the artifact was produced now, not at booking");
      assert.equal(after.published_url, `/api/publications/${publicationId}/file`);
      // The booking's own details survive.
      assert.deepEqual(after.target_countries, ["IN"]);
      assert.equal(after.publication_notes, "Booked for the campaign launch.");
      assert.ok(after.scheduled_at, "and the fact that it was scheduled");
    });
  });

  it("REFUSES material whose approval was revoked after it was booked", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);

      // Two weeks pass and the approval is revoked. Trusting the validation
      // done at booking time would make scheduling a way to publish revoked
      // material — a hole in the gate, not a convenience.
      await ctx.tdb.run(
        `UPDATE approval_codes SET status = 'revoked', revocation_reason = 'Safety signal'
          WHERE document_id = ?`,
        [documentId],
      );

      const run = await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      assert.deepEqual(run, { processed: 1, published: 0, failed: 1 });

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.status, "failed");
      assert.equal(pub.published_at, null, "nothing went out");
      assert.equal(pub.published_file_path, null, "nothing was even converted");
      assert.match(String(pub.metadata.failure_reason), /revoked: Safety signal/i);
      assert.ok(Array.isArray(pub.metadata.failure_blockers));
      assert.ok(pub.metadata.failed_at);
    });
  });

  it("treats a NEW warning as unacknowledged and refuses", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);

      // A PI is superseded after the booking. Nobody has seen that warning, so
      // treating the booking-time acknowledgement set as covering it would mean
      // publishing past a warning no human ever read.
      const oldPi = Number((await ctx.tdb.run(
        "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IN', '3.0', 'superseded')",
        [ctx.brands.alpha],
      )).lastInsertRowid);
      await ctx.tdb.run(
        `INSERT INTO pi_documents (brand_id, country_code, version, status, supersedes_pi_id)
         VALUES (?, 'IN', '4.0', 'active', ?)`,
        [ctx.brands.alpha, oldPi],
      );
      await ctx.tdb.run("UPDATE documents SET pi_document_id = ? WHERE id = ?", [oldPi, documentId]);

      const run = await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      assert.equal(run.failed, 1);

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.status, "failed");
      assert.match(
        String(pub.metadata.failure_reason),
        /New warning since this was scheduled/i,
      );
      assert.match(String(pub.metadata.failure_reason), /Current PI: v4\.0/);
    });
  });

  it("honours a warning that WAS acknowledged at booking time", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      // A PI that was already superseded when the booking was made, and which
      // the person booking it acknowledged. That is a warning somebody HAS
      // read, so it must not block at execution.
      const oldPi = Number((await ctx.tdb.run(
        "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IN', '3.0', 'superseded')",
        [ctx.brands.alpha],
      )).lastInsertRowid);
      await ctx.tdb.run(
        `INSERT INTO pi_documents (brand_id, country_code, version, status, supersedes_pi_id)
         VALUES (?, 'IN', '4.0', 'active', ?)`,
        [ctx.brands.alpha, oldPi],
      );
      await ctx.tdb.run("UPDATE documents SET pi_document_id = ? WHERE id = ?", [oldPi, documentId]);

      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const booked = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        {
          now: BOOKED_AT, scheduledAt: DUE_AT, targetCountries: ["IN"],
          acknowledgedWarnings: ["pi_currency"],
        },
      );
      assert.equal(booked.status, "scheduled");

      const run = await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      assert.equal(run.published, 1, "an acknowledged warning does not block");
      assert.equal((await getPublication(ctx.tdb, booked.publication_id))!.status, "active");
    });
  });
});

describe("scheduled publish — a concurrent run never gets a second send", () => {
  it("two overlapping ticks publish the same due row exactly once, not twice", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);

      // The scenario the scheduler's own docstring names as its real gap: a
      // conversion slow enough to still be running when the next 5-minute tick
      // fires would, before this fix, let both ticks find the same 'scheduled'
      // row and both publish it. Promise.all starts both sweeps against the
      // SAME still-'scheduled' row before either has touched it — both SELECTs
      // see 'scheduled', both proceed into conversion, and only one can win the
      // claiming UPDATE inside materialisePublication. The other must hit
      // PublicationAlreadyClaimedError and back out before deliverToList.
      const [runA, runB] = await Promise.all([
        processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE),
        processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE),
      ]);

      // Published exactly once across the two ticks combined, and the loser is
      // not recorded as a failure — it was correctly indistinguishable from
      // "somebody else already handled this."
      assert.equal(runA.published + runB.published, 1, "published exactly once across both ticks");
      assert.equal(runA.failed + runB.failed, 0, "the losing tick is not a failure");

      const pub = (await getPublication(ctx.tdb, publicationId))!;
      assert.equal(pub.status, "active");

      // The direct proof there was no double-send: exactly one 'published'
      // distribution_tracking row exists for this publication, not two — if
      // deliverToList had run twice, this would be 2 (and every recipient on
      // the list would have two emails in the outbox).
      const tracking = await ctx.tdb.all(
        "SELECT id FROM distribution_tracking WHERE publication_id = ? AND action = 'published'",
        [publicationId],
      );
      assert.equal(tracking.length, 1, "published exactly once, not twice");
    });
  });
});

describe("scheduled publish — failure handling", () => {
  it("does NOT retry a failed publication on the next tick", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      await schedule(ctx, documentId);
      await ctx.tdb.run(
        "UPDATE approval_codes SET status = 'revoked' WHERE document_id = ?", [documentId],
      );

      assert.equal((await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE)).failed, 1);
      // A blocked publication needs a person to fix something. Retrying would
      // send a fresh failure notification every five minutes for ever.
      const second = await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      assert.deepEqual(second, { processed: 0, published: 0, failed: 0 });
    });
  });

  it("writes a publish_failed tracking row and a failed audit entry", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);
      await ctx.tdb.run(
        "UPDATE approval_codes SET status = 'revoked' WHERE document_id = ?", [documentId],
      );
      await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);

      const tracking = await ctx.tdb.all<{ action: string; metadata: Record<string, unknown> }>(
        "SELECT action, metadata FROM distribution_tracking WHERE publication_id = ? AND action = 'publish_failed'",
        [publicationId],
      );
      assert.equal(tracking.length, 1);
      assert.ok(String(tracking[0].metadata.failure_reason).length > 0);

      const audit = await ctx.db.all<{ action: string; result: string; error_message: string }>(
        `SELECT action, result, error_message FROM system_audit_log
          WHERE action = 'scheduled_publish_failed' ORDER BY id DESC LIMIT 1`,
      );
      assert.equal(audit.length, 1);
      assert.equal(audit[0].result, "failed");
      assert.ok(audit[0].error_message.length > 0);
    });
  });
});

describe("scheduled publish — the tick", () => {
  it("does nothing at all when nothing is due", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const publicationId = await schedule(ctx, documentId);

      // The tick runs every five minutes; on almost all of them the answer is
      // "nobody", and it must cost nothing and change nothing.
      const early = new Date("2026-06-14T09:00:00Z");
      assert.deepEqual(
        await processScheduledPublicationsForTenant(ctx.db, 1, early),
        { processed: 0, published: 0, failed: 0 },
      );
      assert.equal((await getPublication(ctx.tdb, publicationId))!.status, "scheduled");
    });
  });

  it("resolves the distribution list at EXECUTION time, not booking time", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const list = await createDistributionList(ctx.tdb, {
        name: "Medical", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "role", member_id: ctx.roles.medical },
      ]);
      const publicationId = await schedule(ctx, documentId, { distributionListId: list.id });

      // Somebody joins the role between the booking and the send. The audience
      // a week on Tuesday is the audience a week on Tuesday — which is exactly
      // why the list id is carried in metadata and resolved here rather than
      // frozen into recipient rows at booking time.
      await ctx.tdb.run(
        "INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)",
        [ctx.users.regulatory, ctx.roles.medical],
      );

      await processScheduledPublicationsForTenant(ctx.db, 1, AFTER_DUE);
      const recipients = await ctx.tdb.all(
        "SELECT id FROM publication_recipients WHERE publication_id = ?", [publicationId],
      );
      assert.equal(recipients.length, 2, "the new role-holder is included");
    });
  });

  it("sweeps every tenant with something due", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      await schedule(ctx, documentId);
      const run = await processScheduledPublications(ctx.db, AFTER_DUE);
      assert.equal(run.published, 1);
    });
  });
});

describe("scheduled publish — scheduled_publish_failed is a complete EventType", () => {
  it("is declared in all five registries", () => {
    assert.ok(isKnownEventType("scheduled_publish_failed"));
    assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === "scheduled_publish_failed"));
    assert.ok(TEMPLATE_TOKENS.scheduled_publish_failed.some((t) => t.token === "failure_reason"));
    assert.ok(
      DEFAULT_EDIT_TEMPLATES.scheduled_publish_failed.subjectTemplate.includes("did NOT go out"),
    );
    assert.ok(sampleContext("scheduled_publish_failed").failure_reason);

    const push = buildPushPayload({
      eventType: "scheduled_publish_failed", documentId: 1, context: { document_number: "X-1" },
    });
    assert.equal(push.title, "Scheduled publish blocked");
    assert.ok(push.body.includes("X-1"));
    assert.equal(push.body.includes("undefined"), false);
  });
});
