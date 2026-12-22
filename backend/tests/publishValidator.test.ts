import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture, makeDocument,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  ChannelNotFoundError,
  DocumentNotFoundError,
  parseStoredTimestamp,
  validateForPublishing,
  availableChannelsForDocument,
  type ValidationReport,
} from "../src/services/publishing/publish-validator.js";
import {
  ensurePublishingChannels, getChannelByCode, listChannels,
} from "../src/services/publishing/channels.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 2: the ten-check pre-publish compliance gate.
//
// This is the file that decides whether pharmaceutical promotional material
// goes into a market, so the properties pinned here are the ones whose failure
// is a regulatory incident rather than a bug:
//
//   1. IT FAILS CLOSED. A check that THROWS produces a blocker, not a pass.
//      A gate that reports "all clear" because a query errored is worse than
//      no gate at all. Test: `a check that throws blocks the publish`.
//   2. THE MOST RECENT approval code decides, not "any active code". A document
//      carrying an old active row and a current REVOKED one must be blocked.
//      This is the subtlest real bug available in this file.
//   3. EXPIRY PARSING HANDLES BOTH STORED SPELLINGS. approval_codes.expiry_date
//      is TEXT and this schema really does hold both 'YYYY-MM-DD HH:MM:SS' and
//      ISO-8601. Reading the bare form as local time shifts it by the server
//      offset — five and a half hours, in the deployment this is written for.
//   4. COUNTRY CODES COMPARE THROUGH normalizeCountry ON BOTH SIDES. 'IN' and
//      'IND' are the same market and this schema stores both.
//   5. REGISTRATION REUSES isBrandRegisteredIn. Not retested here (it has its
//      own suite); what IS tested is that the gate actually blocks on it.
//   6. AN EMPTY RESTRICTION LIST MEANS UNRESTRICTED. Read the other way, every
//      asset with no recorded geographic restriction becomes unpublishable.
//   7. BLOCKERS AND WARNINGS ARE NOT INTERCHANGEABLE. A warning must never set
//      canPublish=false and a blocker must never fail to.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const NOW = new Date("2026-06-15T10:00:00Z");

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

/** An approved document with a live approval code — the happy path. */
async function approvedDocument(
  tdb: TenantDb,
  fx: InnovationFixture,
  opts: {
    countriesJson?: string | null;
    targetCountry?: string | null;
    documentTypeId?: number | null;
    brandId?: number | null;
    expiryDate?: string | null;
    codeStatus?: string;
    revocationReason?: string | null;
  } = {},
): Promise<{ documentId: number; code: string }> {
  const documentId = await makeDocument(tdb, fx, {
    stageId: fx.stages.approved,
    createdBy: fx.users.author,
    brandId: opts.brandId === undefined ? fx.brands.alpha : opts.brandId,
    documentTypeId: opts.documentTypeId === undefined ? fx.contentTypes.brochure : opts.documentTypeId,
    targetCountry: opts.targetCountry === undefined ? "IN" : opts.targetCountry,
    countriesJson: opts.countriesJson ?? null,
    approvedAt: "2026-01-10 09:00:00",
  });

  // approval_code_templates is UNIQUE (tenant_id, object_type_id, name), and a
  // tenant has ONE default template that every code hangs off — so reuse it
  // rather than inserting a second per document.
  const templateId = await defaultCodeTemplate(tdb, fx);

  const code = `ALPHA-${documentId}`;
  await tdb.run(
    `INSERT INTO approval_codes
       (template_id, document_id, code, issued_by, issued_at, expiry_date, status, revocation_reason)
     VALUES (?, ?, ?, ?, '2026-01-10 09:00:00', ?, ?, ?)`,
    [
      templateId, documentId, code, fx.users.medical,
      opts.expiryDate === undefined ? "2027-01-10 09:00:00" : opts.expiryDate,
      opts.codeStatus ?? "active",
      opts.revocationReason ?? null,
    ],
  );
  return { documentId, code };
}

function find(report: ValidationReport, check: string) {
  return report.checks.filter((c) => c.check === check);
}
function blockersFor(report: ValidationReport, check: string) {
  return report.blockers.filter((c) => c.check === check);
}
function warningsFor(report: ValidationReport, check: string) {
  return report.warnings.filter((c) => c.check === check);
}

/** Registers brand alpha in the given markets so check #4 passes. */
async function register(tdb: TenantDb, brandId: number, codes: string[]): Promise<void> {
  for (const c of codes) {
    await tdb.run(
      `INSERT INTO product_registrations (brand_id, country_code, is_registered)
       VALUES (?, ?, 1)`,
      [brandId, c],
    );
  }
}

describe("publish gate — the happy path and its shape", () => {
  it("passes a fully compliant document and reports every check that ran", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;

      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);

      assert.equal(report.canPublish, true, JSON.stringify(report.blockers, null, 2));
      assert.deepEqual(report.blockers, []);
      // Every one of the ten checks reports, pass included — the modal shows
      // the full list, so a check that silently produces nothing at all would
      // look identical to one that was never wired up.
      const keys = new Set(report.checks.map((c) => c.check));
      for (const k of [
        "document_status", "approval_code", "document_expiry", "country_registration",
        "legal_hold", "asset_rights", "pi_currency", "channel_compatibility",
        "translation", "pack_shot",
      ]) {
        assert.ok(keys.has(k), `check '${k}' reported`);
      }
    });
  });

  it("raises 404-shaped errors for an unknown document or channel rather than passing", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      await assert.rejects(
        () => validateForPublishing(ctx.tdb, 999999, channel.id, [], NOW),
        (e: unknown) => e instanceof DocumentNotFoundError,
      );
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      await assert.rejects(
        () => validateForPublishing(ctx.tdb, documentId, 999999, [], NOW),
        (e: unknown) => e instanceof ChannelNotFoundError,
      );
    });
  });
});

describe("publish gate — check 1: document status", () => {
  it("blocks a document that is not in an approval-code-issuing stage", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      // The REAL approved indicator is stages.issues_approval_code. There is no
      // documents.status column and no boolean approved flag in this schema.
      const documentId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview,
        createdBy: ctx.users.author,
        brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure,
      });
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, [], NOW);

      assert.equal(report.canPublish, false);
      const b = blockersFor(report, "document_status");
      assert.equal(b.length, 1);
      assert.match(b[0].message, /not in an approved stage/i);
      assert.match(b[0].detail!, /Medical Review/i);
    });
  });
});

describe("publish gate — check 2: approval code", () => {
  it("blocks a document with no approval code at all", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const documentId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
      });
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, [], NOW);

      assert.equal(report.canPublish, false);
      assert.match(blockersFor(report, "approval_code")[0].message, /has not been formally approved/i);
      // And expiry must NOT also fire — reporting two blockers for one cause
      // makes the modal read as if there are two problems to fix.
      assert.equal(blockersFor(report, "document_expiry").length, 0);
    });
  });

  for (const [status, pattern] of [
    ["revoked", /revoked: Claim withdrawn/i],
    ["expired", /has expired/i],
    ["superseded", /superseded by a newer version/i],
  ] as const) {
    it(`blocks a '${status}' approval code`, async () => {
      await withInnovationFixture(pool, appDb, async (ctx) => {
        await ensurePublishingChannels(ctx.db);
        await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
        const { documentId } = await approvedDocument(ctx.tdb, ctx, {
          codeStatus: status, revocationReason: "Claim withdrawn",
        });
        const channel = (await getChannelByCode(ctx.tdb, "print"))!;
        const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
        assert.equal(report.canPublish, false);
        assert.match(blockersFor(report, "approval_code")[0].message, pattern);
      });
    });
  }

  it("uses the MOST RECENT code, not any active one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      // The current code is revoked. An older row is still 'active' — which is
      // ordinary: codes are per-version and old rows are not tidied up. Asking
      // "does an active code exist?" would cheerfully publish revoked material.
      const { documentId } = await approvedDocument(ctx.tdb, ctx, {
        codeStatus: "revoked", revocationReason: "Safety signal",
      });
      const templateId = (await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM approval_code_templates LIMIT 1",
      ))!.id;
      await ctx.tdb.run(
        `INSERT INTO approval_codes
           (template_id, document_id, code, issued_by, issued_at, expiry_date, status)
         VALUES (?, ?, 'OLD-CODE', ?, '2025-01-01 09:00:00', '2027-01-10 09:00:00', 'active')`,
        [templateId, documentId, ctx.users.medical],
      );

      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(report.canPublish, false, "the revoked CURRENT code must win");
      assert.match(blockersFor(report, "approval_code")[0].message, /revoked: Safety signal/i);
    });
  });

  it("fails closed on an approval status nobody recognises", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      // approval_codes.status is a plain TEXT column with no CHECK constraint
      // (migration 050 says so explicitly), so this is genuinely reachable.
      const { documentId } = await approvedDocument(ctx.tdb, ctx, { codeStatus: "pending_legal" });
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(report.canPublish, false);
      assert.match(blockersFor(report, "approval_code")[0].message, /unrecognised state/i);
    });
  });
});

describe("publish gate — check 3: expiry", () => {
  it("parses BOTH stored timestamp spellings as UTC", () => {
    // This is the bug the helper exists to prevent. `new Date()` reads a bare
    // 'YYYY-MM-DD HH:MM:SS' as LOCAL time and an ISO-8601 string as UTC, so on
    // an IST server the two forms of the same instant differ by 5h30m — enough
    // to call material expired half a day early, or late.
    const bare = parseStoredTimestamp("2027-01-10 09:00:00")!;
    const iso = parseStoredTimestamp("2027-01-10T09:00:00.000Z")!;
    assert.equal(bare.toISOString(), iso.toISOString());
    assert.equal(bare.toISOString(), "2027-01-10T09:00:00.000Z");
    assert.equal(parseStoredTimestamp(null), null);
    assert.equal(parseStoredTimestamp(""), null);
    assert.equal(parseStoredTimestamp("not a date"), null);
  });

  it("blocks an expired approval and warns inside the 30-day window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;

      const past = await approvedDocument(ctx.tdb, ctx, { expiryDate: "2026-05-01 09:00:00" });
      const expired = await validateForPublishing(ctx.tdb, past.documentId, channel.id, ["IN"], NOW);
      assert.equal(expired.canPublish, false);
      assert.match(blockersFor(expired, "document_expiry")[0].message, /expired on 2026-05-01/);

      // Just inside the 30-day window from NOW (2026-06-15T10:00Z): the
      // expiry is at 09:00 on the 25th, so 9 whole days remain, not 10.
      const soon = await approvedDocument(ctx.tdb, ctx, { expiryDate: "2026-06-25 09:00:00" });
      const warned = await validateForPublishing(ctx.tdb, soon.documentId, channel.id, ["IN"], NOW);
      // A WARNING must never block. Conflating the two is how a gate becomes
      // something people route around.
      assert.equal(warned.canPublish, true, JSON.stringify(warned.blockers));
      assert.match(warningsFor(warned, "document_expiry")[0].message, /9 days remaining/);

      // Well outside the window — no finding at all.
      const far = await approvedDocument(ctx.tdb, ctx, { expiryDate: "2027-01-10 09:00:00" });
      const clean = await validateForPublishing(ctx.tdb, far.documentId, channel.id, ["IN"], NOW);
      assert.equal(warningsFor(clean, "document_expiry").length, 0);
      assert.equal(find(clean, "document_expiry")[0].status, "pass");
    });
  });

  it("warns — but does not block — when no expiry is recorded", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx, { expiryDate: null });
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(report.canPublish, true, JSON.stringify(report.blockers));
      assert.match(warningsFor(report, "document_expiry")[0].message, /No expiry date/i);
    });
  });
});

describe("publish gate — check 4: country registration", () => {
  it("blocks an unregistered market and matches alpha-2 against alpha-3", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      // Stored as alpha-3, targeted as alpha-2. This schema genuinely holds
      // both conventions, so a raw string comparison would silently pass an
      // unregistered market — which is the exact failure this check exists for.
      await register(ctx.tdb, ctx.brands.alpha, ["IND"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);

      const ok = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(ok.canPublish, true, JSON.stringify(ok.blockers));

      const bad = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN", "US"], NOW);
      assert.equal(bad.canPublish, false);
      const b = blockersFor(bad, "country_registration");
      assert.equal(b.length, 1, "one blocker per unregistered market, not one for all of them");
      assert.match(b[0].message, /not registered in USA/i);
    });
  });

  it("falls back to the document's OWN countries when no explicit targets are given", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      const { documentId } = await approvedDocument(ctx.tdb, ctx, {
        targetCountry: "IN", countriesJson: JSON.stringify(["IN", "GB"]),
      });
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      // Publishing with an empty target list must not mean "check nothing" —
      // that would be a trivial way to bypass the registration gate.
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, [], NOW);
      assert.equal(report.canPublish, false);
      assert.match(blockersFor(report, "country_registration")[0].message, /GBR/);
    });
  });

  it("warns rather than blocks for unbranded material", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;
      // Corporate and disease-awareness material is real, publishes to real
      // channels, and has no product to register.
      const { documentId } = await approvedDocument(ctx.tdb, ctx, { brandId: null });
      const report = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(report.canPublish, true, JSON.stringify(report.blockers));
      assert.match(warningsFor(report, "country_registration")[0].message, /names no brand/i);
    });
  });
});

describe("publish gate — check 5: legal hold", () => {
  it("blocks a document on an ACTIVE hold and ignores a released one", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const channel = (await getChannelByCode(ctx.tdb, "print"))!;

      const holdId = Number((await ctx.tdb.run(
        `INSERT INTO legal_holds (name, reason, status, placed_by)
         VALUES ('Patent dispute', 'Ongoing litigation', 'active', ?)`,
        [ctx.users.admin],
      )).lastInsertRowid);
      await ctx.tdb.run(
        "INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)",
        [holdId, documentId],
      );

      const held = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(held.canPublish, false);
      assert.match(blockersFor(held, "legal_hold")[0].message, /Patent dispute/);

      await ctx.tdb.run("UPDATE legal_holds SET status = 'released' WHERE id = ?", [holdId]);
      const released = await validateForPublishing(ctx.tdb, documentId, channel.id, ["IN"], NOW);
      assert.equal(released.canPublish, true, "a released hold does not block");
    });
  });
});

describe("publish gate — check 6: asset rights", () => {
  async function assetWithRights(
    tdb: TenantDb, documentId: number, uploadedBy: number,
    rights: { license_expiry_date?: string | null; geo?: string[]; channels?: string[]; is_active?: boolean },
  ): Promise<void> {
    const assetId = Number((await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
       VALUES (?, 'artwork.pdf', 'application/pdf', '/tmp/artwork.pdf', 1024, ?)`,
      [documentId, uploadedBy],
    )).lastInsertRowid);
    await tdb.run(
      `INSERT INTO asset_rights
         (asset_id, license_expiry_date, geographic_restrictions, channel_restrictions, is_active)
       VALUES (?, ?, ?, ?, ?)`,
      [
        assetId,
        rights.license_expiry_date ?? null,
        JSON.stringify(rights.geo ?? []),
        JSON.stringify(rights.channels ?? []),
        rights.is_active ?? true,
      ],
    );
  }

  it("blocks an expired licence, a disallowed market and a disallowed channel", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const print = (await getChannelByCode(ctx.tdb, "print"))!;

      const lapsed = await approvedDocument(ctx.tdb, ctx);
      await assetWithRights(ctx.tdb, lapsed.documentId, ctx.users.author, {
        license_expiry_date: "2026-01-01",
      });
      const r1 = await validateForPublishing(ctx.tdb, lapsed.documentId, print.id, ["IN"], NOW);
      assert.equal(r1.canPublish, false);
      assert.match(blockersFor(r1, "asset_rights")[0].message, /license has expired/i);

      const geoLimited = await approvedDocument(ctx.tdb, ctx);
      await assetWithRights(ctx.tdb, geoLimited.documentId, ctx.users.author, { geo: ["US"] });
      const r2 = await validateForPublishing(ctx.tdb, geoLimited.documentId, print.id, ["IN"], NOW);
      assert.equal(r2.canPublish, false);
      assert.match(blockersFor(r2, "asset_rights")[0].message, /not licensed for IND/i);

      const chanLimited = await approvedDocument(ctx.tdb, ctx);
      await assetWithRights(ctx.tdb, chanLimited.documentId, ctx.users.author, { channels: ["email"] });
      const r3 = await validateForPublishing(ctx.tdb, chanLimited.documentId, print.id, ["IN"], NOW);
      assert.equal(r3.canPublish, false);
      assert.match(blockersFor(r3, "asset_rights")[0].message, /not licensed for Print Production/i);
    });
  });

  it("treats an EMPTY restriction list as unrestricted", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      // Read the other way round, every asset whose rights record simply does
      // not list restrictions — which is most of them — becomes unpublishable.
      await assetWithRights(ctx.tdb, documentId, ctx.users.author, { geo: [], channels: [] });
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN"], NOW);
      assert.equal(report.canPublish, true, JSON.stringify(report.blockers));
    });
  });

  it("honours a channel restriction written as either the code or the type", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const instagram = (await getChannelByCode(ctx.tdb, "social_instagram"))!;

      // A rights record saying "social" must cover social_instagram...
      const byType = await approvedDocument(ctx.tdb, ctx, {
        documentTypeId: ctx.contentTypes.socialMedia,
      });
      await assetWithRights(ctx.tdb, byType.documentId, ctx.users.author, { channels: ["social"] });
      const r1 = await validateForPublishing(ctx.tdb, byType.documentId, instagram.id, ["IN"], NOW);
      assert.equal(blockersFor(r1, "asset_rights").length, 0, JSON.stringify(r1.blockers));

      // ...and one written as the exact code must be honoured as written.
      const byCode = await approvedDocument(ctx.tdb, ctx, {
        documentTypeId: ctx.contentTypes.socialMedia,
      });
      await assetWithRights(ctx.tdb, byCode.documentId, ctx.users.author, {
        channels: ["social_instagram"],
      });
      const r2 = await validateForPublishing(ctx.tdb, byCode.documentId, instagram.id, ["IN"], NOW);
      assert.equal(blockersFor(r2, "asset_rights").length, 0, JSON.stringify(r2.blockers));
    });
  });

  it("ignores an INACTIVE (superseded) rights record", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      await assetWithRights(ctx.tdb, documentId, ctx.users.author, {
        license_expiry_date: "2020-01-01", is_active: false,
      });
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN"], NOW);
      assert.equal(report.canPublish, true, "a superseded rights row is not a licence");
    });
  });
});

describe("publish gate — check 7: PI currency", () => {
  it("warns when the linked PI has been superseded", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);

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

      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN"], NOW);
      assert.equal(report.canPublish, true, "a label move is a warning, not a block");
      const w = warningsFor(report, "pi_currency")[0];
      assert.match(w.message, /Current PI: v4\.0/);
      assert.match(w.message, /document references: v3\.0/);
    });
  });

  it("warns on an IN-PLACE PI edit, which creates no superseding row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const pi = Number((await ctx.tdb.run(
        "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IN', '3.0', 'active')",
        [ctx.brands.alpha],
      )).lastInsertRowid);
      // services/piPropagation.ts stamps this column for the edit case rather
      // than creating a new row, so without reading it the whole in-place-edit
      // trigger would be invisible to this gate.
      await ctx.tdb.run(
        "UPDATE documents SET pi_document_id = ?, needs_pi_rereview_since = '2026-05-01T00:00:00Z' WHERE id = ?",
        [pi, documentId],
      );
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN"], NOW);
      assert.match(warningsFor(report, "pi_currency")[0].message, /edited after this document was approved/i);
    });
  });
});

describe("publish gate — check 8: channel compatibility", () => {
  it("blocks an unsupported content type and a disabled channel", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      // A brochure on Instagram: the seeded social channel accepts only
      // social_media.
      const { documentId } = await approvedDocument(ctx.tdb, ctx, {
        documentTypeId: ctx.contentTypes.brochure,
      });
      const instagram = (await getChannelByCode(ctx.tdb, "social_instagram"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, instagram.id, ["IN"], NOW);
      assert.equal(report.canPublish, false);
      assert.match(blockersFor(report, "channel_compatibility")[0].message, /not supported on/i);

      // The four un-integrated channels are seeded inactive; publishing to one
      // must be refused rather than silently queued at a dead endpoint.
      const lms = (await getChannelByCode(ctx.tdb, "lms"))!;
      const off = await validateForPublishing(ctx.tdb, documentId, lms.id, ["IN"], NOW);
      assert.ok(
        blockersFor(off, "channel_compatibility").some((b) => /disabled/i.test(b.message)),
      );
    });
  });

  it("keeps rep-sent Approved Email apart from Head Office mass email (migration 199)", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await ensurePublishingChannels(ctx.db); // idempotent at every boot
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const mass = (await getChannelByCode(ctx.tdb, "email"))!;
      const approved = (await getChannelByCode(ctx.tdb, "approved_email"))!;
      assert.equal(mass.channel_name, "Mass Email (Head Office)");
      assert.equal(approved.channel_type, "crm", "never mass-sent by the CMS");
      const { documentId } = await approvedDocument(ctx.tdb, ctx, { documentTypeId: ctx.contentTypes.presentation });

      // Nothing reaches the Approved Email channel through the generic publisher.
      const viaEngine = await validateForPublishing(ctx.tdb, documentId, approved.id, ["IN"], NOW);
      assert.ok(blockersFor(viaEngine, "channel_compatibility").some((b) => /published to the CRM/i.test(b.message)));

      // An Approved Email's review document goes nowhere but the CRM, mass email included.
      await ctx.tdb.run(
        "INSERT INTO crm_email_template_lifecycle (email_template_key, subject_snapshot, body_html_snapshot, document_id) VALUES ('k', 's', '<p>b</p>', ?)",
        [documentId],
      );
      for (const code of ["email", "website"]) {
        const ch = (await getChannelByCode(ctx.tdb, code))!;
        const r = await validateForPublishing(ctx.tdb, documentId, ch.id, ["IN"], NOW);
        assert.ok(blockersFor(r, "channel_compatibility").some((b) => /An Approved Email can't be published/.test(b.message)), code);
      }
    });
  });

  it("accepts any content type on a channel that restricts none", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx, {
        documentTypeId: ctx.contentTypes.presentation,
      });
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, portal.id, ["IN"], NOW);
      assert.equal(blockersFor(report, "channel_compatibility").length, 0);
    });
  });
});

describe("publish gate — checks 9 and 10: translations and pack shots", () => {
  it("warns when a market has no approved translation", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN", "GB"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      await ctx.tdb.run(
        "UPDATE documents SET languages_json = ? WHERE id = ?",
        [JSON.stringify(["en"]), documentId],
      );
      await ctx.tdb.run(
        `INSERT INTO document_translations
           (source_document_id, target_language_code, target_language_label,
            target_country_code, translation_status)
         VALUES (?, 'hi', 'Hindi', 'IN', 'in_translation')`,
        [documentId],
      );
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN", "GB"], NOW);

      assert.equal(report.canPublish, true, "translation gaps never block");
      const msgs = warningsFor(report, "translation").map((w) => w.message);
      assert.ok(msgs.some((m) => /No approved Hindi translation exists for IND/.test(m)));
      assert.ok(msgs.some((m) => /No translation exists for GBR/.test(m)));
    });
  });

  it("warns when the brand+country pack shot in use has been superseded", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const assetId = Number((await ctx.tdb.run(
        `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, uploaded_by)
         VALUES (?, 'pack.png', 'image/png', '/tmp/pack.png', 512, ?)`,
        [documentId, ctx.users.author],
      )).lastInsertRowid);
      // v1 is still flagged current while v2 exists — exactly the drift this
      // advisory check is for.
      await ctx.tdb.run(
        `INSERT INTO pack_shots (brand_id, country_code, asset_id, version, is_current)
         VALUES (?, 'IN', ?, 1, true)`,
        [ctx.brands.alpha, assetId],
      );
      await ctx.tdb.run(
        `INSERT INTO pack_shots (brand_id, country_code, asset_id, version, is_current)
         VALUES (?, 'IN', ?, 2, false)`,
        [ctx.brands.alpha, assetId],
      );
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const report = await validateForPublishing(ctx.tdb, documentId, print.id, ["IN"], NOW);
      assert.equal(report.canPublish, true);
      assert.match(warningsFor(report, "pack_shot")[0].message, /Current version: v2/);
    });
  });
});

describe("publish gate — fail-closed behaviour", () => {
  it("turns a THROWING check into a blocker, not a silent pass", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const print = (await getChannelByCode(ctx.tdb, "print"))!;

      // Break ONE check's query by making its table unreadable, leaving every
      // other check working. A gate that reports "all clear" because a query
      // errored is worse than no gate — nobody ever looks at the log line.
      const broken = {
        ...ctx.tdb,
        all: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes("legal_hold_items")) throw new Error("relation is unavailable");
          return ctx.tdb.all<T>(sql, params ?? []);
        },
      } as typeof ctx.tdb;

      const report = await validateForPublishing(broken, documentId, print.id, ["IN"], NOW);
      assert.equal(report.canPublish, false, "a check that cannot run must not pass");
      const b = blockersFor(report, "legal_hold");
      assert.equal(b.length, 1);
      assert.match(b[0].message, /could not be verified/i);
      assert.match(b[0].detail!, /cannot be treated as passed/i);
    });
  });

  it("lets the ADVISORY pack-shot check degrade instead of blocking", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx);
      const print = (await getChannelByCode(ctx.tdb, "print"))!;

      const broken = {
        ...ctx.tdb,
        all: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes("pack_shots")) throw new Error("relation is unavailable");
          return ctx.tdb.all<T>(sql, params ?? []);
        },
      } as typeof ctx.tdb;

      const report = await validateForPublishing(broken, documentId, print.id, ["IN"], NOW);
      // A pack-shot VERSION is a presentation detail, not a compliance
      // determination. This is the ONE check allowed to degrade — every other
      // one fails closed, which is what the test above pins.
      assert.equal(report.canPublish, true);
      assert.equal(find(report, "pack_shot")[0].status, "pass");
      assert.match(find(report, "pack_shot")[0].message, /not evaluated/i);
    });
  });
});

describe("publish gate — per-channel availability", () => {
  it("gives a real verdict per channel rather than a content-type guess", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      await register(ctx.tdb, ctx.brands.alpha, ["IN"]);
      const { documentId } = await approvedDocument(ctx.tdb, ctx, {
        documentTypeId: ctx.contentTypes.brochure,
      });
      const active = await listChannels(ctx.tdb, { activeOnly: true });
      const results = await availableChannelsForDocument(ctx.tdb, documentId, ["IN"], active, NOW);

      const byCode = new Map(results.map((r) => [r.channel.channel_code, r]));
      // A brochure goes to print, the website and the brand portal...
      assert.equal(byCode.get("print")!.can_publish, true);
      assert.equal(byCode.get("website")!.can_publish, true);
      assert.equal(byCode.get("brand_portal")!.can_publish, true);
      // ...and not to Instagram or the CLM package.
      assert.equal(byCode.get("social_instagram")!.can_publish, false);
      assert.equal(byCode.get("clm")!.can_publish, false);
      // The grid says WHY, so the author learns something rather than finding
      // out at the last step of a four-step dialog.
      assert.ok(byCode.get("clm")!.blockers.length > 0);
    });
  });
});
