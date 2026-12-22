import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
  TEST_URL,
  makeDb,
  ensurePgMigrations,
  withRollback,
  truncateAllTenants,
} from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  canTransition,
  canEdit,
  canRead,
  canAnnotateDocument,
  canModifyDocumentClaims,
  canAnchorClaimsOnDocument,
  createDocument,
  performTransition,
  updateDocumentData,
  listAvailableTransitions,
  bindingHash,
  formatDocumentNumber,
  TransitionConflictError,
  TransitionForbiddenError,
  TransitionValidationError,
  getUserRoleIds,
  type StageRow,
  type TransitionRow,
} from "../src/services/document.js";
import {
  listBrandsForMolecule,
  listMoleculesForTherapyArea,
  listTherapyAreas,
} from "../src/services/relationalReferenceData.js";

const TENANT_ID = 1;
const TENANT_SLUG = "hetero";

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  lifecycleId: number;
  stageIntake: number;
  stageBriefing: number;
  stageMedical: number;
  stageFinal: number;
  roleAdmin: number;
  roleSpoc: number;
  roleTherapy: number;
  roleMedical: number;
  roleCompliance: number;
  userAdmin: number;
  userSpoc: number;
  userTherapy: number;
  userMedical: number;
  userCompliance: number;
  userOutsider: number;
  txSubmit: number;
  txSendForMed: number;
  txSendBack: number;
  txApprove: number;
  txReject: number;
}

interface FixtureContext extends Fixture {
  db: ReturnType<typeof makeDb>;
  tdb: ReturnType<typeof getTenantDb>;
}

async function resetDb(q: pg.Pool | pg.PoolClient = pool): Promise<void> {
  await truncateAllTenants(q);
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', ?, 'active')",
    [TENANT_ID, TENANT_SLUG],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const roleAdmin = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Tenant Admin", "tenant-admin"],
  )).lastInsertRowid);
  const roleSpoc = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Country SPOC", "country-spoc"],
  )).lastInsertRowid);
  const roleTherapy = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Therapy Lead Marketing", "therapy-lead"],
  )).lastInsertRowid);
  const roleMedical = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Medical Reviewer", "medical-reviewer"],
  )).lastInsertRowid);
  const roleCompliance = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Compliance Officer", "compliance-officer"],
  )).lastInsertRowid);

  const userAdmin = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["admin@h.com", "Admin"],
  )).lastInsertRowid);
  const userSpoc = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["spoc@h.com", "Spoc"],
  )).lastInsertRowid);
  const userTherapy = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["therapy@h.com", "Therapy"],
  )).lastInsertRowid);
  const userMedical = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["medical@h.com", "Medical"],
  )).lastInsertRowid);
  const userCompliance = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["compliance@h.com", "Compliance"],
  )).lastInsertRowid);
  const userOutsider = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["outsider@h.com", "Outsider"],
  )).lastInsertRowid);

  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc, roleSpoc]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userTherapy, roleTherapy]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userMedical, roleMedical]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userCompliance, roleCompliance]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);

  await tdb.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Brand', 'brand', 'brand_picker', 1, 0, '{}')",
    [objectTypeId],
  );
  await tdb.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Molecule', 'molecule', 'molecule_picker', 1, 1, '{}')",
    [objectTypeId],
  );
  await tdb.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Country', 'target-country', 'country_picker', 1, 2, '{}')",
    [objectTypeId],
  );
  await tdb.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Asset', 'asset-type', 'single_select', 1, 3, '{\"options\":[\"VA\"]}')",
    [objectTypeId],
  );

  await db.run(
    "INSERT INTO brands (id, tenant_id, name, status, registered_countries) OVERRIDING SYSTEM VALUE VALUES (1, ?, 'Glycomet', 'active', '[]')",
    [TENANT_ID],
  );
  await db.run(
    "INSERT INTO molecules (id, tenant_id, inn_name, strengths, is_combination, parent_molecule_ids) OVERRIDING SYSTEM VALUE VALUES (1, ?, 'Metformin', '[]', 0, '[]')",
    [TENANT_ID],
  );
  await tdb.run("UPDATE brands SET molecule_id = ? WHERE id = ?", [1, 1]);

  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const insertStage = async (
    name: string,
    slug: string,
    orderIndex: number,
    ownerRoleId: number,
    isMedicalReview: number,
    isLegalReview: number,
    isRegulatoryReview: number,
    issuesApprovalCode: number,
    requiresEsignature: number,
    esignMeaningRequired: number,
    triggersReReview: number,
    reReviewMonths: number,
  ) =>
    Number((await tdb.run(
      `INSERT INTO stages
         (lifecycle_id, name, slug, order_index, owner_role_id,
          is_medical_review, is_legal_review, is_regulatory_review,
          issues_approval_code, requires_esignature, esign_meaning_required,
          triggers_re_review, re_review_months)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        lifecycleId,
        name,
        slug,
        orderIndex,
        ownerRoleId,
        isMedicalReview,
        isLegalReview,
        isRegulatoryReview,
        issuesApprovalCode,
        requiresEsignature,
        esignMeaningRequired,
        triggersReReview,
        reReviewMonths,
      ],
    )).lastInsertRowid);

  const stageIntake = await insertStage("Job Intake", "job-intake", 0, roleSpoc, 0, 0, 0, 0, 0, 0, 0, 0);
  const stageBriefing = await insertStage("Therapy Lead Briefing", "briefing", 1, roleTherapy, 0, 0, 0, 0, 0, 0, 0, 0);
  const stageMedical = await insertStage("Medical Content Approval", "medical", 2, roleMedical, 1, 1, 1, 0, 0, 0, 0, 0);
  const stageFinal = await insertStage("Final Approval", "final", 3, roleMedical, 1, 1, 1, 1, 1, 1, 1, 24);

  const insertTransition = async (
    fromStageId: number,
    toStageId: number,
    actionLabel: string,
    actionType: string,
    requiredRoleId: number | null,
    requireComment: number,
    requireEsignature: number,
  ) =>
    Number((await tdb.run(
      `INSERT INTO transitions
         (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        lifecycleId,
        fromStageId,
        toStageId,
        actionLabel,
        actionType,
        requiredRoleId,
        requireComment,
        requireEsignature,
      ],
    )).lastInsertRowid);

  const txSubmit = await insertTransition(stageIntake, stageBriefing, "Submit", "forward", null, 0, 0);
  const txSendForMed = await insertTransition(stageBriefing, stageMedical, "Send for Med", "forward", null, 1, 0);
  const txSendBack = await insertTransition(stageMedical, stageBriefing, "Send Back", "send_back", null, 1, 0);
  const txApprove = await insertTransition(stageMedical, stageFinal, "Approve", "forward", null, 0, 1);
  const txReject = await insertTransition(stageFinal, stageBriefing, "Reject", "send_back", null, 1, 1);

  await tdb.run(
    "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'view', 1)",
    [stageMedical, roleCompliance],
  );

  await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'def', '{TENANT_PREFIX}-{BRAND:3}-{SEQ:4}', 1, 0)",
    [objectTypeId],
  );

  return {
    objectTypeId,
    lifecycleId,
    stageIntake,
    stageBriefing,
    stageMedical,
    stageFinal,
    roleAdmin,
    roleSpoc,
    roleTherapy,
    roleMedical,
    roleCompliance,
    userAdmin,
    userSpoc,
    userTherapy,
    userMedical,
    userCompliance,
    userOutsider,
    txSubmit,
    txSendForMed,
    txSendBack,
    txApprove,
    txReject,
  };
}

async function withRolledBackFixture<T>(fn: (ctx: FixtureContext) => Promise<T>): Promise<T> {
  return withRollback(pool, async (_client, db) => {
    const fixture = await seedFixture(db);
    return fn({ ...fixture, db, tdb: getTenantDb(db, TENANT_ID) });
  });
}

async function withCommittedFixture<T>(fn: (ctx: FixtureContext) => Promise<T>): Promise<T> {
  await resetDb();
  const db = makeDb(pool);
  const fixture = await seedFixture(db);
  try {
    return await fn({ ...fixture, db, tdb: getTenantDb(db, TENANT_ID) });
  } finally {
    await resetDb();
  }
}

async function createSeededDocument(
  ctx: FixtureContext,
  title: string,
  userId = ctx.userSpoc,
  data: Record<string, unknown> = { brand: 1, molecule: 1, "target-country": "IN", "asset-type": "VA" },
) {
  return createDocument(appDb, TENANT_ID, userId, {
    objectTypeId: ctx.objectTypeId,
    title,
    data,
  });
}

// CMS-79: leaving the initial (Intake, order_index=0) stage now requires
// exactly one asset and at least one claim on the document. Every fixture
// path advances through moveToBriefing, so seeding both once here keeps every
// existing test's assertions about idempotency/eSignature/versioning etc.
// focused on what they actually test, instead of each needing its own setup.
async function seedContentGateRequirements(documentId: number, userId: number): Promise<void> {
  await appDb.run(
    `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, storage_provider)
     VALUES (?, ?, 'fixture.pdf', 'application/pdf', 'fixture/path.pdf', 1, 1, 0, 'local')`,
    [TENANT_ID, documentId],
  );
  const claim = await appDb.run(
    `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, version, created_by)
     VALUES (?, 'Fixture claim text for CMS-79 gate.', 'efficacy', 'approved', 1, ?)`,
    [TENANT_ID, userId],
  );
  await appDb.run(
    "INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES (?, ?, ?, ?)",
    [TENANT_ID, documentId, Number(claim.lastInsertRowid), userId],
  );
}

async function moveToBriefing(ctx: FixtureContext, documentId: number): Promise<void> {
  await seedContentGateRequirements(documentId, ctx.userSpoc);
  await performTransition(appDb, TENANT_ID, ctx.userSpoc, {
    documentId,
    transitionId: ctx.txSubmit,
    assignedUserId: ctx.userTherapy,
  });
}

async function moveToMedical(ctx: FixtureContext, documentId: number): Promise<void> {
  await moveToBriefing(ctx, documentId);
  await performTransition(appDb, TENANT_ID, ctx.userTherapy, {
    documentId,
    transitionId: ctx.txSendForMed,
    comment: "ok",
    assignedUserId: ctx.userMedical,
  });
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
});

after(async () => {
  await resetDb().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("formatDocumentNumber", () => {
  it("zero-pads to 4 digits", () => {
    assert.equal(formatDocumentNumber("HET", 2026, 1), "HET-2026-0001");
    assert.equal(formatDocumentNumber("HET", 2026, 42), "HET-2026-0042");
    assert.equal(formatDocumentNumber("HET", 2026, 9999), "HET-2026-9999");
  });
});

describe("bindingHash", () => {
  it("is stable and changes when content changes", () => {
    const a = bindingHash(JSON.stringify({ brand: 1 }));
    const b = bindingHash(JSON.stringify({ brand: 1 }));
    const c = bindingHash(JSON.stringify({ brand: 2 }));
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(a.length, 64);
  });
});

describe("canTransition", () => {
  const fakeT = (req: number | null): TransitionRow => ({
    id: 999,
    lifecycle_id: 1,
    from_stage_id: 0,
    to_stage_id: 0,
    action_label: "x",
    action_type: "forward",
    required_role_id: req,
    require_comment: 0,
    require_esignature: 0,
  });

  it("rule A: required_role_id match grants", async () => {
    await withRolledBackFixture(async ({ tdb, stageBriefing, roleSpoc, roleMedical }) => {
      const fromStage: StageRow = { id: stageBriefing, owner_role_id: null } as StageRow;
      assert.equal(await canTransition({ tdb, userRoleIds: [roleSpoc], fromStage, transition: fakeT(roleSpoc) }), true);
      assert.equal(await canTransition({ tdb, userRoleIds: [roleSpoc], fromStage, transition: fakeT(roleMedical) }), false);
    });
  });

  it("rule B: fromStage.owner_role_id (implicit owner) grants", async () => {
    await withRolledBackFixture(async ({ tdb, stageIntake, roleSpoc, roleTherapy }) => {
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageIntake]);
      assert.ok(stage);
      assert.equal(stage.owner_role_id, roleSpoc);
      assert.equal(await canTransition({ tdb, userRoleIds: [roleSpoc], fromStage: stage, transition: fakeT(null) }), true);
      assert.equal(await canTransition({ tdb, userRoleIds: [roleTherapy], fromStage: stage, transition: fakeT(null) }), false);
    });
  });

  it("rule C: explicit stage_permissions(action='transition') grants", async () => {
    await withRolledBackFixture(async ({ tdb, stageBriefing, roleCompliance }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'transition', 1)",
        [stageBriefing, roleCompliance],
      );
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageBriefing]);
      assert.ok(stage);
      assert.equal(await canTransition({ tdb, userRoleIds: [roleCompliance], fromStage: stage, transition: fakeT(null) }), true);
    });
  });

  it("denies when none of A/B/C match", async () => {
    await withRolledBackFixture(async ({ tdb, stageBriefing, roleCompliance }) => {
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageBriefing]);
      assert.ok(stage);
      assert.equal(await canTransition({ tdb, userRoleIds: [], fromStage: stage, transition: fakeT(null) }), false);
      assert.equal(await canTransition({ tdb, userRoleIds: [roleCompliance], fromStage: stage, transition: fakeT(null) }), false);
    });
  });
});

describe("canEdit", () => {
  it("returns true iff at least one outgoing transition is authorized", async () => {
    await withRolledBackFixture(async ({ tdb, stageIntake, roleSpoc, roleCompliance }) => {
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageIntake]);
      assert.ok(stage);
      assert.equal(await canEdit(tdb, [roleSpoc], stage), true);
      assert.equal(await canEdit(tdb, [roleCompliance], stage), false);
    });
  });
});

describe("canModifyDocumentClaims / canAnchorClaimsOnDocument", () => {
  it("allows creator and canEdit users to modify claims; denies outsiders", async () => {
    await withRolledBackFixture(async ({
      tdb, stageIntake, userSpoc, userCompliance, userOutsider, roleSpoc,
    }) => {
      const doc = { created_by: userSpoc, current_stage_id: stageIntake };
      assert.equal(await canModifyDocumentClaims(tdb, doc, userSpoc, [roleSpoc]), true);
      assert.equal(await canModifyDocumentClaims(tdb, doc, userCompliance, [roleSpoc]), true);
      assert.equal(await canModifyDocumentClaims(tdb, doc, userOutsider, []), false);
    });
  });

  it("lets only the creator annotate at Draft and lets a user with edit rights anchor claims", async () => {
    await withRolledBackFixture(async ({
      tdb, stageIntake, userSpoc, userCompliance, userOutsider, roleSpoc,
    }) => {
      const doc = { created_by: userSpoc, current_stage_id: stageIntake };
      assert.equal(await canAnnotateDocument(tdb, doc, userSpoc, [roleSpoc]), true);
      assert.equal(await canAnnotateDocument(tdb, doc, userCompliance, [roleSpoc]), false);
      assert.equal(await canAnnotateDocument(tdb, doc, userOutsider, []), false);
      assert.equal(await canAnchorClaimsOnDocument(tdb, doc, userSpoc, [roleSpoc]), true);
      assert.equal(await canAnchorClaimsOnDocument(tdb, doc, userCompliance, [roleSpoc]), true);
      assert.equal(await canAnchorClaimsOnDocument(tdb, doc, userOutsider, []), false);
    });
  });

  it("after Draft follows the annotation collaboration gate", async () => {
    await withRolledBackFixture(async ({
      tdb, stageMedical, userAdmin, userSpoc, roleSpoc,
    }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
        [stageMedical, roleSpoc, "add_comment"],
      );
      const doc = { created_by: userAdmin, current_stage_id: stageMedical };
      assert.equal(await canAnchorClaimsOnDocument(tdb, doc, userSpoc, [roleSpoc]), true);
    });
  });
});

describe("canRead — 4-path spec (A view ∨ B owner ∨ C any grant ∨ D creator)", () => {
  it("A: user with only 'view' grant → canRead=true, canEdit=false, canTransition=false", async () => {
    await withRolledBackFixture(async ({ tdb, roleCompliance, userAdmin, userCompliance, stageMedical, roleMedical }) => {
      const doc = { created_by: userAdmin, current_stage_id: stageMedical };
      assert.equal(await canRead(tdb, [roleCompliance], doc, userCompliance), true);
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageMedical]);
      assert.ok(stage);
      assert.equal(await canEdit(tdb, [roleCompliance], stage), false);
      assert.equal(
        await canTransition({ tdb, userRoleIds: [roleCompliance], fromStage: stage, transition: { required_role_id: roleMedical } as TransitionRow }),
        false,
      );
    });
  });

  it("B: user holds owner_role_id → canRead=true", async () => {
    await withRolledBackFixture(async ({ tdb, roleMedical, userAdmin, userMedical, stageMedical }) => {
      assert.equal(await canRead(tdb, [roleMedical], { created_by: userAdmin, current_stage_id: stageMedical }, userMedical), true);
    });
  });

  it("C (transition): user with only 'transition' grant → canRead=true", async () => {
    await withRolledBackFixture(async ({ tdb, roleSpoc, userAdmin, userSpoc, stageMedical }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
        [stageMedical, roleSpoc, "transition"],
      );
      assert.equal(await canRead(tdb, [roleSpoc], { created_by: userAdmin, current_stage_id: stageMedical }, userSpoc), true);
    });
  });

  it("C (approve): user with only 'approve' grant → canRead=true", async () => {
    await withRolledBackFixture(async ({ tdb, roleSpoc, userAdmin, userSpoc, stageMedical }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
        [stageMedical, roleSpoc, "approve"],
      );
      assert.equal(await canRead(tdb, [roleSpoc], { created_by: userAdmin, current_stage_id: stageMedical }, userSpoc), true);
    });
  });

  it("C (esign): user with only 'esign' grant → canRead=true", async () => {
    await withRolledBackFixture(async ({ tdb, roleSpoc, userAdmin, userSpoc, stageMedical }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
        [stageMedical, roleSpoc, "esign"],
      );
      assert.equal(await canRead(tdb, [roleSpoc], { created_by: userAdmin, current_stage_id: stageMedical }, userSpoc), true);
    });
  });

  it("C (add_comment): user with only 'add_comment' grant → canRead=true", async () => {
    await withRolledBackFixture(async ({ tdb, roleSpoc, userAdmin, userSpoc, stageMedical }) => {
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
        [stageMedical, roleSpoc, "add_comment"],
      );
      assert.equal(await canRead(tdb, [roleSpoc], { created_by: userAdmin, current_stage_id: stageMedical }, userSpoc), true);
    });
  });

  it("D: creator only → canRead=true; canEdit=false, canTransition=false", async () => {
    await withRolledBackFixture(async ({ tdb, userOutsider, stageMedical, roleMedical }) => {
      const doc = { created_by: userOutsider, current_stage_id: stageMedical };
      assert.equal(await canRead(tdb, [], doc, userOutsider), true);
      const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [stageMedical]);
      assert.ok(stage);
      assert.equal(await canEdit(tdb, [], stage), false);
      assert.equal(
        await canTransition({ tdb, userRoleIds: [], fromStage: stage, transition: { required_role_id: roleMedical } as TransitionRow }),
        false,
      );
    });
  });

  it("negative: no grants, not owner, not creator → canRead=false", async () => {
    await withRolledBackFixture(async ({ tdb, userAdmin, userOutsider, stageMedical }) => {
      assert.equal(await canRead(tdb, [], { created_by: userAdmin, current_stage_id: stageMedical }, userOutsider), false);
    });
  });

  it("negative: holds required_role_id of an outgoing transition but no stage_permission, not owner, not creator → canRead=false (confirms transition-derived branch removed)", async () => {
    await withRolledBackFixture(async ({ tdb, roleSpoc, userAdmin, userSpoc, stageMedical, stageBriefing, lifecycleId }) => {
      await tdb.run(
        `INSERT INTO transitions
           (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
        [lifecycleId, stageMedical, stageBriefing, "Transient", "send_back", roleSpoc],
      );
      assert.equal(await canRead(tdb, [roleSpoc], { created_by: userAdmin, current_stage_id: stageMedical }, userSpoc), false);
    });
  });
});

describe("performTransition — full lifecycle walk", () => {
  it("create document — enters first stage immediately, number is HET-YYYY-0001", async () => {
    await withCommittedFixture(async (ctx) => {
      const result = await createSeededDocument(ctx, "Glycomet VA");
      assert.match(result.documentNumber, /^HET-\d{4}-0001$/);

      const doc = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM documents WHERE id = ?", [result.documentId]);
      assert.ok(doc);
      assert.equal(doc.current_stage_id, ctx.stageIntake);
      assert.equal(doc.brand_id, 1);
      assert.equal(doc.molecule_id, 1);
      assert.equal(doc.target_country, "IND"); // M13 — stored canonical
    });
  });

  it("Intake → Briefing as SPOC (rule B: owner of stageIntake)", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Glycomet VA");
      await seedContentGateRequirements(created.documentId, ctx.userSpoc);
      const out = await performTransition(appDb, TENANT_ID, ctx.userSpoc, {
        documentId: created.documentId,
        transitionId: ctx.txSubmit,
        assignedUserId: ctx.userTherapy,
      });
      assert.equal(out.toStageId, ctx.stageBriefing);
      assert.equal(out.esignatureId, null);
      assert.equal(out.approvalCodeId, null);
    });
  });

  it("Briefing → Medical as Therapy (rule B), comment required", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Glycomet VA");
      await moveToBriefing(ctx, created.documentId);

      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userTherapy, {
          documentId: created.documentId,
          transitionId: ctx.txSendForMed,
        }),
        (e: Error) => e instanceof TransitionValidationError && /comment required/.test(e.message),
      );

      const out = await performTransition(appDb, TENANT_ID, ctx.userTherapy, {
        documentId: created.documentId,
        transitionId: ctx.txSendForMed,
        comment: "ready for med review",
        assignedUserId: ctx.userMedical,
      });
      assert.equal(out.toStageId, ctx.stageMedical);
    });
  });

  it("Medical → Final as Medical (rule B), eSignature required, binding hash recorded", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Glycomet VA");
      await moveToMedical(ctx, created.documentId);

      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
        }),
        (e: Error) => e instanceof TransitionValidationError && /esignature required/.test(e.message),
      );

      const out = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: created.documentId,
        transitionId: ctx.txApprove,
        assignedUserId: ctx.userMedical,
        signing: {
          meaning: "medical_approval",
          statementText: "I have reviewed and approve this content for medical accuracy",
          intent: "approve",
        },
      });
      assert.equal(out.toStageId, ctx.stageFinal);

      assert.notEqual(out.esignatureId, null);
      const esig = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM esignatures WHERE id = ?", [out.esignatureId]);
      assert.ok(esig);
      assert.equal(esig.signer_user_id, ctx.userMedical);
      assert.equal(esig.signer_name_snapshot, "Medical");
      assert.equal(esig.signer_email_snapshot, "medical@h.com");
      assert.equal(esig.meaning, "medical_approval");
      assert.equal(esig.intent, "approve");
      assert.equal(String(esig.binding_hash).length, 64);

      assert.notEqual(out.approvalCodeId, null);
      assert.match(out.approvalCode!, /^HET-GLY-0001$/);
      const ac = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM approval_codes WHERE id = ?", [out.approvalCodeId]);
      assert.ok(ac);
      assert.equal(ac.document_id, created.documentId);

      const rr = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM re_review_schedule WHERE document_id = ?", [created.documentId]);
      assert.ok(rr, "re_review_schedule row should exist");
      assert.equal(rr.status, "pending");

      const dt = await ctx.tdb.get<Record<string, unknown>>(
        "SELECT * FROM document_transitions WHERE document_id = ? AND to_stage_id = ?",
        [created.documentId, ctx.stageFinal],
      );
      assert.ok(dt);
      assert.equal(dt.esignature_id, out.esignatureId);
      assert.equal(dt.approval_code_id, out.approvalCodeId);
    });
  });
});

describe("performTransition — idempotency", () => {
  it("second call from same starting stage throws TransitionConflictError", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Idem test");
      await seedContentGateRequirements(created.documentId, ctx.userSpoc);
      await performTransition(appDb, TENANT_ID, ctx.userSpoc, {
        documentId: created.documentId,
        transitionId: ctx.txSubmit,
        assignedUserId: ctx.userTherapy,
      });
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userSpoc, {
          documentId: created.documentId,
          transitionId: ctx.txSubmit,
          assignedUserId: ctx.userTherapy,
        }),
        (e: Error) => e instanceof TransitionConflictError,
      );
    });
  });
});

describe("performTransition — forbidden", () => {
  it("user without A/B/C raises TransitionForbiddenError", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Forbid test");
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userOutsider, {
          documentId: created.documentId,
          transitionId: ctx.txSubmit,
        }),
        (e: Error) => e instanceof TransitionForbiddenError,
      );
    });
  });
});

describe("listAvailableTransitions sync with canTransition", () => {
  it("returned list is exactly transitions for which canTransition would return true", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createDocument(appDb, TENANT_ID, ctx.userSpoc, {
        objectTypeId: ctx.objectTypeId,
        title: "Sync test",
        data: { brand: 1, "target-country": "IN" },
      });

      const allOutgoing = await ctx.tdb.all<TransitionRow>(
        "SELECT * FROM transitions WHERE from_stage_id = ?",
        [ctx.stageIntake],
      );
      const fromStage = await ctx.tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [ctx.stageIntake]);
      assert.ok(fromStage);

      for (const user of [ctx.userSpoc, ctx.userTherapy, ctx.userMedical, ctx.userCompliance, ctx.userOutsider]) {
        const userRoleIds = await getUserRoleIds(ctx.tdb, user);
        const available = await listAvailableTransitions(ctx.tdb, user, created.documentId);
        const expected: TransitionRow[] = [];
        for (const transition of allOutgoing) {
          if (await canTransition({ tdb: ctx.tdb, userRoleIds, fromStage, transition })) {
            expected.push(transition);
          }
        }
        assert.equal(available.length, expected.length, `mismatch for userId=${user}`);
        const availIds = new Set(available.map((a) => a.transition.id));
        const expIds = new Set(expected.map((t) => t.id));
        for (const id of expIds) {
          assert.ok(availIds.has(id), `txId ${id} missing for user ${user}`);
        }
      }
    });
  });
});

describe("performTransition — eSignature strict payload validation", () => {
  it("rejects empty signing.meaning", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-validation");
      await moveToMedical(ctx, created.documentId);
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
          signing: { meaning: "   ", statementText: "x", intent: "approve" },
        }),
        (e: Error) => e instanceof TransitionValidationError && /meaning is required/.test(e.message),
      );
    });
  });

  it("rejects empty signing.statement_text", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-validation");
      await moveToMedical(ctx, created.documentId);
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
          signing: { meaning: "medical_approval", statementText: "", intent: "approve" },
        }),
        (e: Error) => e instanceof TransitionValidationError && /statement_text is required/.test(e.message),
      );
    });
  });

  it("rejects unknown signing.intent", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-validation");
      await moveToMedical(ctx, created.documentId);
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
          signing: { meaning: "medical_approval", statementText: "ok", intent: "yolo" as never },
        }),
        (e: Error) => e instanceof TransitionValidationError && /intent must be one of/.test(e.message),
      );
    });
  });

  it("rejects meaning that is not in the toStage's allowed options", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-validation");
      await moveToMedical(ctx, created.documentId);
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
          signing: { meaning: "general_yolo", statementText: "ok", intent: "approve" },
        }),
        (e: Error) => e instanceof TransitionValidationError && /not valid for stage/.test(e.message),
      );
    });
  });

  // CMS-165: a signed "reject" must correspond to an actual send-back, never
  // a forward/withdraw/re_open/escalate — otherwise the esignature record
  // and the document's real outcome could contradict each other.
  it("rejects intent \"reject\" on a forward transition", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-intent");
      await moveToMedical(ctx, created.documentId);
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txApprove,
          assignedUserId: ctx.userMedical,
          signing: { meaning: "medical_approval", statementText: "ok", intent: "reject" },
        }),
        (e: Error) =>
          e instanceof TransitionValidationError &&
          /is not valid for a "forward" transition \(allowed: approve, acknowledge\)/.test(e.message),
      );
    });
  });

  it("rejects intent \"approve\" on a send-back transition", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-intent");
      await moveToMedical(ctx, created.documentId);
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: created.documentId,
        transitionId: ctx.txApprove,
        assignedUserId: ctx.userMedical,
        signing: { meaning: "medical_approval", statementText: "ok", intent: "approve" },
      });
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userMedical, {
          documentId: created.documentId,
          transitionId: ctx.txReject,
          comment: "sending back",
          signing: { meaning: "general", statementText: "ok", intent: "approve" },
        }),
        (e: Error) =>
          e instanceof TransitionValidationError &&
          /is not valid for a "send_back" transition \(allowed: reject\)/.test(e.message),
      );
    });
  });

  it("accepts intent \"reject\" on a send-back transition", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "esig-intent");
      await moveToMedical(ctx, created.documentId);
      await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: created.documentId,
        transitionId: ctx.txApprove,
        assignedUserId: ctx.userMedical,
        signing: { meaning: "medical_approval", statementText: "ok", intent: "approve" },
      });
      const out = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: created.documentId,
        transitionId: ctx.txReject,
        comment: "sending back",
        signing: { meaning: "general", statementText: "ok", intent: "reject" },
      });
      assert.equal(out.toStageId, ctx.stageBriefing);
      const esig = await ctx.tdb.get<Record<string, unknown>>(
        "SELECT * FROM esignatures WHERE id = ?", [out.esignatureId],
      );
      assert.equal(esig?.intent, "reject");
    });
  });
});

describe("performTransition — race-conflict detection via UPDATE.changes", () => {
  it("two callers from same fromStage: first wins, second gets 409 even when targeting the same to_stage", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "race");
      await seedContentGateRequirements(created.documentId, ctx.userSpoc);
      await performTransition(appDb, TENANT_ID, ctx.userSpoc, {
        documentId: created.documentId,
        transitionId: ctx.txSubmit,
        assignedUserId: ctx.userTherapy,
      });
      await assert.rejects(
        performTransition(appDb, TENANT_ID, ctx.userSpoc, {
          documentId: created.documentId,
          transitionId: ctx.txSubmit,
          assignedUserId: ctx.userTherapy,
        }),
        (e: Error) => e instanceof TransitionConflictError,
      );
    });
  });
});

describe("nextDocumentNumber — atomic SQL increment", () => {
  it("100 sequential createDocument calls produce a contiguous sequence with no gaps or duplicates", async () => {
    await withCommittedFixture(async (ctx) => {
      const beforeRow = await ctx.tdb.get<{ sequence_counter: number }>(
        "SELECT sequence_counter FROM object_types WHERE id = ?",
        [ctx.objectTypeId],
      );
      assert.ok(beforeRow);

      const numbers: string[] = [];
      const N = 100;
      for (let i = 0; i < N; i++) {
        const result = await createDocument(appDb, TENANT_ID, ctx.userAdmin, {
          objectTypeId: ctx.objectTypeId,
          title: `seq-${i}`,
          data: {},
        });
        numbers.push(result.documentNumber);
      }

      const expected = Array.from({ length: N }, (_, i) =>
        formatDocumentNumber("HET", new Date().getFullYear(), beforeRow.sequence_counter + 1 + i),
      );
      assert.deepEqual(numbers, expected);
      assert.equal(new Set(numbers).size, N, "all document numbers must be unique");
    });
  });
});

describe("empty pickers — null reference data still works", () => {
  it("createDocument with NO data succeeds and denorm columns are all null", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createDocument(appDb, TENANT_ID, ctx.userAdmin, {
        objectTypeId: ctx.objectTypeId,
        title: "Empty fields",
        data: {},
      });
      const doc = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM documents WHERE id = ?", [created.documentId]);
      assert.ok(doc);
      assert.equal(doc.brand_id, null);
      assert.equal(doc.molecule_id, null);
      assert.equal(doc.therapy_area_id, null);
      assert.equal(doc.target_country, null);
    });
  });
});

describe("relational reference data validation", () => {
  async function seedRelations(ctx: FixtureContext) {
    await ctx.db.run("INSERT INTO therapy_areas (id, tenant_id, name) OVERRIDING SYSTEM VALUE VALUES (10, ?, 'Diabetes')", [TENANT_ID]);
    await ctx.db.run("INSERT INTO therapy_areas (id, tenant_id, name) OVERRIDING SYSTEM VALUE VALUES (11, ?, 'Oncology')", [TENANT_ID]);
    await ctx.tdb.run("UPDATE molecules SET therapy_area_id = ? WHERE id = ?", [10, 1]);
    await ctx.db.run(
      "INSERT INTO molecules (id, tenant_id, inn_name, therapy_area_id, strengths, is_combination, parent_molecule_ids) OVERRIDING SYSTEM VALUE VALUES (2, ?, 'Oncomab', 11, '[]', 0, '[]')",
      [TENANT_ID],
    );
    await ctx.db.run(
      "INSERT INTO brands (id, tenant_id, name, molecule_id, status, registered_countries) OVERRIDING SYSTEM VALUE VALUES (2, ?, 'Onco Brand', 2, 'active', '[]')",
      [TENANT_ID],
    );
    await ctx.tdb.run(
      "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 'Therapy Area', 'therapy-area', 'therapy_area_picker', 1, 0, '{}')",
      [ctx.objectTypeId],
    );
  }

  it("accepts a valid Therapy Area -> Molecule -> Brand chain", async () => {
    await withCommittedFixture(async (ctx) => {
      await seedRelations(ctx);
      const created = await createDocument(appDb, TENANT_ID, ctx.userAdmin, {
        objectTypeId: ctx.objectTypeId,
        title: "Valid relational chain",
        data: { "therapy-area": 10, molecule: 1, brand: 1 },
      });
      const doc = await ctx.tdb.get<{ therapy_area_id: number; molecule_id: number; brand_id: number }>(
        "SELECT therapy_area_id, molecule_id, brand_id FROM documents WHERE id = ?",
        [created.documentId],
      );
      assert.deepEqual(doc, { therapy_area_id: 10, molecule_id: 1, brand_id: 1 });
    });
  });

  it("returns only parent-linked options and excludes inactive Brands", async () => {
    await withCommittedFixture(async (ctx) => {
      await seedRelations(ctx);
      const therapyAreas = await listTherapyAreas(ctx.tdb);
      assert.deepEqual(therapyAreas.map((row) => row.id), [10, 11]);
      assert.deepEqual((await listMoleculesForTherapyArea(ctx.tdb, 10)).map((row) => row.id), [1]);
      assert.deepEqual((await listMoleculesForTherapyArea(ctx.tdb, 11)).map((row) => row.id), [2]);
      assert.deepEqual((await listBrandsForMolecule(ctx.tdb, 1)).map((row) => row.id), [1]);
      await ctx.tdb.run("UPDATE molecules SET status = 'inactive' WHERE id = ?", [1]);
      assert.deepEqual(await listMoleculesForTherapyArea(ctx.tdb, 10), []);
      await ctx.tdb.run("UPDATE therapy_areas SET status = 'inactive' WHERE id = ?", [11]);
      assert.deepEqual((await listTherapyAreas(ctx.tdb)).map((row) => row.id), [10]);
      await ctx.tdb.run("UPDATE brands SET status = 'inactive' WHERE id = ?", [1]);
      assert.deepEqual(await listBrandsForMolecule(ctx.tdb, 1), []);
    });
  });

  it("rejects a Molecule from another Therapy Area", async () => {
    await withCommittedFixture(async (ctx) => {
      await seedRelations(ctx);
      await assert.rejects(
        createDocument(appDb, TENANT_ID, ctx.userAdmin, {
          objectTypeId: ctx.objectTypeId,
          title: "Invalid molecule relation",
          data: { "therapy-area": 10, molecule: 2, brand: 2 },
        }),
        /The selected Molecule does not belong to the selected Therapy Area\./,
      );
    });
  });

  it("rejects a Brand from another Molecule and inactive Brands", async () => {
    await withCommittedFixture(async (ctx) => {
      await seedRelations(ctx);
      await assert.rejects(
        createDocument(appDb, TENANT_ID, ctx.userAdmin, {
          objectTypeId: ctx.objectTypeId,
          title: "Invalid brand relation",
          data: { "therapy-area": 10, molecule: 1, brand: 2 },
        }),
        /The selected Brand does not belong to the selected Molecule\./,
      );
      await ctx.tdb.run("UPDATE brands SET status = 'inactive' WHERE id = ?", [1]);
      await assert.rejects(
        createDocument(appDb, TENANT_ID, ctx.userAdmin, {
          objectTypeId: ctx.objectTypeId,
          title: "Inactive brand",
          data: { "therapy-area": 10, molecule: 1, brand: 1 },
        }),
        /Please select an active Brand\./,
      );
    });
  });
});

describe("version management — major.minor + steady-state", () => {
  it("create -> 0.1 draft; edit requires change_reason and bumps minor; approval promotes to next major steady-state", async () => {
    await withCommittedFixture(async (ctx) => {
      const created = await createSeededDocument(ctx, "Versioned Doc");
      const docId = created.documentId;

      const v1 = await ctx.tdb.get<Record<string, unknown>>(
        "SELECT * FROM document_versions WHERE document_id = ? ORDER BY version_number DESC LIMIT 1",
        [docId],
      );
      assert.ok(v1);
      assert.equal(v1.major_version, 0);
      assert.equal(v1.minor_version, 1);
      assert.equal(v1.version_status, "draft");

      assert.throws(
        () => updateDocumentData(appDb, TENANT_ID, ctx.userSpoc, docId, {
          brand: 1,
          molecule: 1,
          "target-country": "IN",
          "asset-type": "VA",
          note: "x",
        }),
        /change_reason is required/,
      );
      const count = await ctx.tdb.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM document_versions WHERE document_id = ?",
        [docId],
      );
      assert.equal(count?.c, 1);

      const upd = await updateDocumentData(
        appDb,
        TENANT_ID,
        ctx.userSpoc,
        docId,
        {
          brand: 1,
          molecule: 1,
          "target-country": "IN",
          "asset-type": "VA",
          note: "edited",
        },
        "Updated note copy",
      );
      const v2 = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM document_versions WHERE id = ?", [upd.versionId]);
      assert.ok(v2);
      assert.equal(v2.major_version, 0);
      assert.equal(v2.minor_version, 2);
      assert.equal(v2.version_status, "draft");
      assert.equal(v2.change_reason, "Updated note copy");
      const docRow = await ctx.tdb.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [docId]);
      assert.equal(docRow?.current_version_id, upd.versionId);

      await seedContentGateRequirements(docId, ctx.userSpoc);
      await performTransition(appDb, TENANT_ID, ctx.userSpoc, {
        documentId: docId,
        transitionId: ctx.txSubmit,
        assignedUserId: ctx.userTherapy,
      });
      await performTransition(appDb, TENANT_ID, ctx.userTherapy, {
        documentId: docId,
        transitionId: ctx.txSendForMed,
        comment: "ok",
        assignedUserId: ctx.userMedical,
      });
      const out = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
        documentId: docId,
        transitionId: ctx.txApprove,
        assignedUserId: ctx.userMedical,
        signing: {
          meaning: "medical_approval",
          statementText: "I have reviewed and approve this content for medical accuracy",
          intent: "approve",
        },
      });
      assert.notEqual(out.approvalCodeId, null);

      const promoted = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM document_versions WHERE id = ?", [upd.versionId]);
      assert.ok(promoted);
      assert.equal(promoted.major_version, 1);
      assert.equal(promoted.minor_version, 0);
      assert.equal(promoted.version_status, "steady_state");
      const ac = await ctx.tdb.get<{ document_version_id: number }>(
        "SELECT document_version_id FROM approval_codes WHERE id = ?",
        [out.approvalCodeId],
      );
      assert.equal(ac?.document_version_id, upd.versionId);

      const upd2 = await updateDocumentData(
        appDb,
        TENANT_ID,
        ctx.userSpoc,
        docId,
        {
          brand: 1,
          molecule: 1,
          "target-country": "IN",
          "asset-type": "VA",
          note: "post-approval tweak",
        },
        "Post-approval tweak",
      );
      const v3 = await ctx.tdb.get<Record<string, unknown>>("SELECT * FROM document_versions WHERE id = ?", [upd2.versionId]);
      assert.ok(v3);
      assert.equal(v3.major_version, 1);
      assert.equal(v3.minor_version, 1);
      assert.equal(v3.version_status, "draft");
    });
  });
});
