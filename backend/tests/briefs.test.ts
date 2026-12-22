import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { seedInnovationFixture, makeDocument, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { isAiAvailable } from "../src/services/aiClient.js";
import { auditRequestStore } from "../src/services/audit.js";
import { encryptAnthropicApiKey } from "../src/services/tenantAnthropic.js";
import { ensureBriefTypeGuidance } from "../src/services/briefTypeGuidance.js";
import {
  BriefError,
  canReadBrief,
  composeBriefLine,
  createBrief,
  deleteBrief,
  getBrief,
  getBriefWithGuidance,
  listBriefs,
  submitBriefWithGeneration,
  submitBriefWithoutGeneration,
  updateBrief,
  type BriefRow,
} from "../src/services/briefs.js";
import { getUserRoleIds } from "../src/services/document.js";

// ---------------------------------------------------------------------------
// Roadmap #58 — the Smart Brief Wizard.
//
// Layered on the shared innovation fixture (a real lifecycle, brands, claims
// with an efficacy/safety pairing, roles and users) because a brief's
// authorization rules are the DOCUMENT authorization rules — they only mean
// anything against a tenant that has stages, roles and scoped users in it.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 6, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let fx: InnovationFixture;
let tdb: TenantDb;

// Extra content types beyond the fixture's four, chosen because their seeded
// guidance differs in exactly the ways this feature has to honour.
let smsTypeId: number;        // text_communication — does NOT require claims
let nonPromoTypeId: number;   // carries content_type_flag = 'non_promotional'
let inactiveTypeId: number;
let unpairedTypeId: number;   // never linked to the object type

// Users whose scopes are deliberately narrower than the fixture's.
let promoOnlyUserId: number;
let brandScopedUserId: number;
let coAuthorUserId: number;

let withdrawnClaimId: number;

// Tenant B, for isolation.
let tenantB: number;
let tdbB: TenantDb;
let userB: number;

const AUTHOR = () => fx.users.author;

/** A complete set of answers that satisfies the seeded brochure requirements. */
function brochureAnswers() {
  return {
    audience: { specialty: "Endocrinology", segment: "Hospital specialists", geography: "Metro cities" },
    key_messages: {
      primary: "Position the product as the once-daily option for this patient group.",
      supporting: ["Reinforce the dosing convenience message.", "Close on the access programme."],
    },
    claim_ids: [fx.claims.efficacyAlpha],
    creative_direction: "Clean clinical layout, cool palette, one hero chart per spread.",
    specs: { page_count: 4 },
  };
}

before(async () => {
  await ensurePgMigrations(pool);
  await truncateAllTenants(pool);
  fx = await seedInnovationFixture(db);
  tdb = getTenantDb(db, fx.tenantId);

  // --- extra content types -------------------------------------------------
  const ct = async (code: string, label: string, order: number, flag: string | null, active = 1) =>
    Number((await tdb.run(
      `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard, content_type_flag)
       VALUES (?, ?, 'Material', ?, ?, 1, ?)`,
      [code, label, order, active, flag],
    )).lastInsertRowid);
  smsTypeId = await ct("text_communication", "Text Communication", 10, "promotional");
  nonPromoTypeId = await ct("presentation_internal", "Internal Presentation", 11, "non_promotional");
  inactiveTypeId = await ct("retired_format", "Retired Format", 12, "promotional", 0);
  unpairedTypeId = await ct("email", "Approved Email", 13, "promotional");

  // --- the object type <-> document type pairing CMS-210 requires ----------
  // unpairedTypeId is deliberately left out.
  for (const typeId of [
    fx.contentTypes.brochure, fx.contentTypes.socialMedia, fx.contentTypes.printAdvertising,
    fx.contentTypes.presentation, smsTypeId, nonPromoTypeId, inactiveTypeId,
  ]) {
    await tdb.run(
      "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)",
      [fx.objectTypeId, typeId],
    );
  }

  // --- narrower users -------------------------------------------------------
  const promoOnlyRole = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES ('Promo Only','promo-only','',0,'promotional')",
  )).lastInsertRowid);
  const brandScopedRole = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system, content_type_access) VALUES ('Beta Only','beta-only','',0,'both')",
  )).lastInsertRowid);

  promoOnlyUserId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('promoonly@h.com','x','Pat Promo','active')",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [promoOnlyUserId, promoOnlyRole]);

  brandScopedUserId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('betaonly@h.com','x','Bev Beta','active')",
  )).lastInsertRowid);
  await tdb.run(
    "INSERT INTO user_roles (user_id, role_id, scope_json) VALUES (?, ?, ?)",
    [brandScopedUserId, brandScopedRole, JSON.stringify({ brand_ids: [fx.brands.beta] })],
  );

  // A second holder of the Author role — can read a DRAFT-stage document
  // through the stage-owner path, which is what makes canReadBrief's
  // "reader of the generated document" path testable separately from
  // "creator of the brief".
  coAuthorUserId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('coauthor@h.com','x','Cody Coauthor','active')",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [coAuthorUserId, fx.roles.author]);

  // --- a withdrawn claim, to prove submit refuses one ----------------------
  withdrawnClaimId = Number((await tdb.run(
    `INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
     VALUES ('Alpha was previously promoted on this basis.', 'efficacy', ?, ?, 'withdrawn', ?)`,
    [fx.brands.alpha, fx.molecules.alpha, fx.users.medical],
  )).lastInsertRowid);

  // --- a design template for the generate path ------------------------------
  const templateId = Number((await tdb.run(
    `INSERT INTO design_templates
       (name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, template_data, is_standard, is_active, created_by)
     VALUES ('Standard Brochure', 'brochure', 210, 297, 1, 'portrait', ?, 1, 1, ?)`,
    [JSON.stringify({}), fx.users.admin],
  )).lastInsertRowid);
  const zone = async (name: string, type: string, y: number, h: number, sort: number) =>
    tdb.raw.run(
      `INSERT INTO design_template_zones
         (template_id, zone_name, zone_type, page_number, x, y, width, height, is_editable, is_required, constraints, mlr_checks, sort_order)
       VALUES (?, ?, ?, 1, 40, ?, 520, ?, 1, 1, '{}', '[]', ?)`,
      [templateId, name, type, y, h, sort],
    );
  await zone("Headline", "headline", 40, 90, 1);
  await zone("Body", "body_text", 150, 240, 2);
  await zone("Claims", "claims_zone", 410, 200, 3);
  await zone("Safety", "safety_info", 630, 150, 4);

  // --- brief guidance (Roadmap #59) ----------------------------------------
  await ensureBriefTypeGuidance(db);

  // --- tenant B -------------------------------------------------------------
  // Explicit id, for the same reason seedInnovationFixture uses one: it
  // inserts tenant 1 with OVERRIDING SYSTEM VALUE, which does NOT advance the
  // identity sequence that truncateAllTenants has just RESTARTed — so a plain
  // INSERT here would be handed id 1 again and collide.
  const b = await pool.query(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (2,'brief-b','brief-b','active') RETURNING id",
  );
  tenantB = b.rows[0].id;
  tdbB = getTenantDb(db, tenantB);
  const ub = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'b@b.com','x','Bee','active') RETURNING id",
    [tenantB],
  );
  userB = ub.rows[0].id;
});

after(async () => {
  await truncateAllTenants(pool);
  await pool.end();
});

// ---------------------------------------------------------------------------

describe("briefs — draft save and resume", () => {
  it("saves a draft from partial basics, before the wizard has all four", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha,
      country_code: "ind",
    });
    assert.equal(brief.status, "draft");
    assert.equal(brief.brand_id, fx.brands.alpha);
    assert.equal(brief.country_code, "IND", "country code should be normalized to upper case");
    assert.equal(brief.object_type_id, null);
    assert.equal(brief.document_type_id, null);
    assert.equal(brief.resulting_document_id, null);
    assert.equal(brief.submitted_at, null);

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("resumes a draft with every answer intact", async () => {
    const created = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    });
    await updateBrief(tdb, created.id, AUTHOR(), brochureAnswers());

    // Re-read from the database, not from the write's return value.
    const resumed = await getBrief(tdb, created.id, AUTHOR());
    assert.equal(resumed.audience.specialty, "Endocrinology");
    assert.equal(resumed.audience.segment, "Hospital specialists");
    assert.equal(resumed.key_messages.primary, brochureAnswers().key_messages.primary);
    assert.deepEqual(resumed.key_messages.supporting, brochureAnswers().key_messages.supporting);
    assert.deepEqual(resumed.claim_ids, [fx.claims.efficacyAlpha]);
    assert.match(resumed.creative_direction ?? "", /Clean clinical layout/);
    assert.equal(resumed.specs.page_count, 4);

    await deleteBrief(tdb, created.id, AUTHOR());
  });

  it("reports per-step completion against the content type's requirements", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    });

    const before = await getBriefWithGuidance(tdb, brief.id, AUTHOR());
    assert.equal(before.typeCode, "brochure");
    assert.ok(before.guidance, "the seeded brochure guidance should be found");
    assert.equal(before.steps.find((s) => s.step === 1)?.complete, true, "basics are all set");
    const audienceStep = before.steps.find((s) => s.step === 2);
    assert.equal(audienceStep?.complete, false);
    assert.deepEqual(audienceStep?.missing, ["audience_specialty"]);

    await updateBrief(tdb, brief.id, AUTHOR(), brochureAnswers());
    const after = await getBriefWithGuidance(tdb, brief.id, AUTHOR());
    for (const step of after.steps) {
      assert.equal(step.complete, true, `step ${step.step} still incomplete: ${step.missing.join(", ")}`);
    }

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("lists a user's own briefs, most recently touched first, filterable by status", async () => {
    const first = await createBrief(tdb, AUTHOR(), { brand_id: fx.brands.alpha, country_code: "IND" });
    const second = await createBrief(tdb, AUTHOR(), { brand_id: fx.brands.alpha, country_code: "GBR" });
    // Touch the first so it becomes the most recent.
    await updateBrief(tdb, first.id, AUTHOR(), { creative_direction: "Touched." });

    const list = await listBriefs(tdb, AUTHOR());
    const ids = list.map((b) => b.id);
    assert.ok(ids.indexOf(first.id) < ids.indexOf(second.id), "updated_at should drive the order");
    assert.equal(list.every((b) => b.status === "draft"), true);
    assert.equal(list.find((b) => b.id === first.id)?.brand_name, "Alpha", "the list should resolve the brand name");

    assert.equal((await listBriefs(tdb, AUTHOR(), { status: "submitted" })).length, 0);

    await deleteBrief(tdb, first.id, AUTHOR());
    await deleteBrief(tdb, second.id, AUTHOR());
  });
});

describe("briefs — requirements vary by content type (Roadmap #59 driving #58)", () => {
  it("blocks submission of a brochure missing a field that content type requires", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
      key_messages: { primary: "A single message.", supporting: [] },
    });

    await assert.rejects(
      () => submitBriefWithoutGeneration(tdb, brief.id, AUTHOR()),
      (e: unknown) => {
        assert.ok(e instanceof BriefError);
        assert.equal(e.code, "missing_required_fields");
        assert.ok(e.details.includes("supporting_messages"),
          `expected supporting_messages in ${JSON.stringify(e.details)}`);
        return true;
      },
    );

    // Still a draft — a failed submit must not half-commit.
    assert.equal((await getBrief(tdb, brief.id, AUTHOR())).status, "draft");
    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("accepts the SAME answers under a content type that does not require that field", async () => {
    // text_communication requires only audience_segment and primary_message —
    // no supporting messages, and notably no claims.
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: smsTypeId,
      audience: { segment: "Hospital specialists" },
      key_messages: { primary: "Drive a click through to the approved page.", supporting: [] },
    });

    const result = await submitBriefWithoutGeneration(tdb, brief.id, AUTHOR());
    assert.equal(result.brief.status, "submitted");
    assert.deepEqual(result.brief.claim_ids, [], "an SMS brief may legitimately carry no claims");
  });

  it("actually hides a hidden field — the value is stripped, not merely ignored", async () => {
    // social_media hides supporting_messages ("if the brief needs 'and', it's
    // two posts"); brochure hides spec_duration_seconds.
    const social = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.socialMedia,
      key_messages: { primary: "One message.", supporting: ["This should not survive."] },
    });
    assert.deepEqual(social.key_messages.supporting, [],
      "a hidden field's value must not be stored");

    const brochure = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      specs: { page_count: 6, duration_seconds: 30 },
    });
    assert.equal(brochure.specs.page_count, 6);
    assert.equal(brochure.specs.duration_seconds, undefined,
      "a hidden spec must not be stored");

    await deleteBrief(tdb, social.id, AUTHOR());
    await deleteBrief(tdb, brochure.id, AUTHOR());
  });

  it("pre-populates the specs step from format_defaults without overriding the author", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      specs: { page_count: 12 },
    });

    // Seeded brochure defaults: format, dimensions, page_count 4, channel.
    assert.equal(brief.specs.format, "Print brochure, 4-colour");
    assert.equal(brief.specs.dimensions, "A4 (210 x 297 mm)");
    assert.equal(brief.specs.channel, "Leave-behind / detail aid");
    assert.equal(brief.specs.page_count, 12, "an author's own value must win over the default");

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("replaces untouched defaults when the author switches content type mid-draft", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    });
    assert.equal(brief.specs.format, "Print brochure, 4-colour");
    assert.equal(brief.specs.page_count, 4);

    const switched = await updateBrief(tdb, brief.id, AUTHOR(), {
      document_type_id: fx.contentTypes.socialMedia,
    });
    assert.equal(switched.specs.format, "Single static post",
      "a spec the author merely accepted should follow the new content type");
    assert.equal(switched.specs.page_count, undefined,
      "social_media hides page count, so the brochure's default must be stripped");
    assert.equal(switched.specs.dimensions, "1080 x 1080 px");

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("keeps a spec the author actually typed when the content type changes", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      specs: { format: "Uncoated stock, two colours only" },
    });
    assert.equal(brief.specs.format, "Uncoated stock, two colours only");

    const switched = await updateBrief(tdb, brief.id, AUTHOR(), {
      document_type_id: fx.contentTypes.printAdvertising,
    });
    assert.equal(switched.specs.format, "Uncoated stock, two colours only",
      "an author's own answer must survive a content-type change");
    // ...while a spec they never touched still refreshes.
    assert.equal(switched.specs.dimensions, "A4 (210 x 297 mm), bleed 3 mm");

    await deleteBrief(tdb, brief.id, AUTHOR());
  });
});

describe("briefs — submit without generating", () => {
  let brief: BriefRow;

  it("submits, leaving no document behind", async () => {
    brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
    });

    const result = await submitBriefWithoutGeneration(tdb, brief.id, AUTHOR());
    assert.equal(result.brief.status, "submitted");
    assert.ok(result.brief.submitted_at, "submitted_at should be stamped");
    assert.equal(result.brief.resulting_document_id, null,
      "the whole point of this path is that nothing is generated");
  });

  it("refuses to edit or re-submit an already submitted brief", async () => {
    await assert.rejects(
      () => updateBrief(tdb, brief.id, AUTHOR(), { creative_direction: "Second thoughts." }),
      (e: unknown) => e instanceof BriefError && e.code === "brief_already_submitted",
    );
    await assert.rejects(
      () => submitBriefWithoutGeneration(tdb, brief.id, AUTHOR()),
      (e: unknown) => e instanceof BriefError && e.code === "brief_already_submitted",
    );
  });

  it("refuses a claim that is not approved", async () => {
    const withWithdrawn = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
      claim_ids: [fx.claims.efficacyAlpha, withdrawnClaimId],
    });

    await assert.rejects(
      () => submitBriefWithoutGeneration(tdb, withWithdrawn.id, AUTHOR()),
      (e: unknown) => {
        assert.ok(e instanceof BriefError);
        assert.equal(e.code, "unknown_or_unapproved_claims");
        assert.ok(e.details.includes(withdrawnClaimId));
        return true;
      },
    );

    await deleteBrief(tdb, withWithdrawn.id, AUTHOR());
  });
});

describe("briefs — submit and generate", () => {
  it("composes the one-line brief deterministically from the structured answers", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
      specs: { page_count: 4 },
    });
    const full = await getBrief(tdb, brief.id, AUTHOR());

    const line = composeBriefLine(full);
    assert.match(line, /once-daily option for this patient group/);
    assert.match(line, /Audience: Endocrinology, Hospital specialists, Metro cities\./);
    assert.match(line, /Supporting messages: .*dosing convenience/);
    assert.match(line, /Creative direction: Clean clinical layout/);
    assert.match(line, /Format: /);
    assert.ok(line.length <= 2000, "must fit the existing endpoint's 2000-character limit");
    // Deterministic: same row in, same line out.
    assert.equal(line, composeBriefLine(full));

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("falls back to a label rather than an empty brief line", async () => {
    const empty: BriefRow = {
      id: 7, brand_id: 1, country_code: "IND", object_type_id: 1, document_type_id: 1,
      status: "draft", audience: {}, key_messages: { supporting: [] }, claim_ids: [],
      creative_direction: null, specs: {}, resulting_document_id: null,
      created_by: 1, created_at: "", updated_at: "", submitted_at: null,
    };
    assert.equal(composeBriefLine(empty, "Alpha brochure"), "Alpha brochure");
    assert.equal(composeBriefLine(empty), "Brief 7");
  });

  it("explains the choice rather than failing in the generator when a valid brief has no claims", async () => {
    // text_communication does not require claims, so this brief is complete
    // and submittable — but generateFromBrief cannot build a draft from zero
    // approved claims.
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: smsTypeId,
      audience: { segment: "Hospital specialists" },
      key_messages: { primary: "Drive a click to approved content.", supporting: [] },
    });

    await assert.rejects(
      () => submitBriefWithGeneration(db, tdb, fx.tenantId, brief.id, AUTHOR()),
      (e: unknown) => {
        assert.ok(e instanceof BriefError);
        assert.equal(e.code, "claims_required_for_generation");
        assert.match(e.message, /without generating/);
        return true;
      },
    );
    assert.equal((await getBrief(tdb, brief.id, AUTHOR())).status, "draft",
      "a refused generation must leave the brief editable");

    await deleteBrief(tdb, brief.id, AUTHOR());
  });

  it("hands the finished brief to the existing generator and stamps the result", async (t) => {
    const key = "brief-generation-regression-fixture";
    await pool.query("INSERT INTO tenant_anthropic_settings(tenant_id,api_key_enc,enabled,model) VALUES($1,$2,1,'brief-fixture')",
      [fx.tenantId, encryptAnthropicApiKey(key)]);
    t.after(() => pool.query("DELETE FROM tenant_anthropic_settings WHERE tenant_id=$1", [fx.tenantId]));
    const complete = t.mock.method(Anthropic.Messages.prototype, "create", function (this: { _client: { apiKey: string } }) {
      assert.equal(this._client.apiKey, key);
      return { content: [{ type: "text", text: '{"headline":"Synthetic brief"}' }], usage: { input_tokens: 10, output_tokens: 5 } };
    });

    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
    });

    const result = await auditRequestStore.run({ tenantId: fx.tenantId, captured: false },
      () => submitBriefWithGeneration(db, tdb, fx.tenantId, brief.id, AUTHOR()));
    assert.equal(complete.mock.callCount(), 1);

    assert.equal(result.brief.status, "submitted");
    assert.ok(result.brief.submitted_at);
    assert.equal(result.brief.resulting_document_id, result.generation.documentId,
      "the brief must point at the document it produced");

    // A real document, in the real workflow — not a floating text blob. This
    // is the thin integration check: generateFromBrief's own behaviour is
    // covered by briefGenerator.test.ts and is not re-tested here.
    const doc = await tdb.get<{ id: number; document_type_id: number; target_country: string }>(
      "SELECT id, document_type_id, target_country FROM documents WHERE id = ?",
      [result.generation.documentId],
    );
    assert.ok(doc, "the generated document should exist");
    assert.equal(doc.document_type_id, fx.contentTypes.brochure);
    assert.equal(doc.target_country, "IND", "new documents store the CMS canonical alpha-3 country code");

    // Claims came through verbatim from the approved library, as they do on
    // the existing single-page path.
    assert.deepEqual(
      result.generation.claimsUsed.map((c) => c.claimId),
      [fx.claims.efficacyAlpha],
    );
    assert.equal(result.generation.safetyClaimsPaired.length, 1,
      "the fixture's efficacy claim has a paired safety claim");
    assert.equal(result.generation.safetyClaimsPaired[0]!.claimId, fx.claims.safetyAlpha);
  });

  it("leaves the brief an editable draft when the AI is unavailable", async (t) => {
    if (isAiAvailable()) {
      t.skip("ANTHROPIC_API_KEY is configured — the success path is covered above");
      return;
    }

    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
    });

    await assert.rejects(() => submitBriefWithGeneration(db, tdb, fx.tenantId, brief.id, AUTHOR()));

    const after = await getBrief(tdb, brief.id, AUTHOR());
    assert.equal(after.status, "draft", "an AI outage must not consume the brief");
    assert.equal(after.resulting_document_id, null);
    assert.equal(after.submitted_at, null);

    await deleteBrief(tdb, brief.id, AUTHOR());
  });
});

describe("briefs — authorization on the inputs", () => {
  it("refuses a brand the user is scoped away from, and allows one they are scoped to", async () => {
    await assert.rejects(
      () => createBrief(tdb, brandScopedUserId, { brand_id: fx.brands.alpha, country_code: "IND" }),
      (e: unknown) => e instanceof BriefError && e.code === "brand_not_permitted",
    );

    const allowed = await createBrief(tdb, brandScopedUserId, { brand_id: fx.brands.beta, country_code: "IND" });
    assert.equal(allowed.brand_id, fx.brands.beta);
    await deleteBrief(tdb, allowed.id, brandScopedUserId);
  });

  it("the material type decides the content type: a promotional-only user may brief a promotional material whatever flag the document type carries", async () => {
    // The document type is flagged non-promotional, but the material type (object_type) is promotional: allowed.
    const ok = await createBrief(tdb, promoOnlyUserId, {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: nonPromoTypeId,
    });
    await deleteBrief(tdb, ok.id, promoOnlyUserId);
    const plain = await createBrief(tdb, promoOnlyUserId, {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    });
    await deleteBrief(tdb, plain.id, promoOnlyUserId);
  });

  it("refuses a non-promotional material type to a promotional-only user", async () => {
    const npOt = Number((await tdb.run(
      "INSERT INTO object_types (name, slug, id_prefix, content_type_flag) VALUES ('NP Material', 'np-material', 'NPM', 'non_promotional')", [],
    )).lastInsertRowid);
    await tdb.run("INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)", [npOt, fx.contentTypes.brochure]);
    await assert.rejects(
      () => createBrief(tdb, promoOnlyUserId, {
        brand_id: fx.brands.alpha, country_code: "IND",
        object_type_id: npOt, document_type_id: fx.contentTypes.brochure,
      }),
      (e: unknown) => e instanceof BriefError && e.code === "content_type_not_permitted",
    );
  });

  it("refuses a document type not configured for the chosen object type", async () => {
    await assert.rejects(
      () => createBrief(tdb, AUTHOR(), {
        brand_id: fx.brands.alpha, country_code: "IND",
        object_type_id: fx.objectTypeId, document_type_id: unpairedTypeId,
      }),
      (e: unknown) => e instanceof BriefError && e.code === "document_type_not_allowed_for_content_type",
    );
  });

  it("refuses an inactive document type", async () => {
    await assert.rejects(
      () => createBrief(tdb, AUTHOR(), {
        brand_id: fx.brands.alpha, country_code: "IND",
        object_type_id: fx.objectTypeId, document_type_id: inactiveTypeId,
      }),
      (e: unknown) => e instanceof BriefError && e.code === "invalid_document_type",
    );
  });

  it("refuses a malformed country code", async () => {
    await assert.rejects(
      () => createBrief(tdb, AUTHOR(), { brand_id: fx.brands.alpha, country_code: "IN" }),
      (e: unknown) => e instanceof BriefError && e.code === "invalid_country_code",
    );
  });

  it("re-checks the inputs at submit, not only at create", async () => {
    const brief = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
    });
    // The admin retires the content type after the draft was written.
    await tdb.run("UPDATE content_taxonomy SET is_active = 0 WHERE id = ?", [fx.contentTypes.brochure]);
    await assert.rejects(
      () => submitBriefWithoutGeneration(tdb, brief.id, AUTHOR()),
      (e: unknown) => e instanceof BriefError && e.code === "invalid_document_type",
    );
    await tdb.run("UPDATE content_taxonomy SET is_active = 1 WHERE id = ?", [fx.contentTypes.brochure]);
    await deleteBrief(tdb, brief.id, AUTHOR());
  });
});

describe("briefs — who can read and edit one", () => {
  let draft: BriefRow;

  it("keeps a draft private to its author", async () => {
    draft = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
      ...brochureAnswers(),
    });

    await assert.rejects(
      () => getBrief(tdb, draft.id, coAuthorUserId),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
    assert.equal(
      (await listBriefs(tdb, coAuthorUserId)).some((b) => b.id === draft.id), false,
      "another author's draft must not appear in the resume list",
    );
  });

  it("lets a tenant admin read and list every brief", async () => {
    const seen = await getBrief(tdb, draft.id, fx.users.admin);
    assert.equal(seen.id, draft.id);
    assert.ok((await listBriefs(tdb, fx.users.admin)).some((b) => b.id === draft.id));
  });

  it("refuses edits from anyone but the author", async () => {
    await assert.rejects(
      () => updateBrief(tdb, draft.id, coAuthorUserId, { creative_direction: "Mine now." }),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
  });

  it("opens a generated brief to whoever can read the document it produced", async () => {
    // Stamped directly rather than through generation, so the visibility rule
    // is tested on its own terms and not behind an AI call.
    const documentId = await makeDocument(tdb, fx, {
      // Explicit number: makeDocument's own counter starts at 0001, which the
      // generate-path case above has already consumed through the real
      // object_types.sequence_counter.
      number: "HET-2026-9001",
      stageId: fx.stages.draft, createdBy: AUTHOR(),
      brandId: fx.brands.alpha, documentTypeId: fx.contentTypes.brochure,
    });
    await tdb.run(
      "UPDATE briefs SET status = 'submitted', submitted_at = NOW(), resulting_document_id = ? WHERE id = ?",
      [documentId, draft.id],
    );

    const generated = await getBrief(tdb, draft.id, AUTHOR());
    assert.equal(generated.resulting_document_id, documentId);

    // coAuthor holds the Author role, which owns the Draft stage — so canRead
    // says yes to the document, and canReadBrief therefore says yes to the brief.
    const coAuthorRoles = await getUserRoleIds(tdb, coAuthorUserId);
    assert.equal(await canReadBrief(tdb, coAuthorRoles, generated, coAuthorUserId), true);
    const readBack = await getBrief(tdb, draft.id, coAuthorUserId);
    assert.equal(readBack.id, draft.id);

    // The outsider holds only the Viewer role, has no stage grant and did not
    // create anything — canRead says no to the document, so no to the brief.
    const outsiderRoles = await getUserRoleIds(tdb, fx.users.outsider);
    assert.equal(await canReadBrief(tdb, outsiderRoles, generated, fx.users.outsider), false);
    await assert.rejects(
      () => getBrief(tdb, draft.id, fx.users.outsider),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
  });

  it("still keeps a generated brief out of other people's resume lists", async () => {
    assert.equal(
      (await listBriefs(tdb, coAuthorUserId)).some((b) => b.id === draft.id), false,
      "readable-for-provenance must not mean listed",
    );
  });
});

describe("briefs — tenant isolation", () => {
  it("does not let another tenant read or list a brief", async () => {
    const mine = await createBrief(tdb, AUTHOR(), { brand_id: fx.brands.alpha, country_code: "IND" });

    await assert.rejects(
      () => getBrief(tdbB, mine.id, userB),
      (e: unknown) => e instanceof BriefError && e.code === "brief_not_found",
    );
    assert.deepEqual(await listBriefs(tdbB, userB), []);

    await deleteBrief(tdb, mine.id, AUTHOR());
  });

  it("does not let another tenant delete or submit one", async () => {
    const mine = await createBrief(tdb, AUTHOR(), { brand_id: fx.brands.alpha, country_code: "IND" });

    await assert.rejects(
      () => deleteBrief(tdbB, mine.id, userB),
      (e: unknown) => e instanceof BriefError && e.code === "brief_not_found",
    );
    await assert.rejects(
      () => submitBriefWithoutGeneration(tdbB, mine.id, userB),
      (e: unknown) => e instanceof BriefError && e.code === "brief_not_found",
    );

    assert.equal((await getBrief(tdb, mine.id, AUTHOR())).status, "draft");
    await deleteBrief(tdb, mine.id, AUTHOR());
  });
});
