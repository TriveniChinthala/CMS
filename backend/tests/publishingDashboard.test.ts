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
import { ensurePublishingChannels, getChannelByCode } from "../src/services/publishing/channels.js";
import { publishToChannel } from "../src/services/publishing/publish-engine.js";
import { recallContent } from "../src/services/publishing/recall-engine.js";
import {
  getPublishingDashboard, getPublishingPipeline,
} from "../src/services/publishing/publishing-analytics.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 6: the dashboard.
//
// An analytics screen's failure mode is being CONFIDENTLY WRONG, so what is
// pinned here is the counting rules rather than the rendering:
//
//   1. DOCUMENTS AND PUBLICATIONS ARE COUNTED SEPARATELY. publication_records
//      is an event log; one document on three channels is three rows. Reporting
//      "3 pieces of material live" when there is one is the single easiest way
//      to make this whole page lie.
//   2. THE PENDING QUEUE EXCLUDES SCHEDULED WORK. A document with a booked
//      publication is not pending; counting it would make the queue
//      permanently non-empty and therefore permanently ignored.
//   3. A RECALLED DOCUMENT GOES BACK INTO THE PENDING QUEUE. It is approved and
//      not in market again, which is exactly what the queue is for.
//   4. A MULTI-MARKET PUBLICATION COUNTS IN EVERY MARKET. Counting it once
//      against its first country silently under-reports every secondary one.
//   5. CHANNELS WITH NOTHING ON THEM STILL APPEAR. "We have never published to
//      the brand portal" is the finding the chart exists to surface, and a
//      GROUP BY over the log cannot show a zero.
//   6. EVERYTHING READS CLEANLY ON AN EMPTY TENANT.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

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

/** An approved, registered document with an asset — ready to publish. */
async function approvedDoc(
  ctx: InnovationFixture & { tdb: TenantDb; db: Db },
  countries: string[] = ["IN"],
): Promise<number> {
  const { tdb } = ctx;
  for (const c of countries) {
    const existing = await tdb.get<{ id: number }>(
      "SELECT id FROM product_registrations WHERE brand_id = ? AND country_code = ?",
      [ctx.brands.alpha, c],
    );
    if (!existing) {
      await tdb.run(
        "INSERT INTO product_registrations (brand_id, country_code, is_registered) VALUES (?, ?, 1)",
        [ctx.brands.alpha, c],
      );
    }
  }
  const documentId = await makeDocument(tdb, ctx, {
    stageId: ctx.stages.approved, createdBy: ctx.users.author,
    brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
    targetCountry: countries[0], approvedAt: "2026-05-10 09:00:00",
  });
  const templateId = await defaultCodeTemplate(tdb, ctx);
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

describe("publishing dashboard — counting rules", () => {
  it("counts DOCUMENTS and PUBLICATIONS as different things", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      // file_share is seeded inactive (no integration in this deployment);
      // enabling it here gives a third no-conversion channel without dragging
      // the print pipeline's own DAM rights gate into a counting test.
      const fileShare = (await getChannelByCode(ctx.tdb, "file_share"))!;
      await ctx.tdb.run("UPDATE publishing_channels SET is_active = true WHERE id = ?", [fileShare.id]);

      for (const ch of [portal, website, fileShare]) {
        await publishToChannel(ctx.db, ctx.tdb, 1, documentId, ch.id, ctx.users.admin,
          { now: NOW, targetCountries: ["IN"] });
      }

      const d = await getPublishingDashboard(ctx.tdb);
      // ONE piece of material, THREE publications, THREE channels. Reporting
      // "3 live documents" is the easiest way to make this page lie.
      assert.equal(d.summary.active, 3, "three publications");
      assert.equal(d.summary.documents_live, 1, "one document");
      assert.equal(d.summary.channels_live, 3, "three channels");
      assert.equal(d.summary.total_published, 3);
    });
  });

  it("lists every active channel, including the ones with nothing on them", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      const d = await getPublishingDashboard(ctx.tdb);
      const byCode = new Map(d.by_channel.map((c) => [c.channel_code, c]));
      // Eight channels are seeded active; every one of them reports.
      assert.equal(d.by_channel.length, 9); // 8 active seeded by 091 + Approved Email (199)
      assert.equal(byCode.get("brand_portal")!.active, 1);
      // A zero is the finding, not an absence.
      assert.equal(byCode.get("print")!.total, 0);
      assert.equal(byCode.get("social_instagram")!.total, 0);
      // The four inactive channels are not offered at all.
      assert.equal(byCode.has("lms"), false);
    });
  });

  it("counts a multi-market publication in EVERY market it names", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx, ["IN", "GB", "US"]);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN", "GB", "US"] });

      const d = await getPublishingDashboard(ctx.tdb);
      // Counting it once against its first country would silently under-report
      // every secondary market — which is precisely the market a compliance
      // question is usually about.
      assert.equal(d.by_country.length, 3);
      for (const code of ["IN", "GB", "US"]) {
        const row = d.by_country.find((c) => c.country_code === code);
        assert.ok(row, `${code} is reported`);
        assert.equal(row!.active, 1);
      }
    });
  });
});

describe("publishing dashboard — the pending queue", () => {
  it("lists approved documents that are not in market", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const pendingId = await approvedDoc(ctx);
      const publishedId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, publishedId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      const d = await getPublishingDashboard(ctx.tdb);
      const ids = d.pending_queue.map((p) => p.document_id);
      assert.ok(ids.includes(pendingId), "the unpublished one is queued");
      assert.equal(ids.includes(publishedId), false, "the published one is not");

      const row = d.pending_queue.find((p) => p.document_id === pendingId)!;
      // The queue carries what somebody needs to decide whether to publish it.
      assert.ok(row.approval_code, "its approval code");
      assert.ok(row.expires_at, "when that approval runs out");
      assert.equal(row.brand_name, "Alpha");
      assert.equal(row.content_type, "Brochure");
      assert.ok((row.days_since_approval ?? 0) > 0, "how long it has been sitting");
    });
  });

  it("excludes a document whose publication is only SCHEDULED", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-07-01T09:00:00Z"), targetCountries: ["IN"] });

      const d = await getPublishingDashboard(ctx.tdb);
      // A document with a booked publication is not pending — it is booked.
      // Counting it would make the queue permanently non-empty, and a queue
      // that never empties is a queue nobody reads.
      assert.equal(d.pending_queue.some((p) => p.document_id === documentId), false);
      assert.equal(d.summary.scheduled, 1);
    });
  });

  it("puts a RECALLED document back into the pending queue", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      assert.equal(
        (await getPublishingDashboard(ctx.tdb)).pending_queue.some((p) => p.document_id === documentId),
        false,
      );

      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
        reason: "Superseded safety information in section 4.4.", urgency: "immediate", now: NOW,
      });

      const d = await getPublishingDashboard(ctx.tdb);
      // Approved and not in market again — which is exactly what this queue is
      // for. Treating a recalled publication as "published" would hide it.
      assert.ok(d.pending_queue.some((p) => p.document_id === documentId));
      assert.equal(d.summary.recalled, 1);
      assert.equal(d.summary.active, 0);
      assert.equal(d.recent_recalls.length, 1);
      assert.equal(d.recent_recalls[0].document_id, documentId);
    });
  });
});

describe("publishing dashboard — expiry, calendar and recents", () => {
  it("surfaces publications expiring inside 30 days with their day count", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const soonId = await approvedDoc(ctx);
      const laterId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const soon = await publishToChannel(ctx.db, ctx.tdb, 1, soonId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, laterId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      // Move one expiry inside the window. The approval itself is untouched —
      // approval_codes.expiry_date is guarded by migration 002's trigger.
      await ctx.tdb.run(
        "UPDATE publication_records SET expires_at = NOW() + INTERVAL '10 days' WHERE id = ?",
        [soon.publication_id],
      );

      const d = await getPublishingDashboard(ctx.tdb);
      assert.equal(d.expiring_soon.length, 1);
      assert.equal(d.expiring_soon[0].document_id, soonId);
      assert.ok(d.expiring_soon[0].days_remaining <= 10);
      assert.ok(d.expiring_soon[0].days_remaining >= 9);
    });
  });

  it("builds calendar dots for published, scheduled and expiring in the window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;

      const live = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: new Date("2026-06-03T09:00:00Z"), targetCountries: ["IN"] },
      );
      await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-06-20T09:00:00Z"), targetCountries: ["IN"] },
      );
      await ctx.tdb.run(
        "UPDATE publication_records SET expires_at = CAST('2026-06-28T09:00:00Z' AS timestamptz) WHERE id = ?",
        [live.publication_id],
      );

      const d = await getPublishingDashboard(ctx.tdb, {
        monthStart: "2026-06-01T00:00:00Z", monthEnd: "2026-07-01T00:00:00Z",
      });
      const kinds = d.calendar.map((c) => `${c.kind}:${c.date}`);
      // The same publication appears twice — as a publish on the 3rd and an
      // expiry on the 28th. Two different days with two different meanings.
      assert.ok(kinds.includes("published:2026-06-03"), JSON.stringify(kinds));
      assert.ok(kinds.includes("scheduled:2026-06-20"), JSON.stringify(kinds));
      assert.ok(kinds.includes("expiring:2026-06-28"), JSON.stringify(kinds));
    });
  });

  it("orders recent publications newest first with the publisher named", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const first = await approvedDoc(ctx);
      const second = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, first, portal.id, ctx.users.admin,
        { now: new Date("2026-06-01T09:00:00Z"), targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, second, portal.id, ctx.users.admin,
        { now: new Date("2026-06-10T09:00:00Z"), targetCountries: ["IN"] });

      const d = await getPublishingDashboard(ctx.tdb);
      assert.equal(d.recent_publications[0].document_id, second);
      assert.equal(d.recent_publications[1].document_id, first);
      assert.equal(d.recent_publications[0].published_by_name, "Ada Admin");
      assert.equal(d.recent_publications[0].channel_name, "Brand Portal");
    });
  });
});

describe("publishing dashboard — empty state and the Insights widget", () => {
  it("reads cleanly on a tenant that has never published anything", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const d = await getPublishingDashboard(ctx.tdb);
      assert.deepEqual(d.summary, {
        total_published: 0, active: 0, scheduled: 0, expired: 0, recalled: 0, failed: 0,
        published_this_week: 0, published_this_month: 0, documents_live: 0, channels_live: 0,
      });
      assert.deepEqual(d.by_country, []);
      assert.deepEqual(d.expiring_soon, []);
      assert.deepEqual(d.recent_publications, []);
      assert.deepEqual(d.recent_recalls, []);
      assert.deepEqual(d.calendar, []);
      // The channel list is still fully populated — that is the point of the
      // LEFT JOIN from publishing_channels.
      assert.equal(d.by_channel.length, 9); // 8 active seeded by 091 + Approved Email (199)
      assert.ok(d.by_channel.every((c) => c.total === 0));
    });
  });

  it("gives the Insights widget the same numbers from a cheaper query", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const publishedId = await approvedDoc(ctx);
      await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, publishedId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      const widget = await getPublishingPipeline(ctx.tdb);
      const dashboard = await getPublishingDashboard(ctx.tdb);

      // The widget is a separate, much cheaper query — but if the two ever
      // disagree, one of the two screens is lying to somebody.
      assert.equal(widget.active_publications, dashboard.summary.active);
      assert.equal(widget.live_channels, dashboard.summary.channels_live);
      assert.equal(widget.scheduled, dashboard.summary.scheduled);
      assert.equal(widget.ready_to_publish, dashboard.pending_queue.length);
      assert.equal(widget.ready_to_publish, 1);
      assert.equal(widget.by_channel.length, 9);
      assert.equal(
        widget.by_channel.find((c) => c.channel_name === "Brand Portal")!.active, 1,
      );
    });
  });
});
