import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  BRIEF_FIELD_KEYS,
  SPEC_FIELD_SUBKEY,
  BriefGuidanceError,
  deleteBriefTypeGuidance,
  ensureBriefTypeGuidance,
  getBriefTypeGuidance,
  getBriefTypeGuidanceForDocumentType,
  getEffectiveFieldRequirements,
  listBriefTypeGuidance,
  upsertBriefTypeGuidance,
  type BriefFieldKey,
} from "../src/services/briefTypeGuidance.js";
// The ACTUAL constant the seed was carried forward from, imported rather than
// re-typed, so "the 12 entries still match" is checked against the source of
// truth instead of against a copy that would drift with it.
import { BRIEF_GUIDANCE } from "../../frontend/src/lib/briefGuidance.js";

// ---------------------------------------------------------------------------
// Roadmap #59 — structured per-content-type brief guidance.
//
// Two tenants throughout, because almost every claim worth making here ("the
// seed produced 12 rows", "the admin edited brochure") is only meaningful if
// it is also false for the other tenant.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number;
let tenantB: number;
let tdbA: TenantDb;
let tdbB: TenantDb;
let brochureTypeIdA: number;

// File-level hooks, deliberately NOT inside the first describe: node:test runs
// a describe's after() as soon as that describe finishes, so a pool closed
// there would be dead by the time the later suites ran.
before(async () => {
  await ensurePgMigrations(pool);
  // Start from a clean slate: ensureBriefTypeGuidance() seeds EVERY tenant,
  // so a tenant left behind by an earlier suite would otherwise be counted.
  await truncateAllTenants(pool);
  const a = await pool.query("INSERT INTO tenants (name, slug) VALUES ('btg-a','btg-a') RETURNING id");
  tenantA = a.rows[0].id;
  const b = await pool.query("INSERT INTO tenants (name, slug) VALUES ('btg-b','btg-b') RETURNING id");
  tenantB = b.rows[0].id;
  tdbA = getTenantDb(db, tenantA);
  tdbB = getTenantDb(db, tenantB);

  // Both tenants were created AFTER migration 075 ran, so they are exactly
  // the case ensureBriefTypeGuidance() exists for. Seeding them through it
  // rather than through the migration is therefore also a test of the boot
  // backfill path.
  await ensureBriefTypeGuidance(db);

  const ct = await pool.query(
    `INSERT INTO content_taxonomy (tenant_id, type_code, type_label, category, display_order, is_active, is_standard)
     VALUES ($1,'brochure','Brochure','Material',1,1,1) RETURNING id`,
    [tenantA],
  );
  brochureTypeIdA = ct.rows[0].id;
});

after(async () => {
  // TRUNCATE ... CASCADE rather than DELETE: content_taxonomy (and most of
  // the schema) references tenants without ON DELETE CASCADE.
  await truncateAllTenants(pool);
  await pool.end();
});

describe("briefTypeGuidance — seed carried forward from BRIEF_GUIDANCE", () => {
  it("seeds exactly one row per BRIEF_GUIDANCE content type — no additions, no omissions", async () => {
    const rows = await listBriefTypeGuidance(tdbA);
    const seeded = rows.map((r) => r.content_type_code).sort();
    const expected = Object.keys(BRIEF_GUIDANCE).sort();

    assert.equal(expected.length, 12, "BRIEF_GUIDANCE should still be the 12-entry constant this seed was built from");
    assert.deepEqual(seeded, expected);
  });

  it("gives every seeded row a complete, disjoint partition of the field vocabulary", async () => {
    const rows = await listBriefTypeGuidance(tdbA);
    for (const row of rows) {
      const all = [...row.required_fields, ...row.optional_fields, ...row.hidden_fields];
      const unique = new Set(all);
      assert.equal(
        unique.size, all.length,
        `${row.content_type_code}: a field key appears in more than one list`,
      );
      assert.deepEqual(
        [...unique].sort(), [...BRIEF_FIELD_KEYS].sort(),
        `${row.content_type_code}: lists do not cover the field vocabulary exactly once`,
      );
    }
  });

  it("carries the guidance forward as real prose in the new shape, not as a dump of the old fields", async () => {
    const rows = await listBriefTypeGuidance(tdbA);
    for (const row of rows) {
      const original = BRIEF_GUIDANCE[row.content_type_code];
      assert.ok(original, `${row.content_type_code}: no BRIEF_GUIDANCE entry to carry forward`);

      assert.ok(
        (row.channel_guidance ?? "").length > 150,
        `${row.content_type_code}: channel_guidance is too short to be real guidance`,
      );
      assert.ok(
        (row.compliance_reminders ?? "").length > 150,
        `${row.content_type_code}: compliance_reminders is too short to be real guidance`,
      );
      // Rewritten, not copied: neither new column is byte-identical to the old
      // overview, nor to the tips mechanically joined together.
      assert.notEqual(row.channel_guidance, original.overview);
      assert.notEqual(row.compliance_reminders, original.tips.join(" "));
      assert.notEqual(row.compliance_reminders, original.tips.join("\n"));
      // Both columns are prose (sentences), not a bulleted field dump.
      assert.ok(
        (row.channel_guidance ?? "").includes(". "),
        `${row.content_type_code}: channel_guidance does not read as prose`,
      );
    }
  });

  it("never sets a format default for a spec field it hides", async () => {
    const rows = await listBriefTypeGuidance(tdbA);
    for (const row of rows) {
      const hiddenSubkeys = new Set(
        row.hidden_fields
          .map((key) => SPEC_FIELD_SUBKEY[key])
          .filter((v): v is string => typeof v === "string"),
      );
      for (const defaultKey of Object.keys(row.format_defaults)) {
        assert.ok(
          !hiddenSubkeys.has(defaultKey),
          `${row.content_type_code}: pre-populates "${defaultKey}" but hides the field that would show it`,
        );
      }
      assert.ok(
        Object.keys(row.format_defaults).length > 0,
        `${row.content_type_code}: seeded with no format defaults at all`,
      );
    }
  });

  it("expresses the old prose tips structurally where they were really field rules", async () => {
    // "Pick exactly one claim. If the brief needs 'and', it's two posts."
    const social = await getBriefTypeGuidance(tdbA, "social_media");
    assert.ok(social);
    assert.ok(social.hidden_fields.includes("supporting_messages"),
      "social_media should not collect supporting messages at all");

    // "SMS is capped at 160 characters. There's no room for a clinical claim."
    const sms = await getBriefTypeGuidance(tdbA, "text_communication");
    assert.ok(sms);
    assert.ok(!sms.required_fields.includes("claim_ids"),
      "text_communication must not require claims");
    assert.ok(sms.optional_fields.includes("claim_ids"),
      "text_communication should still allow claims, just not demand them");

    // "Video briefs are really storyboard briefs — think in scenes."
    const video = await getBriefTypeGuidance(tdbA, "video");
    assert.ok(video);
    assert.ok(video.required_fields.includes("spec_duration_seconds"),
      "a video brief is meaningless without a running time");
    assert.ok(video.hidden_fields.includes("spec_page_count"),
      "a video has no page count");

    // Required fields genuinely differ per type — the premise of the feature.
    const brochure = await getBriefTypeGuidance(tdbA, "brochure");
    assert.ok(brochure);
    assert.notDeepEqual(
      [...brochure.required_fields].sort(),
      [...sms.required_fields].sort(),
      "a brochure and an SMS should not demand the same fields",
    );
  });

  it("is idempotent — re-running the backfill neither duplicates nor overwrites", async () => {
    await upsertBriefTypeGuidance(tdbA, "brochure", {
      required_fields: ["primary_message"],
      optional_fields: ["claim_ids"],
      hidden_fields: [],
      format_defaults: { page_count: 99 },
      channel_guidance: "Tenant A's own brochure guidance.",
      compliance_reminders: "Tenant A's own brochure reminders.",
    });

    await ensureBriefTypeGuidance(db);

    const rows = await listBriefTypeGuidance(tdbA);
    assert.equal(rows.length, 12, "backfill duplicated rows");
    const brochure = await getBriefTypeGuidance(tdbA, "brochure");
    assert.equal(brochure?.channel_guidance, "Tenant A's own brochure guidance.",
      "backfill clobbered an admin's own edit");
    assert.deepEqual(brochure?.format_defaults, { page_count: 99 });

    // Put it back so later cases see the shipped configuration.
    await deleteBriefTypeGuidance(tdbA, "brochure");
    await ensureBriefTypeGuidance(db);
    const restored = await getBriefTypeGuidance(tdbA, "brochure");
    assert.ok(restored);
    assert.ok(restored.required_fields.includes("spec_page_count"));
  });
});

describe("briefTypeGuidance — admin CRUD", () => {
  it("creates a configuration for a content type that had none", async () => {
    const row = await upsertBriefTypeGuidance(tdbA, "custom_leave_piece", {
      required_fields: ["primary_message", "claim_ids"],
      optional_fields: ["audience_specialty"],
      hidden_fields: ["spec_duration_seconds"],
      format_defaults: { format: "Custom", page_count: 2 },
      channel_guidance: "A tenant-specific piece.",
      compliance_reminders: "Reviewed under the standard promotional rules.",
    });

    assert.equal(row.content_type_code, "custom_leave_piece");
    assert.deepEqual(row.required_fields, ["primary_message", "claim_ids"]);
    assert.deepEqual(row.hidden_fields, ["spec_duration_seconds"]);
    assert.deepEqual(row.format_defaults, { format: "Custom", page_count: 2 });
    assert.equal(row.channel_guidance, "A tenant-specific piece.");
  });

  it("replaces the whole configuration in place on a second write", async () => {
    const first = await getBriefTypeGuidance(tdbA, "custom_leave_piece");
    assert.ok(first);

    const updated = await upsertBriefTypeGuidance(tdbA, "custom_leave_piece", {
      required_fields: ["audience_segment"],
      optional_fields: [],
      hidden_fields: [],
      format_defaults: {},
      channel_guidance: "Rewritten.",
    });

    assert.equal(updated.id, first.id, "upsert should update the same row, not insert a second");
    assert.deepEqual(updated.required_fields, ["audience_segment"]);
    // Lists are replaced wholesale, not merged — the previously required
    // primary_message/claim_ids are gone.
    assert.deepEqual(updated.optional_fields, []);
    assert.deepEqual(updated.hidden_fields, []);
    assert.deepEqual(updated.format_defaults, {});
    assert.equal(updated.compliance_reminders, null, "omitted prose should clear, not persist");

    const listed = await listBriefTypeGuidance(tdbA);
    assert.equal(listed.filter((r) => r.content_type_code === "custom_leave_piece").length, 1);
  });

  it("deletes a configuration, and refuses to delete one that is not there", async () => {
    await deleteBriefTypeGuidance(tdbA, "custom_leave_piece");
    assert.equal(await getBriefTypeGuidance(tdbA, "custom_leave_piece"), null);

    await assert.rejects(
      () => deleteBriefTypeGuidance(tdbA, "custom_leave_piece"),
      (e: unknown) => e instanceof BriefGuidanceError && e.code === "guidance_not_found",
    );
  });

  it("trims blank prose to null rather than storing empty strings", async () => {
    const row = await upsertBriefTypeGuidance(tdbA, "blank_prose_probe", {
      required_fields: [],
      channel_guidance: "   ",
      compliance_reminders: "",
    });
    assert.equal(row.channel_guidance, null);
    assert.equal(row.compliance_reminders, null);
    await deleteBriefTypeGuidance(tdbA, "blank_prose_probe");
  });
});

describe("briefTypeGuidance — write validation", () => {
  it("rejects a field key that is not in the vocabulary, and names it", async () => {
    await assert.rejects(
      () => upsertBriefTypeGuidance(tdbA, "brochure", { required_fields: ["budget_in_euros"] }),
      (e: unknown) => {
        assert.ok(e instanceof BriefGuidanceError);
        assert.equal(e.code, "unknown_field_key");
        assert.match(e.message, /budget_in_euros/);
        return true;
      },
    );
  });

  it("rejects the Basics fields, which are deliberately not configurable", async () => {
    // brand / country / object type / document type select the guidance row
    // itself, so they are not expressible in the vocabulary at all.
    for (const key of ["brand_id", "country_code", "document_type_id"]) {
      await assert.rejects(
        () => upsertBriefTypeGuidance(tdbA, "brochure", { hidden_fields: [key] }),
        (e: unknown) => e instanceof BriefGuidanceError && e.code === "unknown_field_key",
        `${key} should not be configurable`,
      );
    }
  });

  it("rejects a field placed in two lists, and names both lists", async () => {
    await assert.rejects(
      () => upsertBriefTypeGuidance(tdbA, "brochure", {
        required_fields: ["claim_ids"],
        hidden_fields: ["claim_ids"],
      }),
      (e: unknown) => {
        assert.ok(e instanceof BriefGuidanceError);
        assert.equal(e.code, "field_in_two_lists");
        assert.match(e.message, /claim_ids/);
        assert.match(e.message, /required_fields/);
        assert.match(e.message, /hidden_fields/);
        return true;
      },
    );
  });

  it("rejects format_defaults that is not a JSON object", async () => {
    await assert.rejects(
      () => upsertBriefTypeGuidance(tdbA, "brochure", { format_defaults: ["A4"] }),
      (e: unknown) => e instanceof BriefGuidanceError && e.code === "invalid_format_defaults",
    );
  });

  it("de-duplicates a key repeated within one list instead of failing", async () => {
    const row = await upsertBriefTypeGuidance(tdbA, "dedupe_probe", {
      required_fields: ["claim_ids", "claim_ids", "primary_message"],
    });
    assert.deepEqual(row.required_fields, ["claim_ids", "primary_message"]);
    await deleteBriefTypeGuidance(tdbA, "dedupe_probe");
  });

  it("rejects an empty content type code", async () => {
    await assert.rejects(
      () => upsertBriefTypeGuidance(tdbA, "   ", { required_fields: [] }),
      (e: unknown) => e instanceof BriefGuidanceError && e.code === "invalid_content_type_code",
    );
  });
});

describe("briefTypeGuidance — fallback when a content type has no row", () => {
  it("returns null rather than inventing a configuration", async () => {
    assert.equal(await getBriefTypeGuidance(tdbA, "never_configured"), null);
  });

  it("treats every field as optional, so an unconfigured type is still briefable", () => {
    const reqs = getEffectiveFieldRequirements(null);
    assert.equal(Object.keys(reqs).length, BRIEF_FIELD_KEYS.length);
    for (const key of BRIEF_FIELD_KEYS) {
      assert.equal(reqs[key], "optional", `${key} should fall back to optional, not required or hidden`);
    }
  });

  it("treats a field named in no list as optional", async () => {
    const row = await upsertBriefTypeGuidance(tdbA, "partial_probe", {
      required_fields: ["primary_message"],
      hidden_fields: ["spec_duration_seconds"],
    });
    const reqs = getEffectiveFieldRequirements(row);
    assert.equal(reqs.primary_message, "required");
    assert.equal(reqs.spec_duration_seconds, "hidden");
    assert.equal(reqs.audience_geography, "optional", "an unnamed field should be optional");
    await deleteBriefTypeGuidance(tdbA, "partial_probe");
  });

  it("fails closed — hidden beats required if a hand-edited row holds both", () => {
    const reqs = getEffectiveFieldRequirements({
      id: 1,
      content_type_code: "hand_edited",
      required_fields: ["claim_ids"] as BriefFieldKey[],
      optional_fields: [],
      hidden_fields: ["claim_ids"] as BriefFieldKey[],
      format_defaults: {},
      channel_guidance: null,
      compliance_reminders: null,
      created_at: "", updated_at: "",
    });
    assert.equal(reqs.claim_ids, "hidden");
  });
});

describe("briefTypeGuidance — resolution by document type id", () => {
  it("resolves guidance through content_taxonomy.type_code", async () => {
    const { typeCode, guidance } = await getBriefTypeGuidanceForDocumentType(tdbA, brochureTypeIdA);
    assert.equal(typeCode, "brochure");
    assert.ok(guidance);
    assert.equal(guidance.content_type_code, "brochure");
  });

  it("returns nulls for a document type that does not exist in this tenant", async () => {
    const result = await getBriefTypeGuidanceForDocumentType(tdbA, 999_999);
    assert.deepEqual(result, { typeCode: null, guidance: null });
  });

  it("does not resolve another tenant's content taxonomy row", async () => {
    const result = await getBriefTypeGuidanceForDocumentType(tdbB, brochureTypeIdA);
    assert.deepEqual(result, { typeCode: null, guidance: null });
  });
});

describe("briefTypeGuidance — tenant isolation", () => {
  it("seeds each tenant its own 12 rows", async () => {
    assert.equal((await listBriefTypeGuidance(tdbA)).length, 12);
    assert.equal((await listBriefTypeGuidance(tdbB)).length, 12);
  });

  it("keeps one tenant's edit invisible to the other", async () => {
    await upsertBriefTypeGuidance(tdbA, "email", {
      required_fields: ["audience_geography"],
      optional_fields: [],
      hidden_fields: [],
      format_defaults: { format: "A-only" },
      channel_guidance: "Tenant A only.",
    });

    const a = await getBriefTypeGuidance(tdbA, "email");
    const b = await getBriefTypeGuidance(tdbB, "email");
    assert.equal(a?.channel_guidance, "Tenant A only.");
    assert.deepEqual(a?.required_fields, ["audience_geography"]);

    assert.ok(b);
    assert.notEqual(b.channel_guidance, "Tenant A only.");
    assert.deepEqual(b.required_fields, ["audience_specialty", "primary_message", "claim_ids"]);
    assert.deepEqual(b.format_defaults, { format: "Responsive HTML email", channel: "Approved email (HCP)" });
  });

  it("keeps a tenant-specific content type out of the other tenant entirely", async () => {
    await upsertBriefTypeGuidance(tdbB, "b_only_type", { required_fields: ["claim_ids"] });

    assert.ok(await getBriefTypeGuidance(tdbB, "b_only_type"));
    assert.equal(await getBriefTypeGuidance(tdbA, "b_only_type"), null);

    const aCodes = (await listBriefTypeGuidance(tdbA)).map((r) => r.content_type_code);
    assert.ok(!aCodes.includes("b_only_type"));

    await deleteBriefTypeGuidance(tdbB, "b_only_type");
  });

  it("does not let one tenant delete the other's configuration", async () => {
    await assert.rejects(
      () => deleteBriefTypeGuidance(tdbA, "b_only_type"),
      (e: unknown) => e instanceof BriefGuidanceError && e.code === "guidance_not_found",
    );
    assert.equal((await listBriefTypeGuidance(tdbB)).length, 12, "tenant B's rows should be untouched");
  });
});
