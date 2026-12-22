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
  createDistributionList, addMembers,
} from "../src/services/publishing/distribution-lists.js";
import {
  getPublicationSummary, listPublicationsForDocument, publishingStateForDocuments,
} from "../src/services/publishing/publication-records.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 7: the per-document publication summary.
//
// This is what the Publications tab opens with, so the questions are:
//
//   1. IS THE HISTORY KEPT? A recalled or expired publication must stay on the
//      list with its reason. "What was in market in March" is asked far more
//      often than "what is in market today", and a tab showing only the latter
//      cannot answer it.
//   2. ARE CHANNELS COUNTED, NOT PUBLICATIONS? Republishing to one channel
//      three times is one channel. "3 channels live" when there is one is the
//      summary line lying on the very first thing a reviewer reads.
//   3. DOES THE LIST-VIEW ROLLUP AGREE WITH THE DETAIL VIEW? Feature 10's
//      documents-list indicator reads publishingStateForDocuments; if the two
//      disagree, the list and the document contradict each other.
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

describe("publication summary — the Publications tab's opening line", () => {
  it("counts CHANNELS live, not publications, when one channel is republished", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;

      // Republishing writes a second row rather than updating the first —
      // publication_records is an event log. The summary must not report that
      // as two channels.
      for (const when of ["2026-06-01T09:00:00Z", "2026-06-05T09:00:00Z", "2026-06-10T09:00:00Z"]) {
        await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
          { now: new Date(when), targetCountries: ["IN"] });
      }

      const s = await getPublicationSummary(ctx.tdb, documentId);
      assert.equal(s.total_publications, 3, "three publish events");
      assert.equal(s.active_channels, 1, "on one channel");
      assert.equal(
        new Date(s.first_published_at!).toISOString().slice(0, 10), "2026-06-01",
        "first_published_at is the FIRST one, not the latest",
      );
      // Newest first, so the tab opens on what happened most recently.
      assert.equal(
        new Date(s.publications[0].published_at!).toISOString().slice(0, 10), "2026-06-10",
      );
    });
  });

  it("keeps recalled publications on the list, with their reason", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
        reason: "Superseded safety information in section 4.4.", urgency: "immediate", now: NOW,
      });

      const s = await getPublicationSummary(ctx.tdb, documentId);
      // The history survives — this is exactly when it gets asked for.
      assert.equal(s.total_publications, 2);
      assert.equal(s.active_channels, 0, "nothing is live any more");
      for (const p of s.publications) {
        assert.equal(p.status, "recalled");
        assert.match(p.recall_reason!, /Superseded safety information/);
        assert.ok(p.approval_code, "under which code it went out");
        assert.ok(p.channel_name, "and on which channel");
      }
    });
  });

  it("totals recipients across every publication of the document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      const list = await createDistributionList(ctx.tdb, { name: "Field", createdBy: ctx.users.admin });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "user", member_id: ctx.users.medical },
        { member_type: "user", member_id: ctx.users.regulatory },
      ]);

      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"], distributionListId: list.id });
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"], distributionListId: list.id });

      const s = await getPublicationSummary(ctx.tdb, documentId);
      // Two publications to the same two people is four deliveries. They are
      // separate facts about separate publications, which is why this is a sum
      // and not a distinct count.
      assert.equal(s.total_recipients, 4);
      assert.equal(s.publications[0].recipient_count, 2);
    });
  });
});

describe("publication summary — the list-view rollup agrees with it", () => {
  it("reports the same live-channel count the detail view does", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const liveId = await approvedDoc(ctx);
      const scheduledId = await approvedDoc(ctx);
      const recalledId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;

      await publishToChannel(ctx.db, ctx.tdb, 1, liveId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, liveId, website.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, scheduledId, portal.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-07-01T09:00:00Z"), targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, recalledId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await recallContent(ctx.db, ctx.tdb, 1, recalledId, ctx.users.admin, {
        reason: "Superseded safety information in section 4.4.", urgency: "immediate", now: NOW,
      });

      const states = await publishingStateForDocuments(ctx.tdb, [liveId, scheduledId, recalledId]);

      // The documents list and the document itself must not contradict each
      // other about whether something is in market.
      assert.equal(
        states.get(liveId)!.active_channels,
        (await getPublicationSummary(ctx.tdb, liveId)).active_channels,
      );
      assert.equal(states.get(liveId)!.active_channels, 2);

      assert.equal(states.get(scheduledId)!.active_channels, 0);
      assert.equal(states.get(scheduledId)!.scheduled_count, 1);
      assert.ok(states.get(scheduledId)!.next_scheduled_at, "and when");

      assert.equal(states.get(recalledId)!.active_channels, 0);
      assert.equal(states.get(recalledId)!.recalled_count, 1);

      // Each live publication carries its expiry, so the list can show an
      // "expiring" badge without a second query.
      assert.ok(states.get(liveId)!.earliest_active_expiry);
    });
  });

  it("returns a full history through listPublicationsForDocument, newest first", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: new Date("2026-06-01T09:00:00Z"), targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: new Date("2026-06-10T09:00:00Z"), targetCountries: ["IN"] });

      const rows = await listPublicationsForDocument(ctx.tdb, documentId);
      assert.equal(rows.length, 2);
      assert.ok(
        new Date(rows[0].published_at!).getTime() > new Date(rows[1].published_at!).getTime(),
      );
      // The joined fields the tab renders are all present.
      assert.equal(rows[0].channel_name, "Brand Portal");
      assert.equal(rows[0].published_by_name, "Ada Admin");
      assert.ok(rows[0].document_number);
      assert.equal(rows[0].recipient_count, 0);
    });
  });
});
