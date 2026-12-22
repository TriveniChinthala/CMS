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
  EXPIRING_BADGE_DAYS, publishingIndicator, publishingStateForDocuments,
} from "../src/services/publishing/publication-records.js";
import { getPublishingPipeline } from "../src/services/publishing/publishing-analytics.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 10: the documents-list indicator.
//
// One badge per row, and a document can be several things at once. What is
// pinned here is the PRECEDENCE, because it is a judgement call that the UI
// cannot re-derive and that has to stay identical between the list and the
// document:
//
//   1. RECALLED WINS, even over live. A document recalled from one channel and
//      still live on another is a state somebody has to look at, and showing it
//      as "Published (1 channel)" hides exactly the fact that matters.
//   2. EXPIRING beats published — it is the same state with a deadline.
//   3. not_approved is DISTINCT from not_published. One is waiting on a
//      reviewer, the other on whoever owns the material; collapsing them puts
//      every draft in the publishing backlog.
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

describe("publishing indicator — precedence", () => {
  it("shows RECALLED even when the document is still live elsewhere", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
        reason: "Superseded safety information in section 4.4.", urgency: "immediate", now: NOW,
      });
      // Republished elsewhere afterwards: now recalled AND live at once.
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, website.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      const state = (await publishingStateForDocuments(ctx.tdb, [documentId])).get(documentId)!;
      const badge = publishingIndicator(state, true, NOW);

      // "Published (1 channel)" would hide the withdrawal, which is the single
      // most important thing anyone can know about a piece of material.
      assert.equal(badge.kind, "recalled");
      assert.equal(badge.channels, 1, "the live channel is still reported for the tooltip");
      assert.equal(badge.recalled_count, 1);
    });
  });

  it("shows EXPIRING rather than published inside the window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const result = await publishToChannel(
        ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] },
      );

      // Well outside the window first.
      let state = (await publishingStateForDocuments(ctx.tdb, [documentId])).get(documentId)!;
      assert.equal(publishingIndicator(state, true, NOW).kind, "published");

      await ctx.tdb.run(
        "UPDATE publication_records SET expires_at = CAST('2026-06-25T09:00:00Z' AS timestamptz) WHERE id = ?",
        [result.publication_id],
      );
      state = (await publishingStateForDocuments(ctx.tdb, [documentId])).get(documentId)!;
      const badge = publishingIndicator(state, true, NOW);
      assert.equal(badge.kind, "expiring");
      assert.equal(badge.days_until_expiry, 9);
      assert.ok(EXPIRING_BADGE_DAYS >= 9);
    });
  });

  it("distinguishes not_published from not_approved", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      // Approved and never published: the publishing backlog.
      assert.equal(publishingIndicator(null, true).kind, "not_published");
      // Still in review: not the publishing team's problem yet. Collapsing the
      // two would put every draft in the backlog.
      assert.equal(publishingIndicator(null, false).kind, "not_approved");
    });
  });

  it("shows SCHEDULED with its date when nothing is live yet", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, scheduledAt: new Date("2026-07-01T09:00:00Z"), targetCountries: ["IN"] });

      const state = (await publishingStateForDocuments(ctx.tdb, [documentId])).get(documentId)!;
      const badge = publishingIndicator(state, true, NOW);
      assert.equal(badge.kind, "scheduled");
      assert.equal(badge.scheduled_count, 1);
      assert.ok(badge.next_scheduled_at, "and the date the badge shows");
    });
  });

  it("counts CHANNELS, not publications, in the Published badge", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      // Republished twice to the SAME channel — one channel, not two.
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: new Date("2026-06-01T09:00:00Z"), targetCountries: ["IN"] });
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: new Date("2026-06-10T09:00:00Z"), targetCountries: ["IN"] });

      const state = (await publishingStateForDocuments(ctx.tdb, [documentId])).get(documentId)!;
      const badge = publishingIndicator(state, true, NOW);
      assert.equal(badge.kind, "published");
      assert.equal(badge.channels, 1, "'Published (2 channels)' would be wrong");
    });
  });
});

describe("publishing indicator — the Insights pipeline widget's data", () => {
  it("counts the same approved-but-unpublished documents the badge marks", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const pendingA = await approvedDoc(ctx);
      const pendingB = await approvedDoc(ctx);
      const publishedId = await approvedDoc(ctx);
      // A draft — approved-stage documents only, so this must not count.
      await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
      });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, publishedId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });

      const widget = await getPublishingPipeline(ctx.tdb);
      assert.equal(widget.ready_to_publish, 2);
      assert.equal(widget.active_publications, 1);
      assert.equal(widget.live_channels, 1);

      // And each of those two really does render the actionable badge.
      const states = await publishingStateForDocuments(ctx.tdb, [pendingA, pendingB]);
      for (const id of [pendingA, pendingB]) {
        assert.equal(
          publishingIndicator(states.get(id) ?? null, true, NOW).kind, "not_published",
        );
      }
    });
  });

  it("counts recalls only inside the last 30 days", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await approvedDoc(ctx);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      await publishToChannel(ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
        { now: NOW, targetCountries: ["IN"] });
      await recallContent(ctx.db, ctx.tdb, 1, documentId, ctx.users.admin, {
        reason: "Superseded safety information in section 4.4.", urgency: "immediate",
      });

      assert.equal((await getPublishingPipeline(ctx.tdb)).recalled_30d, 1);

      // A recall from two years ago is history, not a dashboard alert.
      await ctx.tdb.run(
        "UPDATE publication_records SET recalled_at = NOW() - INTERVAL '2 years' WHERE document_id = ?",
        [documentId],
      );
      assert.equal((await getPublishingPipeline(ctx.tdb)).recalled_30d, 0);
    });
  });
});
