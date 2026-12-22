import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import { canTransition, getUserRoleIds } from "../src/services/document.js";
import {
  AGENCY_ROLE_SLUG,
  AgencyError,
  isAgencyUser,
  resolveAgencyContext,
  assertDocumentAssigned,
  createAgency,
  updateAgency,
  listAgencies,
  createAgencyUser,
  listAgencyUsers,
  removeAgencyUser,
  createAssignment,
  updateAssignment,
  listAssignments,
  listMyAssignments,
  getPortalDocument,
  listPortalAnnotations,
  listPortalComments,
  addPortalComment,
  submitAssignment,
  computeAgencyPerformance,
  listAgencyPerformance,
  ensureAgencyRole,
} from "../src/services/agency/agency-service.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

const STRONG_PASSWORD = "correct-horse-battery-staple-1";

interface TwoAgencies {
  agencyA: number;
  agencyB: number;
  userA: number;
  userB: number;
  docA: number;
  docB: number;
}

/**
 * Two agencies, one document assigned to each. The core fixture for every
 * cross-agency leakage assertion below.
 */
async function twoAgencies(
  tdb: TenantDb, fx: InnovationFixture,
): Promise<TwoAgencies> {
  await ensureAgencyRole(appDb);

  const a = await createAgency(tdb, { name: "Agency Alpha", agencyCode: "AGA" });
  const b = await createAgency(tdb, { name: "Agency Beta", agencyCode: "AGB" });

  const userA = await createAgencyUser(appDb, TENANT_ID, a.id, {
    email: "ann@agency-a.example", name: "Ann A", password: STRONG_PASSWORD,
  });
  const userB = await createAgencyUser(appDb, TENANT_ID, b.id, {
    email: "bob@agency-b.example", name: "Bob B", password: STRONG_PASSWORD,
  });

  const docA = await makeDocument(tdb, fx, {
    title: "Agency A deliverable", number: "HET-2026-7001",
    stageId: fx.stages.draft, createdBy: fx.users.author, brandId: fx.brands.alpha,
  });
  const docB = await makeDocument(tdb, fx, {
    title: "Agency B deliverable", number: "HET-2026-7002",
    stageId: fx.stages.draft, createdBy: fx.users.author, brandId: fx.brands.beta,
  });

  await createAssignment(tdb, {
    agencyId: a.id, documentId: docA, assignedBy: fx.users.author,
    briefSummary: "Localise for India", dueDate: "2026-06-30",
  });
  await createAssignment(tdb, {
    agencyId: b.id, documentId: docB, assignedBy: fx.users.author,
    briefSummary: "Social campaign", dueDate: "2026-07-31",
  });

  return {
    agencyA: a.id, agencyB: b.id,
    userA: userA.user_id, userB: userB.user_id,
    docA, docB,
  };
}

// ===========================================================================
// THE SECURITY TESTS. These are the point of this feature.
// ===========================================================================

describe("agency_external can never satisfy an internal authorization check", () => {
  it("holds no stage ownership, no stage_permissions and no required_role on any transition", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureAgencyRole(ctx.db);
      const role = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM roles WHERE slug = ?", [AGENCY_ROLE_SLUG],
      );
      assert.ok(role, "the agency_external role must be seeded for every tenant");

      // canTransition() authorises on exactly three things. The role must
      // appear in none of them — not "is checked against", but ABSENT.
      const ownsStage = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM stages WHERE owner_role_id = ?", [role!.id],
      );
      assert.equal(Number(ownsStage?.n), 0, "agency_external must never own a stage");

      const grants = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM stage_permissions WHERE role_id = ?", [role!.id],
      );
      assert.equal(Number(grants?.n), 0, "agency_external must never hold a stage_permissions grant");

      const required = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM transitions WHERE required_role_id = ?", [role!.id],
      );
      assert.equal(Number(required?.n), 0, "agency_external must never be a transition's required role");
    });
  });

  it("is REJECTED by canTransition on every real stage of the workflow", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const agencyRoleIds = await getUserRoleIds(ctx.tdb, fx.userA);
      assert.equal(agencyRoleIds.length, 1, "an agency user holds exactly one role");

      const stages = await ctx.tdb.all<{ id: number; name: string; owner_role_id: number | null }>(
        "SELECT id, name, owner_role_id FROM stages ORDER BY order_index",
      );
      const transitions = await ctx.tdb.all<{ id: number; from_stage_id: number; required_role_id: number | null }>(
        "SELECT id, from_stage_id, required_role_id FROM transitions",
      );

      for (const stage of stages) {
        // Terminal form: no transition supplies a required role.
        assert.equal(
          await canTransition({
            tdb: ctx.tdb, userRoleIds: agencyRoleIds,
            fromStage: stage, transition: { required_role_id: null },
          }),
          false,
          `agency user must not be able to act at ${stage.name}`,
        );
        // And against every real outgoing transition from that stage.
        for (const t of transitions.filter((x) => x.from_stage_id === stage.id)) {
          assert.equal(
            await canTransition({
              tdb: ctx.tdb, userRoleIds: agencyRoleIds, fromStage: stage, transition: t,
            }),
            false,
            `agency user must not be able to take transition ${t.id} from ${stage.name}`,
          );
        }
      }
    });
  });

  it("stays rejected even when a role with a COLLIDING NAME owns a stage", async () => {
    // The "role-name coincidence" case: an administrator creates their own
    // role that happens to be called "Agency (External)" and gives it stage
    // ownership. The real agency_external role is matched by SLUG and by id,
    // so the impostor must not confer anything on the agency user.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);

      const impostorId = Number((await ctx.tdb.run(
        "INSERT INTO roles (name, slug, description, is_system) VALUES ('Agency (External)', 'agency-external-lookalike', '', 0)",
      )).lastInsertRowid);
      await ctx.tdb.run("UPDATE stages SET owner_role_id = ? WHERE id = ?", [impostorId, ctx.stages.draft]);
      await ctx.tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'transition', 1)",
        [ctx.stages.medicalReview, impostorId],
      );

      const agencyRoleIds = await getUserRoleIds(ctx.tdb, fx.userA);
      const draft = await ctx.tdb.get<{ id: number; owner_role_id: number | null }>(
        "SELECT id, owner_role_id FROM stages WHERE id = ?", [ctx.stages.draft],
      );
      const medical = await ctx.tdb.get<{ id: number; owner_role_id: number | null }>(
        "SELECT id, owner_role_id FROM stages WHERE id = ?", [ctx.stages.medicalReview],
      );

      assert.equal(
        await canTransition({
          tdb: ctx.tdb, userRoleIds: agencyRoleIds,
          fromStage: draft!, transition: { required_role_id: null },
        }),
        false,
        "a same-named role owning a stage must confer nothing on the real agency role",
      );
      assert.equal(
        await canTransition({
          tdb: ctx.tdb, userRoleIds: agencyRoleIds,
          fromStage: medical!, transition: { required_role_id: null },
        }),
        false,
        "a same-named role holding a stage_permissions grant must confer nothing either",
      );
    });
  });
});

describe("CROSS-AGENCY LEAKAGE", () => {
  it("refuses Agency A's user access to Agency B's assigned document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const ctxB = await resolveAgencyContext(ctx.tdb, fx.userB);

      // Own document: fine.
      const mine = await getPortalDocument(ctx.tdb, ctxA, fx.docA);
      assert.equal(mine.document_number, "HET-2026-7001");

      // The other agency's document, by guessed id: not found.
      await assert.rejects(
        () => getPortalDocument(ctx.tdb, ctxA, fx.docB),
        (e: unknown) => e instanceof AgencyError && e.code === "not_found",
        "Agency A must not be able to read Agency B's document",
      );
      await assert.rejects(
        () => getPortalDocument(ctx.tdb, ctxB, fx.docA),
        (e: unknown) => e instanceof AgencyError && e.code === "not_found",
        "and the reverse must hold too",
      );
    });
  });

  it("refuses commenting on, annotating on, and submitting another agency's document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);

      const notFound = (e: unknown) => e instanceof AgencyError && e.code === "not_found";
      await assert.rejects(() => addPortalComment(ctx.tdb, ctxA, fx.docB, "hello"), notFound);
      await assert.rejects(() => listPortalComments(ctx.tdb, ctxA, fx.docB), notFound);
      await assert.rejects(() => listPortalAnnotations(ctx.tdb, ctxA, fx.docB), notFound);
      await assert.rejects(() => submitAssignment(ctx.tdb, ctxA, fx.docB), notFound);
      await assert.rejects(() => assertDocumentAssigned(ctx.tdb, ctxA, fx.docB), notFound);

      // And nothing was written as a side effect of the rejected comment.
      const comments = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM document_comments WHERE document_id = ?", [fx.docB],
      );
      assert.equal(Number(comments?.n), 0);
    });
  });

  it("never LISTS another agency's document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const ctxB = await resolveAgencyContext(ctx.tdb, fx.userB);

      const listA = await listMyAssignments(ctx.tdb, ctxA);
      assert.equal(listA.length, 1);
      assert.equal(listA[0]!.document_id, fx.docA);
      assert.ok(!listA.some((a) => a.document_id === fx.docB));

      const listB = await listMyAssignments(ctx.tdb, ctxB);
      assert.equal(listB.length, 1);
      assert.equal(listB[0]!.document_id, fx.docB);
    });
  });

  it("never shows another agency's performance numbers", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      await computeAgencyPerformance(appDb, TENANT_ID, fx.agencyA, "2026-01-01", "2026-12-31");
      await computeAgencyPerformance(appDb, TENANT_ID, fx.agencyB, "2026-01-01", "2026-12-31");

      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const mine = await listAgencyPerformance(ctx.tdb, ctxA.agencyId);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.agency_id, fx.agencyA);

      // The unfiltered admin view does see both — that is the internal surface,
      // which agency users cannot reach (see the default-deny tests below).
      const all = await listAgencyPerformance(ctx.tdb);
      assert.equal(all.length, 2);
    });
  });

  it("does not resurrect access when the assignment is cancelled", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const assignment = (await listAssignments(ctx.tdb, { agencyId: fx.agencyA }))[0]!;

      await updateAssignment(ctx.tdb, assignment.id, { status: "cancelled" });
      await assert.rejects(
        () => getPortalDocument(ctx.tdb, ctxA, fx.docA),
        (e: unknown) => e instanceof AgencyError && e.code === "not_found",
        "a cancelled assignment must revoke access immediately",
      );
      assert.equal((await listMyAssignments(ctx.tdb, ctxA)).length, 0);
    });
  });

  it("revokes everything when the agency is deactivated", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      await updateAgency(ctx.tdb, fx.agencyA, { isActive: false });
      await assert.rejects(
        () => resolveAgencyContext(ctx.tdb, fx.userA),
        (e: unknown) => e instanceof AgencyError && e.code === "agency_inactive",
      );
    });
  });
});

describe("default-deny on the internal API", () => {
  it("identifies agency users, and only agency users", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      assert.equal(await isAgencyUser(appDb, TENANT_ID, fx.userA), true);
      assert.equal(await isAgencyUser(appDb, TENANT_ID, fx.userB), true);
      // Internal staff are not agency users and must not be blocked.
      assert.equal(await isAgencyUser(appDb, TENANT_ID, ctx.users.author), false);
      assert.equal(await isAgencyUser(appDb, TENANT_ID, ctx.users.admin), false);
      assert.equal(await isAgencyUser(appDb, TENANT_ID, ctx.users.medical), false);
    });
  });

  it("requires BOTH the role and the link row — neither alone is enough", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);

      // Strip the role but keep the link: no longer a valid agency identity.
      const role = await ctx.tdb.get<{ id: number }>(
        "SELECT id FROM roles WHERE slug = ?", [AGENCY_ROLE_SLUG],
      );
      await ctx.tdb.run("DELETE FROM user_roles WHERE user_id = ? AND role_id = ?", [fx.userA, role!.id]);
      await assert.rejects(
        () => resolveAgencyContext(ctx.tdb, fx.userA),
        (e: unknown) => e instanceof AgencyError && e.code === "not_an_agency_user",
      );

      // Keep the role but strip the link: also not valid.
      await ctx.tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [fx.userA, role!.id]);
      await ctx.tdb.run("DELETE FROM agency_users WHERE user_id = ?", [fx.userA]);
      await assert.rejects(
        () => resolveAgencyContext(ctx.tdb, fx.userA),
        (e: unknown) => e instanceof AgencyError && e.code === "not_an_agency_user",
      );
    });
  });

  it("the allowlist blocks the internal API and permits only the agency portal", async () => {
    // The route-level behaviour (403 vs pass-through) is exercised through the
    // same matcher the middleware uses. Every internal path an agency user
    // might try must be refused; only the portal subtree may pass.
    const { blockAgencyUsers } = await import("../src/middleware/blockAgencyUsers.js");

    const tryPath = async (path: string, agency: boolean): Promise<number | "next"> => {
      let status: number | "next" = "next";
      const req = {
        path,
        session: { userType: "user", userId: agency ? 1 : 2, tenantId: TENANT_ID },
      } as never;
      const res = {
        status(code: number) { status = code; return this; },
        json() { return this; },
      } as never;
      await blockAgencyUsers(req, res, () => { status = "next"; });
      return status;
    };

    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);

      const asAgency = async (path: string) => {
        let status: number | "next" = "next";
        const req = {
          path,
          session: { userType: "user", userId: fx.userA, tenantId: TENANT_ID },
        } as never;
        const res = {
          status(code: number) { status = code; return this; },
          json() { return this; },
        } as never;
        await blockAgencyUsers(req, res, () => { status = "next"; });
        return status;
      };

      // Internal surfaces — every one must be refused with 403.
      for (const path of [
        "/documents",
        "/documents/1",
        "/documents/1/claims",
        "/admin/claims",
        "/admin/agencies",
        "/admin/users",
        "/insights/summary",
        "/analytics/mission-control",
        "/analytics/velocity",
        "/agency/assignments",
        "/dam/assets",
        "/portal",            // the DAM BRAND portal is internal — not allowed
        "/portal/assets",
        "/search",
        "/my-tasks",
        "/team-tasks",
      ]) {
        assert.equal(await asAgency(path), 403, `agency user must be refused ${path}`);
      }

      // The agency portal and the small allowlist must pass through.
      for (const path of [
        "/portal/agency/me",
        "/portal/agency/my-assignments",
        "/portal/agency/documents/1",
        "/auth/login",
        "/me",
        "/notifications",
        "/health",
      ]) {
        assert.equal(await asAgency(path), "next", `agency user must be allowed ${path}`);
      }

      // An INTERNAL user is unaffected by the gate everywhere.
      assert.equal(await tryPath("/documents", false), "next");
      assert.equal(await tryPath("/admin/claims", false), "next");
    });
  });

  it("is refused even by a rejected list rather than an empty one", async () => {
    // A leak by omission (returning [] instead of 403) hides the boundary and
    // makes the failure silent. The gate must produce an explicit refusal.
    const { blockAgencyUsers } = await import("../src/middleware/blockAgencyUsers.js");
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      let body: unknown = null;
      let status = 0;
      const req = {
        path: "/documents",
        session: { userType: "user", userId: fx.userA, tenantId: TENANT_ID },
      } as never;
      const res = {
        status(code: number) { status = code; return this; },
        json(payload: unknown) { body = payload; return this; },
      } as never;
      await blockAgencyUsers(req, res, () => { status = -1; });
      assert.equal(status, 403);
      assert.deepEqual(
        (body as { error: string }).error,
        "agency_user_forbidden",
      );
    });
  });
});

// ===========================================================================
// Functional behaviour
// ===========================================================================

describe("agency administration", () => {
  it("creates an agency and rejects a duplicate or malformed code", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const a = await createAgency(ctx.tdb, {
        name: "Wunderbar Health", agencyCode: "wbh",
        primaryContactEmail: "hello@wbh.example",
      });
      assert.equal(a.agency_code, "WBH", "codes are normalised to upper case");
      assert.equal(a.is_active, true);

      await assert.rejects(
        () => createAgency(ctx.tdb, { name: "Other", agencyCode: "WBH" }),
        (e: unknown) => e instanceof AgencyError && e.code === "agency_code_exists",
      );
      await assert.rejects(
        () => createAgency(ctx.tdb, { name: "Bad", agencyCode: "has spaces!" }),
        (e: unknown) => e instanceof AgencyError && e.code === "invalid_agency_code",
      );
      assert.equal((await listAgencies(ctx.tdb)).length, 1);
    });
  });

  it("creates an agency user holding ONLY the agency_external role", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureAgencyRole(ctx.db);
      const agency = await createAgency(ctx.tdb, { name: "Solo", agencyCode: "SOLO" });
      const user = await createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "SoLo@Example.com", name: "Solo User", password: STRONG_PASSWORD,
      });
      assert.equal(user.email, "solo@example.com", "email is normalised");

      const roles = await ctx.tdb.all<{ slug: string }>(
        "SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?",
        [user.user_id],
      );
      assert.deepEqual(roles.map((r) => r.slug), [AGENCY_ROLE_SLUG],
        "an agency user must hold exactly one role and no internal one");

      // The password must be hashed, never stored as given.
      const stored = await ctx.tdb.get<{ password_hash: string }>(
        "SELECT password_hash FROM users WHERE id = ?", [user.user_id],
      );
      assert.notEqual(stored?.password_hash, STRONG_PASSWORD);
      assert.match(stored!.password_hash, /^\$2[aby]\$/, "bcrypt hash");
    });
  });

  it("rejects a weak password, a bad email and a duplicate email", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureAgencyRole(ctx.db);
      const agency = await createAgency(ctx.tdb, { name: "Solo", agencyCode: "SOLO" });
      const bad = (code: string) => (e: unknown) => e instanceof AgencyError && e.code === code;

      await assert.rejects(() => createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "a@b.com", name: "X", password: "short",
      }), bad("weak_password"));
      await assert.rejects(() => createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "not-an-email", name: "X", password: STRONG_PASSWORD,
      }), bad("invalid_email"));

      await createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "dup@b.com", name: "X", password: STRONG_PASSWORD,
      });
      await assert.rejects(() => createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "dup@b.com", name: "Y", password: STRONG_PASSWORD,
      }), bad("email_already_exists"));
    });
  });

  it("revoking a user drops the link AND disables the login", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      await removeAgencyUser(ctx.tdb, fx.agencyA, fx.userA);

      assert.equal((await listAgencyUsers(ctx.tdb, fx.agencyA)).length, 0);
      const user = await ctx.tdb.get<{ status: string }>(
        "SELECT status FROM users WHERE id = ?", [fx.userA],
      );
      assert.equal(user?.status, "disabled",
        "a revoked agency user must not be left with a live login");
      await assert.rejects(
        () => resolveAgencyContext(ctx.tdb, fx.userA),
        (e: unknown) => e instanceof AgencyError && e.code === "not_an_agency_user",
      );
    });
  });

  it("refuses to assign a document outside the agency's authorised brands", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureAgencyRole(ctx.db);
      const agency = await createAgency(ctx.tdb, {
        name: "Alpha Only", agencyCode: "AONLY",
        brandsAuthorized: [ctx.brands.alpha],
      });
      const betaDoc = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.beta,
      });
      await assert.rejects(
        () => createAssignment(ctx.tdb, {
          agencyId: agency.id, documentId: betaDoc, assignedBy: ctx.users.author,
        }),
        (e: unknown) => e instanceof AgencyError && e.code === "brand_not_authorized",
      );

      const alphaDoc = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
      });
      const ok = await createAssignment(ctx.tdb, {
        agencyId: agency.id, documentId: alphaDoc, assignedBy: ctx.users.author,
      });
      assert.equal(ok.document_id, alphaDoc);
    });
  });
});

describe("the assignment workflow", () => {
  it("runs assign -> submit -> revision -> resubmit -> approve", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const assignmentId = (await listAssignments(ctx.tdb, { agencyId: fx.agencyA }))[0]!.id;

      let doc = await getPortalDocument(ctx.tdb, ctxA, fx.docA);
      assert.equal(doc.assignment.status, "assigned");
      assert.equal(doc.assignment.brief_summary, "Localise for India");
      assert.equal(doc.assignment.due_date, "2026-06-30");

      const first = await submitAssignment(ctx.tdb, ctxA, fx.docA);
      assert.equal(first.status, "submitted");
      assert.equal(first.submission_count, 1);
      assert.ok(first.last_submitted_at);

      // Submitting twice in a row is refused — the internal team has to
      // respond before the agency can hand it over again.
      await assert.rejects(
        () => submitAssignment(ctx.tdb, ctxA, fx.docA),
        (e: unknown) => e instanceof AgencyError && e.code === "already_submitted",
      );

      await updateAssignment(ctx.tdb, assignmentId, {
        status: "revision_requested",
        feedbackSummary: "Safety copy needs to match the India PI.",
      });
      doc = await getPortalDocument(ctx.tdb, ctxA, fx.docA);
      assert.equal(doc.assignment.status, "revision_requested");
      assert.equal(doc.assignment.feedback_summary, "Safety copy needs to match the India PI.");

      const second = await submitAssignment(ctx.tdb, ctxA, fx.docA);
      assert.equal(second.submission_count, 2);

      await updateAssignment(ctx.tdb, assignmentId, { status: "approved" });
      await assert.rejects(
        () => submitAssignment(ctx.tdb, ctxA, fx.docA),
        (e: unknown) => e instanceof AgencyError && e.code === "already_approved",
      );
    });
  });

  it("re-assigning the same document updates the row rather than creating a second grant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      await createAssignment(ctx.tdb, {
        agencyId: fx.agencyA, documentId: fx.docA, assignedBy: ctx.users.brandManager,
        briefSummary: "Revised brief", dueDate: "2026-08-15",
      });
      const rows = await listAssignments(ctx.tdb, { agencyId: fx.agencyA });
      assert.equal(rows.length, 1, "a second access grant must never be created");
      assert.equal(rows[0]!.brief_summary, "Revised brief");
      assert.equal(rows[0]!.due_date, "2026-08-15");
    });
  });

  it("lets an agency comment on its own document and read the thread back", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);

      await addPortalComment(ctx.tdb, ctxA, fx.docA, "First draft attached — please review.");
      // An internal reviewer replies through the normal internal path.
      await ctx.tdb.run(
        "INSERT INTO document_comments (document_id, user_id, body, mentions_json) VALUES (?, ?, 'Looks good.', '[]')",
        [fx.docA, ctx.users.medical],
      );

      const thread = await listPortalComments(ctx.tdb, ctxA, fx.docA);
      assert.equal(thread.length, 2);
      assert.equal(thread[0]!.is_mine, true);
      assert.equal(thread[1]!.is_mine, false);
      assert.equal(thread[1]!.author_name, "Dr. Mehta");

      await assert.rejects(
        () => addPortalComment(ctx.tdb, ctxA, fx.docA, "   "),
        (e: unknown) => e instanceof AgencyError && e.code === "empty_comment",
      );
    });
  });

  it("exposes only a hand-picked set of document fields to the portal", async () => {
    // Regression guard: the internal documents row carries risk scores, SLA
    // state, division, lifecycle internals and assignee identity. A future
    // column must not become visible to an external agency by default.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const doc = await getPortalDocument(ctx.tdb, ctxA, fx.docA);

      assert.deepEqual(
        Object.keys(doc).sort(),
        [
          "assets", "assignment", "brand_name", "content_type_label", "current_stage_name",
          "document_id", "document_number", "target_country", "title",
        ],
      );
      const leaked = ["compliance_risk_score", "assigned_user_id", "division_id",
        "lifecycle_id", "created_by", "is_disabled", "priority"];
      for (const k of leaked) {
        assert.ok(!(k in doc), `internal field ${k} must not reach the agency portal`);
      }
    });
  });
});

describe("agency performance", () => {
  it("computes on-time rate, revision rounds and first-pass approval", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const assignmentId = (await listAssignments(ctx.tdb, { agencyId: fx.agencyA }))[0]!.id;

      // Submission happens NOW, so the due date has to be in the future for
      // this to count as on time — the fixture's fixed date would otherwise
      // make the assertion depend on when the suite is run.
      const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      await updateAssignment(ctx.tdb, assignmentId, { dueDate: future });
      await submitAssignment(ctx.tdb, ctxA, fx.docA);
      await updateAssignment(ctx.tdb, assignmentId, { status: "approved" });

      const perf = await computeAgencyPerformance(
        appDb, TENANT_ID, fx.agencyA, "2020-01-01", "2030-12-31",
      );
      assert.equal(perf.assignments_total, 1);
      assert.equal(perf.assignments_completed, 1);
      assert.equal(perf.on_time_rate, 1);
      assert.equal(perf.avg_revision_rounds, 1);
      assert.equal(perf.first_pass_approval_rate, 1);
      assert.ok(perf.avg_turnaround_days != null);

      // Idempotent: recomputing the same period overwrites rather than stacks.
      await computeAgencyPerformance(appDb, TENANT_ID, fx.agencyA, "2020-01-01", "2030-12-31");
      const stored = await listAgencyPerformance(ctx.tdb, fx.agencyA);
      assert.equal(stored.length, 1);
      assert.equal(stored[0]!.agency_name, "Agency Alpha");
    });
  });

  it("counts a submission after the due date as late", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const assignmentId = (await listAssignments(ctx.tdb, { agencyId: fx.agencyA }))[0]!.id;

      const past = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      await updateAssignment(ctx.tdb, assignmentId, { dueDate: past });
      await submitAssignment(ctx.tdb, ctxA, fx.docA);
      await updateAssignment(ctx.tdb, assignmentId, { status: "approved" });

      const perf = await computeAgencyPerformance(
        appDb, TENANT_ID, fx.agencyA, "2020-01-01", "2030-12-31",
      );
      assert.equal(perf.assignments_completed, 1);
      assert.equal(perf.on_time_rate, 0, "a submission past the due date is not on time");
    });
  });

  it("counts a multi-round job as a first-pass failure", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const fx = await twoAgencies(ctx.tdb, ctx);
      const ctxA = await resolveAgencyContext(ctx.tdb, fx.userA);
      const assignmentId = (await listAssignments(ctx.tdb, { agencyId: fx.agencyA }))[0]!.id;

      await submitAssignment(ctx.tdb, ctxA, fx.docA);
      await updateAssignment(ctx.tdb, assignmentId, { status: "revision_requested" });
      await submitAssignment(ctx.tdb, ctxA, fx.docA);
      await updateAssignment(ctx.tdb, assignmentId, { status: "approved" });

      const perf = await computeAgencyPerformance(
        appDb, TENANT_ID, fx.agencyA, "2020-01-01", "2030-12-31",
      );
      assert.equal(perf.avg_revision_rounds, 2);
      assert.equal(perf.first_pass_approval_rate, 0);
    });
  });

  it("excludes assignments with no due date from the on-time rate", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureAgencyRole(ctx.db);
      const agency = await createAgency(ctx.tdb, { name: "NoDue", agencyCode: "NODUE" });
      const user = await createAgencyUser(appDb, TENANT_ID, agency.id, {
        email: "nd@x.example", name: "ND", password: STRONG_PASSWORD,
      });
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
      });
      const assignment = await createAssignment(ctx.tdb, {
        agencyId: agency.id, documentId: docId, assignedBy: ctx.users.author, dueDate: null,
      });
      const agencyCtx = await resolveAgencyContext(ctx.tdb, user.user_id);
      await submitAssignment(ctx.tdb, agencyCtx, docId);
      await updateAssignment(ctx.tdb, assignment.id, { status: "approved" });

      const perf = await computeAgencyPerformance(
        appDb, TENANT_ID, agency.id, "2020-01-01", "2030-12-31",
      );
      assert.equal(perf.assignments_completed, 1);
      assert.equal(perf.on_time_rate, null,
        "an assignment with no due date is not silently counted as on time");
    });
  });
});
