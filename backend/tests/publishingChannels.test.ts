import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { withInnovationFixture } from "./helpers/innovationFixture.js";
import { TENANT_SCOPED_TABLES } from "../src/db/pg/tenantDb.js";
import {
  CHANNEL_TYPES,
  ChannelError,
  channelSupportsContentType,
  createChannel,
  deactivateChannel,
  ensurePublishingChannels,
  getChannelByCode,
  listChannels,
  updateChannel,
} from "../src/services/publishing/channels.js";
import {
  DistributionListError,
  addMembers,
  createDistributionList,
  deleteDistributionList,
  getDistributionList,
  listDistributionLists,
  listMembers,
  removeMember,
  resolveListMembers,
  updateDistributionList,
} from "../src/services/publishing/distribution-lists.js";
import {
  listPublications,
  listPublicationsForDocument,
  getPublicationSummary,
  publishingStateForDocuments,
} from "../src/services/publishing/publication-records.js";

// ---------------------------------------------------------------------------
// Publishing — Feature 1: channels, publication records, distribution lists.
//
// This is the data model every other publishing feature stands on, so what is
// pinned here is the things that would be silently wrong rather than loudly
// broken:
//
//   1. A TENANT CREATED AFTER THE MIGRATION STILL GETS CHANNELS. The seed is a
//      CROSS JOIN over the tenants that existed at migration time. Without the
//      boot-time backfill, every tenant onboarded afterwards has an EMPTY
//      publishing module — not a degraded one, an absent one. The fixture's
//      tenant is created after migrations run, so this suite is itself the
//      case, which is why it is test #1.
//   2. THE SEED IS IDEMPOTENT AND NON-CLOBBERING. It re-runs at every boot. A
//      channel an admin disabled must not come back enabled the next morning.
//   3. A CHANNEL IS NEVER HARD DELETED. Its id is stamped on every historical
//      publication_records row, and that log is the answer to "what was in
//      market". `deleteChannel` is a deactivation and says so.
//   4. AN EMPTY supported_content_types MEANS "ANY", NOT "NONE". Read the other
//      way, brand_portal and file_share — both seeded empty — become permanently
//      unpublishable.
//   5. A LIST RESOLVES ROLES AT PUBLISH TIME, AND DEDUPES. Naming a role rather
//      than pasting its members is the entire point; sending the same person the
//      same material twice because they are on the list twice is the single most
//      common way a campaign becomes a complaint.
//   6. MEMBER WRITES ARE TENANT-SAFE EVEN THOUGH THE MEMBER TABLE IS NOT
//      TENANT-SCOPED. distribution_list_members has no tenant_id by design; the
//      service establishes tenancy through the parent list. If that check ever
//      goes missing, a list id from another tenant reads that tenant's audience.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

describe("publishing channels — seed, backfill and CRUD", () => {
  it("backfills all thirteen channels (091's twelve + Approved Email, 199) for a tenant created after the migrations ran", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // The fixture's tenant did not exist when migration 091's CROSS JOIN ran.
      assert.equal(
        (await listChannels(ctx.tdb)).length, 0,
        "precondition: a post-migration tenant starts with no channels",
      );

      await ensurePublishingChannels(ctx.db);

      const channels = await listChannels(ctx.tdb);
      assert.equal(channels.length, 13, "all thirteen seeded channels are present");
      const codes = channels.map((c) => c.channel_code);
      for (const expected of [
        "clm", "email", "website", "social_instagram", "social_linkedin",
        "social_facebook", "print", "brand_portal", "lms", "crm",
        "whatsapp", "file_share", "approved_email",
      ]) {
        assert.ok(codes.includes(expected), `${expected} was seeded`);
      }
      // sort_order drives the admin grid; it must be the seeded order, not id order.
      assert.deepEqual(channels.map((c) => c.sort_order), [1,2,2,3,4,5,6,7,8,9,10,11,12]);
    });
  });

  it("seeds the four un-integrated channels INACTIVE", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const byCode = new Map((await listChannels(ctx.tdb)).map((c) => [c.channel_code, c]));
      // Each of these needs an integration this deployment does not have. A
      // channel that is offered but cannot deliver is worse than one a tenant
      // has to turn on deliberately.
      for (const code of ["lms", "crm", "whatsapp", "file_share"]) {
        assert.equal(byCode.get(code)!.is_active, false, `${code} is seeded inactive`);
      }
      for (const code of ["clm", "email", "print", "brand_portal"]) {
        assert.equal(byCode.get(code)!.is_active, true, `${code} is seeded active`);
      }
    });
  });

  it("re-running the seed does NOT re-enable a channel an admin disabled", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const email = (await getChannelByCode(ctx.tdb, "email"))!;
      await updateChannel(ctx.tdb, email.id, { is_active: false, channel_name: "Our Email Channel" });

      // The backfill runs at EVERY boot. If it were an upsert rather than
      // ON CONFLICT DO NOTHING, an admin's deliberate change would be undone
      // every morning and nothing would explain why.
      await ensurePublishingChannels(ctx.db);

      const after = (await getChannelByCode(ctx.tdb, "email"))!;
      assert.equal(after.is_active, false, "stayed disabled across a re-seed");
      assert.equal(after.channel_name, "Our Email Channel", "the admin's rename survived");
      assert.equal((await listChannels(ctx.tdb)).length, 13, "no duplicate rows were inserted");
    });
  });

  it("parses jsonb columns into real arrays and objects", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const clm = (await getChannelByCode(ctx.tdb, "clm"))!;
      assert.ok(Array.isArray(clm.supported_content_types));
      assert.deepEqual(clm.supported_content_types, ["electronic_detail_aid", "presentation"]);
      assert.deepEqual(clm.config, {});
      assert.equal(clm.output_format, "html_zip");
      assert.equal(clm.requires_format_conversion, true);
      assert.equal(clm.max_file_size_mb, 50);
    });
  });

  it("treats an EMPTY supported_content_types as 'any', not 'none'", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const portal = (await getChannelByCode(ctx.tdb, "brand_portal"))!;
      assert.deepEqual(portal.supported_content_types, []);
      // Read the other way round, the brand portal and the file share — the two
      // channels that exist precisely to take whatever is approved — would be
      // permanently unpublishable.
      assert.equal(channelSupportsContentType(portal, "brochure"), true);
      assert.equal(channelSupportsContentType(portal, null), true);

      const social = (await getChannelByCode(ctx.tdb, "social_instagram"))!;
      assert.equal(channelSupportsContentType(social, "social_media"), true);
      assert.equal(channelSupportsContentType(social, "brochure"), false);
      assert.equal(channelSupportsContentType(social, null), false);
    });
  });

  it("rejects a channel_type outside the closed set the publish engine can handle", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => createChannel(ctx.tdb, {
          channel_code: "carrier_pigeon", channel_name: "Pigeon", channel_type: "pigeon",
        }),
        (e: unknown) => e instanceof ChannelError && e.code === "invalid_channel_type",
        "a type publish-engine.ts cannot switch on is a channel nothing can publish to",
      );
      // Every seeded type IS in the closed set — otherwise the seed itself
      // would produce unpublishable channels.
      await ensurePublishingChannels(ctx.db);
      for (const c of await listChannels(ctx.tdb)) {
        assert.ok(
          (CHANNEL_TYPES as readonly string[]).includes(c.channel_type),
          `seeded channel '${c.channel_code}' has a known type`,
        );
      }
    });
  });

  it("rejects an output_format the publish engine cannot produce, and a duplicate code", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => createChannel(ctx.tdb, {
          channel_code: "x", channel_name: "X", channel_type: "website", output_format: "docx",
        }),
        (e: unknown) => e instanceof ChannelError && e.code === "invalid_output_format",
      );
      await createChannel(ctx.tdb, {
        channel_code: "x", channel_name: "X", channel_type: "website",
      });
      await assert.rejects(
        () => createChannel(ctx.tdb, {
          channel_code: "x", channel_name: "Other X", channel_type: "website",
        }),
        (e: unknown) => e instanceof ChannelError && e.code === "duplicate_code",
      );
    });
  });

  it("DELETE is a deactivation — the channel survives for the publication log", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const print = (await getChannelByCode(ctx.tdb, "print"))!;
      const result = await deactivateChannel(ctx.tdb, print.id);
      assert.equal(result.is_active, false);
      // Still readable. Every publication_records row that ever went out
      // through this channel points at this id; hard-deleting it would either
      // orphan the market record or cascade it away.
      const still = await getChannelByCode(ctx.tdb, "print");
      assert.ok(still, "the row is still there");
      assert.equal(still!.id, print.id);
    });
  });

  it("does not let a patch rename the channel_code integrations key off", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensurePublishingChannels(ctx.db);
      const email = (await getChannelByCode(ctx.tdb, "email"))!;
      await updateChannel(ctx.tdb, email.id, {
        channel_code: "something_else", channel_name: "Renamed",
      } as Record<string, unknown>);
      const after = (await getChannelByCode(ctx.tdb, "email"))!;
      assert.equal(after.channel_code, "email", "channel_code is not patchable");
      assert.equal(after.channel_name, "Renamed", "channel_name is");
    });
  });
});

describe("distribution lists — members and resolution", () => {
  it("resolves a role member to its CURRENT holders, not to a snapshot", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Medical", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "role", member_id: ctx.roles.medical },
      ]);

      const before = await resolveListMembers(ctx.tdb, list.id);
      assert.equal(before.length, 1, "one Medical Reviewer today");
      assert.equal(before[0].recipient_id, ctx.users.medical);

      // Someone joins the role tomorrow. Naming a ROLE rather than pasting its
      // current membership is the entire reason this member type exists.
      await ctx.tdb.run(
        "INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)",
        [ctx.users.regulatory, ctx.roles.medical],
      );
      const after = await resolveListMembers(ctx.tdb, list.id);
      assert.equal(after.length, 2, "the new holder is in the next send");
    });
  });

  it("dedupes a person who is on a list both by name and through a role", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Everyone", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [
        { member_type: "role", member_id: ctx.roles.medical },
        { member_type: "user", member_id: ctx.users.medical },
        // And a third time, by the same address as an external contact.
        { member_type: "external", member_email: "MED@h.com", member_name: "Dr Mehta" },
      ]);
      const resolved = await resolveListMembers(ctx.tdb, list.id);
      // Sending the same prescriber the same material three times because a
      // spreadsheet and a role overlapped is how a campaign becomes a complaint.
      assert.equal(resolved.length, 1, "one person, one delivery");
      assert.equal(resolved[0].recipient_email!.toLowerCase(), "med@h.com");
    });
  });

  it("resolves a country member to the MARKET — this schema has no per-user country", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // 'IN' / India is already in the fixture's countries_in_scope.
      const list = await createDistributionList(ctx.tdb, {
        name: "India", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [{ member_type: "country", country_code: "in" }]);
      const resolved = await resolveListMembers(ctx.tdb, list.id);
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].recipient_type, "country");
      assert.equal(resolved[0].country_code, "IN", "codes are upper-cased on the way in");
      assert.equal(resolved[0].recipient_name, "India");
      // No address is invented for a market.
      assert.equal(resolved[0].recipient_email, null);
    });
  });

  it("reports per-member outcomes instead of failing a pasted batch", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Mixed", createdBy: ctx.users.admin,
      });
      const result = await addMembers(ctx.tdb, list.id, [
        { member_type: "external", member_email: "good@example.com", member_name: "Good" },
        { member_type: "external", member_email: "not-an-address" },
        { member_type: "role" },                        // no identity
        { member_type: "carrier_pigeon", member_id: 1 }, // unknown type
        { member_type: "user", member_id: ctx.users.author },
        { member_type: "user", member_id: ctx.users.author }, // duplicate
      ]);
      assert.equal(result.added.length, 2, "the two valid rows landed");
      assert.equal(result.duplicates, 1);
      assert.deepEqual(
        result.invalid.map((i) => [i.index, i.reason]),
        [[1, "invalid_email"], [2, "member_identity_required"], [3, "invalid_member_type"]],
        "each bad row is reported by index so the UI can point at it",
      );
    });
  });

  it("refuses to read or write members of another tenant's list", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // distribution_list_members carries NO tenant_id (it is scoped through
      // its parent list), so the wrapper injects nothing and the SERVICE's
      // parent-list check is the only thing standing between tenants here.
      await ctx.db.run(
        "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (99, 'Other', 'other', 'active')",
      );
      const otherTenantList = Number((await ctx.db.run(
        `INSERT INTO distribution_lists (tenant_id, name, created_by)
         VALUES (99, 'Their Audience', ?)`,
        [ctx.users.admin],
      )).lastInsertRowid);

      assert.equal(await getDistributionList(ctx.tdb, otherTenantList), null);
      for (const call of [
        () => listMembers(ctx.tdb, otherTenantList),
        () => addMembers(ctx.tdb, otherTenantList, [{ member_type: "external", member_email: "a@b.com" }]),
        () => removeMember(ctx.tdb, otherTenantList, 1),
        () => deleteDistributionList(ctx.tdb, otherTenantList),
        () => resolveListMembers(ctx.tdb, otherTenantList),
      ]) {
        await assert.rejects(
          call,
          (e: unknown) => e instanceof DistributionListError && e.code === "list_not_found",
          "a list id from another tenant is not found, never operated on",
        );
      }
      // And nothing was written to it.
      const leaked = await ctx.db.all(
        "SELECT id FROM distribution_list_members WHERE list_id = ?", [otherTenantList],
      );
      assert.equal(leaked.length, 0);
    });
  });

  it("rejects a duplicate list name case-insensitively, and counts members", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Field Force", createdBy: ctx.users.admin,
      });
      await assert.rejects(
        () => createDistributionList(ctx.tdb, { name: "field force", createdBy: ctx.users.admin }),
        (e: unknown) => e instanceof DistributionListError && e.code === "duplicate_name",
      );
      await addMembers(ctx.tdb, list.id, [
        { member_type: "user", member_id: ctx.users.author },
        { member_type: "user", member_id: ctx.users.medical },
      ]);
      const [row] = await listDistributionLists(ctx.tdb);
      assert.equal(row.member_count, 2);

      await updateDistributionList(ctx.tdb, list.id, { description: "Reps" });
      assert.equal((await getDistributionList(ctx.tdb, list.id))!.description, "Reps");
    });
  });

  it("deleting a list cascades its members away", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const list = await createDistributionList(ctx.tdb, {
        name: "Temp", createdBy: ctx.users.admin,
      });
      await addMembers(ctx.tdb, list.id, [{ member_type: "user", member_id: ctx.users.author }]);
      await deleteDistributionList(ctx.tdb, list.id);
      const rows = await ctx.db.all(
        "SELECT id FROM distribution_list_members WHERE list_id = ?", [list.id],
      );
      assert.equal(rows.length, 0);
    });
  });
});

describe("publication records — empty-state reads", () => {
  it("reads cleanly for a document that has never been published", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Every feature-7/10 surface calls these on unpublished documents, which
      // is the overwhelmingly common case. They must return an honest zero
      // rather than throwing or returning undefined counts.
      const summary = await getPublicationSummary(ctx.tdb, 1);
      assert.deepEqual(summary, {
        total_publications: 0, active_channels: 0, total_recipients: 0,
        first_published_at: null, publications: [],
      });
      assert.deepEqual(await listPublicationsForDocument(ctx.tdb, 1), []);
      assert.equal((await publishingStateForDocuments(ctx.tdb, [1, 2, 3])).size, 0);
      assert.equal((await publishingStateForDocuments(ctx.tdb, [])).size, 0);

      const page = await listPublications(ctx.tdb, { status: "active", country_code: "IN" });
      assert.deepEqual(page.publications, []);
      assert.equal(page.total, 0);
      assert.equal(page.page, 1);
    });
  });
});

describe("publishing tables are registered as tenant-scoped", () => {
  it("registers every publishing table that carries a tenant_id, and only those", () => {
    // The wrapper fails CLOSED on a registered table and does nothing at all on
    // an unregistered one, so a missing entry here is a silent cross-tenant
    // read — of, among other things, who received approved promotional material.
    for (const t of [
      "publishing_channels", "publication_records", "publication_recipients",
      "distribution_lists", "distribution_tracking",
    ]) {
      assert.ok(TENANT_SCOPED_TABLES.has(t), `${t} must be tenant-scoped`);
    }
    // distribution_list_members has no tenant_id column — registering it would
    // make the injector add a predicate against a column that does not exist,
    // and every query on it would fail. It is scoped through its parent list by
    // the service instead (see the tenant-isolation test above).
    assert.equal(
      TENANT_SCOPED_TABLES.has("distribution_list_members"), false,
      "distribution_list_members is scoped through its parent list, not directly",
    );
  });
});
