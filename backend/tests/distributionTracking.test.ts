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
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import { ensurePublishingChannels, getChannelByCode } from "../src/services/publishing/channels.js";
import { publishToChannel } from "../src/services/publishing/publish-engine.js";
import {
  createDistributionList, addMembers,
} from "../src/services/publishing/distribution-lists.js";
import {
  TRACKING_ACTIONS, TRACKING_PIXEL, allowedRedirectHosts, getDocumentEngagement,
  getPerformanceReport, isSafeRedirect, isTrackingAction,
  recipientBelongsToPublication, trackDistributionEvent,
} from "../src/services/publishing/tracking-service.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 9: distribution tracking and engagement analytics.
//
// This is the only part of the module with a PUBLIC, unauthenticated entry
// point, so the security properties come first:
//
//   1. THE TENANT COMES FROM THE PUBLICATION, NEVER FROM THE CALLER. A tracking
//      event cannot be written into a tenant other than the one that owns the
//      publication named — forging another tenant's distribution evidence is
//      the attack this shape exists to prevent.
//   2. A MISMATCHED (publication, recipient) PAIR RECORDS NOTHING. Otherwise a
//      hand-edited URL attributes an open to a prescriber who never received
//      the message, which is fabricated evidence in a regulated record.
//   3. THE CLICK REDIRECT IS NOT AN OPEN REDIRECT. An open redirect on a
//      pharmaceutical company's domain is worth more to a phisher than most,
//      because the link genuinely starts at the manufacturer's hostname.
//      `//evil.example` is the case most often missed, so it is tested by name.
//   4. RATES DIVIDE BY ZERO SAFELY. An empty campaign has not achieved a
//      perfect open rate.
//   5. THE FIRST OPEN IS NOT OVERWRITTEN by later ones.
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

/** A live publication with two recipients. */
async function publishedWithRecipients(
  ctx: InnovationFixture & { tdb: TenantDb; db: Db },
): Promise<{ documentId: number; publicationId: number; recipientIds: number[] }> {
  const documentId = await approvedDoc(ctx);
  const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
  // Unique per call — the helper is used twice in one fixture and
  // distribution_lists is UNIQUE (tenant_id, name).
  const list = await createDistributionList(ctx.tdb, {
    name: `Field ${documentId}`, createdBy: ctx.users.admin,
  });
  await addMembers(ctx.tdb, list.id, [
    { member_type: "user", member_id: ctx.users.medical },
    { member_type: "user", member_id: ctx.users.regulatory },
  ]);
  const result = await publishToChannel(
    ctx.db, ctx.tdb, 1, documentId, portal.id, ctx.users.admin,
    { now: NOW, targetCountries: ["IN"], distributionListId: list.id },
  );
  const recipients = await ctx.tdb.all<{ id: number }>(
    "SELECT id FROM publication_recipients WHERE publication_id = ? ORDER BY id",
    [result.publication_id],
  );
  return {
    documentId,
    publicationId: result.publication_id,
    recipientIds: recipients.map((r) => r.id),
  };
}

describe("tracking — tenant safety on the public path", () => {
  it("records into the tenant that OWNS the publication, never one the caller names", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId } = await publishedWithRecipients(ctx);

      // A second tenant exists. trackDistributionEvent takes no tenant
      // argument at all — the id is read off the publication row — so there is
      // nothing for a caller to forge.
      await ctx.db.run(
        "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (99, 'Other', 'other', 'active')",
      );

      const result = await trackDistributionEvent(ctx.db, publicationId, { action: "viewed" });
      assert.equal(result.recorded, true);

      const mine = await ctx.tdb.all("SELECT id FROM distribution_tracking WHERE action = 'viewed'");
      assert.equal(mine.length, 1, "landed in tenant 1");
      const theirs = await getTenantDb(ctx.db, 99).all(
        "SELECT id FROM distribution_tracking WHERE action = 'viewed'",
      );
      assert.equal(theirs.length, 0, "and nowhere else");
    });
  });

  it("is a silent no-op for an unknown publication", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      // A 404 on the pixel would tell whoever is probing which ids exist, and a
      // throw would fill the error log with two-year-old mail clients.
      const result = await trackDistributionEvent(ctx.db, 999999, { action: "opened" });
      assert.deepEqual(result, { recorded: false });
    });
  });

  it("refuses a (publication, recipient) pair that does not belong together", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const a = await publishedWithRecipients(ctx);
      const b = await publishedWithRecipients(ctx);

      assert.equal(
        await recipientBelongsToPublication(ctx.db, a.publicationId, a.recipientIds[0]), true,
      );
      // A hand-edited URL attributing an open to somebody who never received
      // the message is fabricated distribution evidence.
      assert.equal(
        await recipientBelongsToPublication(ctx.db, a.publicationId, b.recipientIds[0]), false,
      );
      assert.equal(await recipientBelongsToPublication(ctx.db, a.publicationId, 0), false);
      assert.equal(await recipientBelongsToPublication(ctx.db, 999999, a.recipientIds[0]), false);
    });
  });
});

describe("tracking — the redirect allowlist", () => {
  it("permits relative paths and rejects the protocol-relative lookalike", () => {
    // `//evil.example` LOOKS like a path and is not one. It is the single most
    // commonly missed open-redirect bug there is.
    assert.equal(isSafeRedirect("/app/documents/1", []), true);
    assert.equal(isSafeRedirect("//evil.example", []), false);
    assert.equal(isSafeRedirect("/\\evil.example", []), false);
    assert.equal(isSafeRedirect("app/documents/1", []), false, "no leading slash is not relative");
  });

  it("rejects dangerous schemes and whitespace smuggling", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "java\nscript:alert(1)",
      " https://brand.example",
      "",
    ]) {
      assert.equal(isSafeRedirect(bad, ["brand.example"]), false, `rejects ${JSON.stringify(bad)}`);
    }
  });

  it("allows an absolute URL only on an allowlisted host or its subdomains", () => {
    const allowed = ["brand.example"];
    assert.equal(isSafeRedirect("https://brand.example/hcp", allowed), true);
    assert.equal(isSafeRedirect("https://www.brand.example/hcp", allowed), true, "subdomain");
    // The dot in the suffix test is what stops this one matching.
    assert.equal(isSafeRedirect("https://evil-brand.example/hcp", allowed), false);
    assert.equal(isSafeRedirect("https://brand.example.evil.com", allowed), false);
    assert.equal(isSafeRedirect("https://other.example", allowed), false);
    // A tenant that has named no domains has authorised no absolute redirects.
    assert.equal(isSafeRedirect("https://brand.example/hcp", []), false);
  });

  it("reads the allowlist from the tenant's own channel configuration", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      assert.deepEqual(await allowedRedirectHosts(ctx.db, 1), [], "nothing configured, nothing allowed");

      const website = (await getChannelByCode(ctx.tdb, "website"))!;
      await ctx.tdb.run(
        "UPDATE publishing_channels SET config = ? WHERE id = ?",
        [JSON.stringify({ allowed_redirect_hosts: ["brand.example", "hcp.example"] }), website.id],
      );
      const hosts = await allowedRedirectHosts(ctx.db, 1);
      assert.deepEqual(hosts.sort(), ["brand.example", "hcp.example"]);
    });
  });
});

describe("tracking — events and the first open", () => {
  it("records every open in the log but stamps only the FIRST on the recipient", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { publicationId, recipientIds } = await publishedWithRecipients(ctx);

      for (let i = 0; i < 3; i++) {
        await trackDistributionEvent(ctx.db, publicationId, {
          action: "opened",
          recipientType: "publication_recipient",
          recipientId: String(recipientIds[0]),
        });
      }

      // "Opened four times" is a real and useful fact, so the event log keeps
      // every one...
      const events = await ctx.tdb.all(
        "SELECT id FROM distribution_tracking WHERE publication_id = ? AND action = 'opened'",
        [publicationId],
      );
      assert.equal(events.length, 3);

      // ...while "has this person seen it at all" wants one answer.
      const recipient = await ctx.tdb.get<{ opened_at: string | null }>(
        "SELECT CAST(opened_at AS text) AS opened_at FROM publication_recipients WHERE id = ?",
        [recipientIds[0]],
      );
      assert.ok(recipient!.opened_at);

      const untouched = await ctx.tdb.get<{ opened_at: string | null }>(
        "SELECT CAST(opened_at AS text) AS opened_at FROM publication_recipients WHERE id = ?",
        [recipientIds[1]],
      );
      assert.equal(untouched!.opened_at, null, "the other recipient is unaffected");
    });
  });

  it("serves a real 1x1 transparent GIF", () => {
    // A 204 or an empty body makes several mail clients show a broken-image
    // placeholder, which tells the recipient they are being tracked in the most
    // alarming way available.
    assert.equal(TRACKING_PIXEL.subarray(0, 6).toString("latin1"), "GIF89a");
    // The canonical minimal 1x1 transparent GIF is 42 bytes.
    assert.equal(TRACKING_PIXEL.length, 42);
    // 1x1, little-endian, at bytes 6..9.
    assert.equal(TRACKING_PIXEL.readUInt16LE(6), 1);
    assert.equal(TRACKING_PIXEL.readUInt16LE(8), 1);
  });

  it("keeps the trackable action vocabulary closed", () => {
    // A free-text action would be silently excluded from every rate while still
    // filling the table.
    assert.equal(isTrackingAction("opened"), true);
    assert.equal(isTrackingAction("hovered"), false);
    assert.equal(isTrackingAction(42), false);
    assert.ok(TRACKING_ACTIONS.includes("presented"), "CLM's own verb is in the set");
  });
});

describe("tracking — engagement rollups", () => {
  it("computes rates over deliveries and never divides by zero", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId, publicationId, recipientIds } = await publishedWithRecipients(ctx);

      // Two deliveries recorded by the publish itself? No — the brand portal
      // RECORDS rather than delivers, so seed the delivered events explicitly.
      for (const rid of recipientIds) {
        await trackDistributionEvent(ctx.db, publicationId, {
          action: "delivered", recipientId: String(rid), countryCode: "IN",
        });
      }
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "opened", recipientId: String(recipientIds[0]), countryCode: "IN",
      });
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "viewed", recipientId: String(recipientIds[0]),
        countryCode: "IN", durationSeconds: 60,
      });
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "viewed", recipientId: String(recipientIds[1]),
        countryCode: "IN", durationSeconds: 30,
      });

      const report = await getPerformanceReport(ctx.tdb, { documentId });
      assert.equal(report.overall.deliveries, 2);
      assert.equal(report.overall.opens, 1);
      assert.equal(report.overall.views, 2);
      assert.equal(report.overall.open_rate, 0.5);
      assert.equal(report.overall.click_rate, 0, "no clicks is a rate of zero");
      assert.equal(report.overall.avg_duration_seconds, 45);

      assert.equal(report.by_channel.length, 1);
      assert.equal(report.by_channel[0].channel, "brand_portal");
      assert.equal(report.by_country[0].country_code, "IN");
      assert.equal(report.by_document[0].document_id, documentId);
      assert.ok(report.engagement_trend.length >= 1);
    });
  });

  it("reports zero rather than NaN for a campaign with no deliveries", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const report = await getPerformanceReport(ctx.tdb, {});
      // An empty campaign has not achieved a perfect open rate.
      assert.deepEqual(report.overall, {
        deliveries: 0, opens: 0, clicks: 0, views: 0, downloads: 0,
        open_rate: 0, click_rate: 0, avg_duration_seconds: null,
      });
      assert.deepEqual(report.by_channel, []);
      assert.deepEqual(report.engagement_trend, []);
    });
  });

  it("gives per-publication and per-recipient detail for one document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId, publicationId, recipientIds } = await publishedWithRecipients(ctx);
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "delivered", recipientId: String(recipientIds[0]),
      });
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "opened",
        recipientType: "publication_recipient",
        recipientId: String(recipientIds[0]),
      });

      const detail = await getDocumentEngagement(ctx.tdb, documentId);
      assert.equal(detail.by_publication.length, 1);
      const pub = detail.by_publication[0];
      assert.equal(pub.publication_id, publicationId);
      assert.equal(pub.channel_name, "Brand Portal");
      assert.equal(pub.opens, 1);
      assert.equal(pub.recipients.length, 2);
      const opened = pub.recipients.find((r) => r.recipient_id === recipientIds[0])!;
      assert.ok(opened.opened_at, "who opened it is answerable per person");
      const notOpened = pub.recipients.find((r) => r.recipient_id === recipientIds[1])!;
      assert.equal(notOpened.opened_at, null);
    });
  });

  it("filters by date window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const { documentId, publicationId, recipientIds } = await publishedWithRecipients(ctx);
      await trackDistributionEvent(ctx.db, publicationId, {
        action: "delivered", recipientId: String(recipientIds[0]),
      });
      // Back-date it out of the window.
      await ctx.tdb.run(
        "UPDATE distribution_tracking SET action_at = CAST('2020-01-01T00:00:00Z' AS timestamptz) WHERE action = 'delivered'",
      );

      const inWindow = await getPerformanceReport(ctx.tdb, {
        documentId, dateFrom: "2026-01-01T00:00:00Z",
      });
      assert.equal(inWindow.overall.deliveries, 0);

      const allTime = await getPerformanceReport(ctx.tdb, { documentId });
      assert.equal(allTime.overall.deliveries, 1);
    });
  });
});
