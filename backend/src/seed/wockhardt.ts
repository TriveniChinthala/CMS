import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { type Db, withTransaction } from "../db/pg/index";
import { config } from "../config/env";
import { logger } from "../lib/logger";
import { addWorkingDays, WORKING_DAYS_PER_YEAR } from "../services/expiry";

/**
 * Wockhardt demo tenant (id resolved by slug "wockhardt").
 *
 * Idempotent: reference/scaffolding rows are find-or-created; the 10 demo
 * documents (+ versions, transition history, approval codes, e-signatures) are
 * cleanup-first re-created on every call so re-running yields a clean state.
 *
 * Raw SQL on the un-scoped db handle — every insert/where carries an explicit
 * tenant_id (this is NOT the tenantDb wrapper).
 *
 * Scope is strictly tenant 10. No Hetero rows are touched.
 */
export async function seedWockhardt(db: Db): Promise<void> {
  const tenant = (await db.get("SELECT id FROM tenants WHERE slug = ?", ["wockhardt"])) as { id: number } | undefined;
  if (!tenant) {
    logger.warn("seedWockhardt: tenant 'wockhardt' not found, skipping");
    return;
  }
  const T = tenant.id;

  // Always repair the canonical NP lifecycle stage flags. Admin edits (or a
  // bad merge) can put issues_approval_code / requires_esignature on
  // Medical Lead Review or Regulatory Approval — which forces eSign + early
  // approval codes on Draft→Medical Lead. Replit seed expects:
  //   Medical Lead: no flags; Regulatory: REG only; Approved: CODE+WM, no owner.
  await repairNpWorkflowStageFlags(db, T);
  // NP Language must be a language_picker (tenant languages table), not a
  // hardcoded single_select — otherwise country → language never resolves.
  await repairNpLanguagePicker(db, T);

  // Guard: this seed's teardown DELETES every tenant-10 document (including
  // user-created ones) and their assets before re-inserting the demo set.
  // Running it on every boot silently destroyed user work between restarts.
  // Skip when the demo data already exists; set WOCKHARDT_RESEED=1 to force
  // a full destructive re-seed explicitly.
  const marker = (await db.get("SELECT id FROM documents WHERE tenant_id = ? AND document_number = 'WCK-2026-0001'", [T])) as { id: number } | undefined;
  if (marker && !config.wockhardtReseed) {
    logger.info(
      { tenant: "wockhardt" },
      "seedWockhardt: demo data present, skipping re-seed (set WOCKHARDT_RESEED=1 to force)",
    );
    return;
  }

  const pwHash = bcrypt.hashSync("demo1234", 10);
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const daysAgo = (d: number) => now - d * 86_400_000;

  await withTransaction(async (tx) => {
    // -----------------------------------------------------------------------
    // 1. Tenant branding (blue) + display name + regulatory label
    // -----------------------------------------------------------------------
    (await tx.run(`UPDATE tenants SET
         name = ?, display_name = ?, logo_display_name = ?,
         primary_color = ?, secondary_color = ?, tagline = ?,
         company_type = ?, home_country = ?, updated_at = ?
       WHERE id = ?`, ["Wockhardt Pharma",
      "Wockhardt",
      "Wockhardt",
      "#0033A0",
      "#005EB8",
      "UCPMP 2024 / 21 CFR Part 11",
      "pharmaceutical",
      "IND",
      iso(now),
      T]));

    // -----------------------------------------------------------------------
    // 2. Roles (find-or-create by slug)
    // -----------------------------------------------------------------------
    const roleDefs: Array<[string, string, string, number]> = [
      ["tenant-admin", "Tenant Admin", "Full access to tenant resources", 1],
      ["author", "Author", "Creates and edits promotional material", 0],
      ["medical-reviewer", "Medical Reviewer", "Medical / MLR review", 0],
      ["legal-reviewer", "Legal Reviewer", "Legal review", 0],
      ["regulatory-reviewer", "Regulatory Reviewer", "Regulatory review", 0],
      ["brand-manager", "Brand Manager", "Brand-scoped oversight", 0],
      ["designer", "Designer", "Edits design assets, uploads artwork, submits to medical review", 0],
      ["marketing-head", "Marketing Head", "Final approval & publishing", 0],
      ["stakeholder",          "Stakeholder",          "Read-only viewer",                                                          0],
      ["medical-advisor",      "Medical Advisor",      "Initiates and owns non-promotional medical/scientific content",              0],
      ["medical-advisor-lead", "Medical Advisor Lead", "Reviews non-promotional content for medical and scientific accuracy",        0],
      ["regulatory-approver",  "Regulatory Approver",  "Final regulatory approval for non-promotional medical content",             0],
    ];
    const roleId: Record<string, number> = {};
    for (const [slug, name, desc, sys] of roleDefs) {
      const ex = (await tx.get("SELECT id FROM roles WHERE tenant_id = ? AND slug = ?", [T, slug])) as { id: number } | undefined;
      if (ex) {
        (await tx.run("UPDATE roles SET name = ?, description = ?, is_system = ? WHERE id = ?", [name,
          desc,
          sys,
          ex.id]));
        roleId[slug] = ex.id;
      } else {
        roleId[slug] = (await tx.run("INSERT INTO roles (tenant_id, name, slug, description, is_system) VALUES (?,?,?,?,?)", [T, name, slug, desc, sys])).lastInsertRowid as number;
      }
    }
    // Content-type access. Medical roles handle both promotional and
    // non-promotional material; every other role is promotional-only.
    // tenant-admin is skipped because the rule is bypassed for admins in code.
    const BOTH_ACCESS_ROLES = ["medical-advisor", "medical-advisor-lead", "medical-reviewer"];
    for (const [slug, id] of Object.entries(roleId)) {
      if (slug === "tenant-admin") continue;
      const access = BOTH_ACCESS_ROLES.includes(slug) ? "both" : "promotional";
      (await tx.run("UPDATE roles SET content_type_access = ? WHERE tenant_id = ? AND id = ?", [access, T, id]));
    }

    // tenant-admin '*' permission (idempotent)
    const adminPerm = (await tx.get("SELECT id FROM permissions WHERE tenant_id = ? AND role_id = ? AND action = '*'", [T, roleId["tenant-admin"]])) as { id: number } | undefined;
    if (!adminPerm) {
      (await tx.run("INSERT INTO permissions (tenant_id, role_id, action) VALUES (?,?,?)", [T,
        roleId["tenant-admin"],
        "*"]));
    }

    // -----------------------------------------------------------------------
    // 2b. Countries in scope — 4 Wockhardt markets (UK, USA, Ireland, India).
    //     Uses ISO 3166-1 alpha-2 codes. Reset each run for idempotency.
    //     India is the home country (is_home=1). document_methods_of_delivery
    //     and other child tables have no FK on countries_in_scope so DELETE
    //     is safe.
    // -----------------------------------------------------------------------
    (await tx.run("DELETE FROM countries_in_scope WHERE tenant_id = ?", [T]));
    const countryDefs: Array<[string, string, number]> = [
      ["IN", "India", 1],
      ["GB", "United Kingdom", 0],
      ["US", "United States", 0],
      ["IE", "Ireland", 0],
    ];
    for (const [code, name, isHome] of countryDefs) {
      (await tx.run("INSERT INTO countries_in_scope (tenant_id, country_code, country_name, is_home) VALUES (?,?,?,?)", [T, code, name, isHome]));
    }

    // -----------------------------------------------------------------------
    // 3. Therapy areas (9)
    // -----------------------------------------------------------------------
    const taNames = [
      "Anti-Infectives",
      "Respiratory",
      "Diabetes & Metabolics",
      "Biopharmaceuticals",
      "Vaccines",
      "Cardiology",
      "Neurology",
      "Pain Management",
      "Dermatology",
    ];
    const taId: Record<string, number> = {};
    for (const name of taNames) {
      const ex = (await tx.get("SELECT id FROM therapy_areas WHERE tenant_id = ? AND name = ?", [T, name])) as { id: number } | undefined;
      taId[name] = ex
        ? ex.id
        : ((await tx.run("INSERT INTO therapy_areas (tenant_id, name) VALUES (?,?)", [T, name])).lastInsertRowid as number);
    }

    // -----------------------------------------------------------------------
    // 4. Brands (8) + molecules (1 each)
    // -----------------------------------------------------------------------
    // [brand, therapyArea, moleculeInn, molClass, launchYear]
    const brandDefs: Array<[string, string, string, string, number]> = [
      ["Zaynich", "Anti-Infectives", "Zidebactam + Cefepime", "Beta-lactam / BLI", 2024],
      ["Foviscu", "Anti-Infectives", "Nafithromycin", "Macrolide", 2024],
      ["Odrate", "Anti-Infectives", "Cefditoren Pivoxil", "Cephalosporin", 2022],
      ["Miqnaf", "Respiratory", "Fluticasone + Formoterol", "ICS / LABA", 2023],
      ["Wosulin", "Diabetes & Metabolics", "Insulin Human", "Insulin", 2005],
      ["Glaritus", "Diabetes & Metabolics", "Insulin Glargine", "Long-acting Insulin", 2009],
      ["Wepox", "Biopharmaceuticals", "Epoetin Alfa", "Erythropoiesis-stimulating", 2007],
      ["Biovac-B", "Vaccines", "Hepatitis B Vaccine (rDNA)", "Vaccine", 2001],
    ];
    const brandId: Record<string, number> = {};
    const brandMolId: Record<string, number> = {};
    const brandTa: Record<string, string> = {};
    const molInn: Record<string, string> = {};
    for (const [brand, ta, inn, cls, year] of brandDefs) {
      brandTa[brand] = ta;
      molInn[brand] = inn;
      const exB = (await tx.get("SELECT id FROM brands WHERE tenant_id = ? AND name = ?", [T, brand])) as { id: number } | undefined;
      brandId[brand] = exB
        ? ((await tx.run("UPDATE brands SET launch_year = ?, registered_countries = ? WHERE id = ?", [year, '["IND"]', exB.id])),
          exB.id)
        : ((await tx.run("INSERT INTO brands (tenant_id, name, status, launch_year, registered_countries) VALUES (?,?,?,?,?)", [T, brand, "active", year, '["IND"]'])).lastInsertRowid as number);

      const exM = (await tx.get("SELECT id FROM molecules WHERE tenant_id = ? AND inn_name = ?", [T, inn])) as { id: number } | undefined;
      brandMolId[brand] = exM
        ? exM.id
        : ((await tx.run("INSERT INTO molecules (tenant_id, inn_name, therapeutic_class, route_of_administration, strengths, therapy_area_id) VALUES (?,?,?,?,?,?)", [T, inn, cls, "Multiple", "[]", taId[ta]])).lastInsertRowid as number);

      // CMS-90: link the brand to its molecule (migration 013 added the column,
      // but nothing ever populated it) -- idempotent, covers both branches above.
      await tx.run("UPDATE brands SET molecule_id = ? WHERE id = ?", [brandMolId[brand], brandId[brand]]);
      // CMS-114 follow-up: same class of bug -- therapy_area_id was never
      // populated on molecules seeded before this fix. Backfill idempotently
      // so existing tenants pick it up without a full reseed.
      await tx.run("UPDATE molecules SET therapy_area_id = ? WHERE id = ? AND therapy_area_id IS NULL", [taId[ta], brandMolId[brand]]);
    }

    // -----------------------------------------------------------------------
    // 5. Users (8) + role assignment (+ DAC scope for brand-manager)
    // -----------------------------------------------------------------------
    // [email, name, roleSlug, scopeBrandKeys|null]
    const userDefs: Array<[string, string, string, string[] | null]> = [
      ["author@wockhardt.com", "Sneha Kulkarni", "author", null],
      ["medical@wockhardt.com", "Dr. Anjali Deshpande", "medical-reviewer", null],
      ["legal@wockhardt.com", "Rohan Mehta", "legal-reviewer", null],
      ["regulatory@wockhardt.com", "Kavita Iyer", "regulatory-reviewer", null],
      ["brand@wockhardt.com", "Arjun Nair", "brand-manager", ["Zaynich", "Miqnaf", "Foviscu", "Odrate"]],
      ["designer@wockhardt.com", "Rahul Verma", "designer", null],
      ["marketinghead@wockhardt.com", "Priya Sharma", "marketing-head", null],
      ["admin@wockhardt.com", "Sandeep Joshi", "tenant-admin", null],
      ["viewer@wockhardt.com", "Vikram Patel", "stakeholder", null],
      // Delegation peers — a 2nd active user per review role so the personal
      // out-of-office delegation engine (listEligibleDelegates: shares >=1 role)
      // has eligible same-role delegates to choose from.
      // Name-based emails (not role+"2") so these read as distinct colleagues in
      // User Management rather than duplicate accounts of the primary persona.
      ["suresh.rao@wockhardt.com", "Dr. Suresh Rao", "medical-reviewer", null],
      ["meera.krishnan@wockhardt.com", "Meera Krishnan", "regulatory-reviewer", null],
      ["neha.gupta@wockhardt.com", "Neha Gupta", "brand-manager", null],
      ["karan.malhotra@wockhardt.com", "Karan Malhotra", "designer", null],
      // A 2nd member for every remaining role too, so delegation is functional
      // for ANY persona the demo logs in as (author, legal, marketing head,
      // stakeholder, and tenant admin all otherwise had no same-role peer).
      ["pooja.reddy@wockhardt.com", "Pooja Reddy", "author", null],
      ["aditya.menon@wockhardt.com", "Aditya Menon", "legal-reviewer", null],
      ["sanjana.rao@wockhardt.com", "Sanjana Rao", "marketing-head", null],
      ["manish.agarwal@wockhardt.com", "Manish Agarwal", "stakeholder", null],
      ["deepak.sharma@wockhardt.com",         "Deepak Sharma",    "tenant-admin",        null],
      // Non-Promotional Medical workflow users
      ["medical.advisor@wockhardt.com",       "Dr. Priya Menon",  "medical-advisor",      null],
      ["medical.advisor.lead@wockhardt.com",  "Dr. Vikram Anand", "medical-advisor-lead", null],
      ["regulatory.approver@wockhardt.com",   "Nandita Krishnan", "regulatory-approver",  null],
    ];

    // One-time email de-duplication. Earlier seeds gave delegation peers
    // role+"2" emails (medical2@, brand2@, …) which read like duplicate accounts
    // of the primary persona in User Management. Rename the EXISTING rows in
    // place to the name-based emails above. Users are not torn down between runs
    // (they carry email_log / transition FK rows), so a find-or-create on the
    // new email alone would leave the old row behind AND insert a new one —
    // creating the very duplicate we are removing. Idempotent + collision-safe:
    // skip if the new email already exists; once renamed the old email is gone
    // so reruns are no-ops.
    const peerEmailMigration: Array<[string, string]> = [
      ["medical2@wockhardt.com", "suresh.rao@wockhardt.com"],
      ["regulatory2@wockhardt.com", "meera.krishnan@wockhardt.com"],
      ["brand2@wockhardt.com", "neha.gupta@wockhardt.com"],
      ["designer2@wockhardt.com", "karan.malhotra@wockhardt.com"],
      ["author2@wockhardt.com", "pooja.reddy@wockhardt.com"],
      ["legal2@wockhardt.com", "aditya.menon@wockhardt.com"],
      ["marketinghead2@wockhardt.com", "sanjana.rao@wockhardt.com"],
      ["viewer2@wockhardt.com", "manish.agarwal@wockhardt.com"],
      ["admin2@wockhardt.com", "deepak.sharma@wockhardt.com"],
    ];
    for (const [oldEmail, newEmail] of peerEmailMigration) {
      const newExists = (await tx.get("SELECT 1 FROM users WHERE tenant_id = ? AND LOWER(email) = LOWER(?)", [T, newEmail]));
      if (newExists) continue;
      (await tx.run("UPDATE users SET email = ? WHERE tenant_id = ? AND LOWER(email) = LOWER(?)", [newEmail, T, oldEmail]));
    }
    const userId: Record<string, number> = {};
    for (const [email, name, slug, scopeBrands] of userDefs) {
      const ex = (await tx.get("SELECT id FROM users WHERE tenant_id = ? AND LOWER(email) = LOWER(?)", [T, email])) as { id: number } | undefined;
      let uid: number;
      if (ex) {
        (await tx.run("UPDATE users SET name = ?, display_name = ?, password_hash = ?, password_changed_at = ?, status = 'active' WHERE id = ?", [name, name, pwHash, iso(now), ex.id]));
        uid = ex.id;
      } else {
        // CMS-132: the view-only role's default landing is Analytics, not
        // Tasks (they have nothing actionable there). Set once at creation
        // only — an existing user who already picked their own landing page
        // via My Profile keeps it, this never overwrites on reseed.
        const defaultLanding = slug === "stakeholder" ? "insights" : "tasks";
        uid = (await tx.run("INSERT INTO users (tenant_id, email, password_hash, name, display_name, status, password_changed_at, default_landing) VALUES (?,?,?,?,?,?,?,?)", [T, email, pwHash, name, name, "active", iso(now), defaultLanding])).lastInsertRowid as number;
      }
      userId[email] = uid;

      const scopeJson =
        scopeBrands && scopeBrands.length > 0
          ? JSON.stringify({ brand_ids: scopeBrands.map((b) => brandId[b]) })
          : null;
      const exR = (await tx.get("SELECT id FROM user_roles WHERE tenant_id = ? AND user_id = ? AND role_id = ?", [T, uid, roleId[slug]])) as { id: number } | undefined;
      if (exR) {
        (await tx.run("UPDATE user_roles SET scope_json = ? WHERE id = ?", [scopeJson, exR.id]));
      } else {
        (await tx.run("INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?,?,?,?)", [T, uid, roleId[slug], scopeJson]));
      }
    }

    // Active users grouped by role slug — powers historical email_log recipient
    // resolution below (mirrors the live notification engine, which emails every
    // active user holding the destination stage's owner role).
    const usersByRole: Record<string, Array<{ id: number; email: string; name: string }>> = {};
    for (const slug of Object.keys(roleId)) {
      usersByRole[slug] = (await tx.all("SELECT u.id, u.email, u.name FROM users u JOIN user_roles ur ON ur.user_id = u.id WHERE ur.tenant_id = ? AND ur.role_id = ? AND u.status = 'active'", [T, roleId[slug]])) as Array<{ id: number; email: string; name: string }>;
    }

    // -----------------------------------------------------------------------
    // 6. Object type + lifecycle + stages + transitions + permissions + fields
    //    (find-or-create scaffolding; stable ids across reruns)
    // -----------------------------------------------------------------------
    let otRow = (await tx.get("SELECT id FROM object_types WHERE tenant_id = ? AND slug = ?", [T, "promotional-material"])) as { id: number } | undefined;
    if (!otRow) {
      const otId = (await tx.run("INSERT INTO object_types (tenant_id, name, slug, icon, id_prefix, default_expiry_months, description) VALUES (?,?,?,?,?,?,?)", [T, "Promotional Material", "promotional-material", "FileText", "WCK", 24, "Promotional & MLR-governed material"]))
        .lastInsertRowid as number;
      otRow = { id: otId };
    } else {
      (await tx.run("UPDATE object_types SET id_prefix = 'WCK', name = 'Promotional Material' WHERE id = ?", [otRow.id]));
    }
    const OT = otRow.id;

    let lcRow = (await tx.get("SELECT id FROM lifecycles WHERE tenant_id = ? AND slug = ?", [T, "wockhardt-mlr"])) as { id: number } | undefined;
    if (!lcRow) {
      const lcId = (await tx.run("INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active, default_sla_days) VALUES (?,?,?,?,1,1,3)", [T, OT, "Wockhardt MLR Workflow", "wockhardt-mlr"])).lastInsertRowid as number;
      lcRow = { id: lcId };
    }
    const LC = lcRow.id;

    // V2 parallel workflow ("Wockhardt MLR Workflow V2"). A second active
    // lifecycle (version 2) on the SAME object type. It coexists with V1 and is
    // selectable at document creation; existing docs are never migrated. The
    // create path defaults to V1 because the wizard sends an explicit
    // lifecycle id (the backend's bare default still prefers highest version,
    // so V1 stays the default ONLY because the picker defaults to it).
    let lc2Row = (await tx.get("SELECT id FROM lifecycles WHERE tenant_id = ? AND slug = ?", [T, "wockhardt-mlr-v2"])) as { id: number } | undefined;
    if (!lc2Row) {
      const lc2Id = (await tx.run("INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active, default_sla_days) VALUES (?,?,?,?,2,1,3)", [T, OT, "Wockhardt MLR Workflow V2", "wockhardt-mlr-v2"])).lastInsertRowid as number;
      lc2Row = { id: lc2Id };
    }
    const LC2 = lc2Row.id;

    // -----------------------------------------------------------------------
    // LC3: Wockhardt Promotional Content Approval Workflow (8-stage)
    // Draft → In Design → Marketing Review → Marketing Head Approval →
    // Medical Approval → Legal Review → Regulatory Approval → Approved.
    // Scoped to OT 101 (Promotional Material), coexists with V1 and V2.
    // -----------------------------------------------------------------------
    let lc3Row = (await tx.get("SELECT id FROM lifecycles WHERE tenant_id = ? AND slug = ?", [T, "wockhardt-promo-v3"])) as { id: number } | undefined;
    if (!lc3Row) {
      const lc3Id = (await tx.run("INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active, default_sla_days) VALUES (?,?,?,?,3,1,3)", [T, OT, "Promotional Content Approval", "wockhardt-promo-v3"])).lastInsertRowid as number;
      lc3Row = { id: lc3Id };
    }
    const LC3 = lc3Row.id;

    // -----------------------------------------------------------------------
    // LC_NP: Non-Promotional Material object type + Non-Promotional Medical
    // Approval lifecycle. Wockhardt-only; applies to content_type='non_promotional'
    // documents. Separate from the Promotional OT/lifecycles above.
    // -----------------------------------------------------------------------
    let otNpRow = (await tx.get("SELECT id FROM object_types WHERE tenant_id = ? AND slug = ?", [T, "non-promotional-material"])) as { id: number } | undefined;
    if (!otNpRow) {
      const otNpId = (await tx.run("INSERT INTO object_types (tenant_id, name, slug, icon, id_prefix, default_expiry_months, description) VALUES (?,?,?,?,?,?,?)", [T, "Non-Promotional Material", "non-promotional-material", "FileText", "WCK-NP", 24,
          "Non-promotional medical education and scientific communication material"]))
        .lastInsertRowid as number;
      otNpRow = { id: otNpId };
    } else {
      (await tx.run("UPDATE object_types SET id_prefix = 'WCK-NP', name = 'Non-Promotional Material' WHERE id = ?", [otNpRow.id]));
    }
    const OT_NP = otNpRow.id;
    // Remove any orphaned WCK-NP OTs left by previous incomplete seed runs
    // (different slug, no documents/lifecycles attached — safe to drop).
    (await tx.run("DELETE FROM object_types WHERE tenant_id = ? AND id_prefix = 'WCK-NP' AND id != ?", [T, OT_NP]));

    let lcNpRow = (await tx.get("SELECT id FROM lifecycles WHERE tenant_id = ? AND slug = ?", [T, "wockhardt-np-medical"])) as { id: number } | undefined;
    if (!lcNpRow) {
      const lcNpId = (await tx.run("INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active, default_sla_days) VALUES (?,?,?,?,1,1,3)", [T, OT_NP, "Non-Promotional Medical Approval", "wockhardt-np-medical"]))
        .lastInsertRowid as number;
      lcNpRow = { id: lcNpId };
    }
    const LC_NP = lcNpRow.id;

    // -----------------------------------------------------------------------
    // Teardown for clean re-seed of the rewritten 6-stage workflow
    // (Draft → Brand Manager Review → Designer Review → Medical Review →
    // Regulatory Review → Approved). Old stages/transitions from a prior seed
    // must be removed so stale stages don't linger. Order matters:
    //   1. delete documents (+children) — they FK current_stage_id (no cascade)
    //   2. null approval_code_templates.triggering_stage_id (FK, no cascade)
    //   3. delete stages for this lifecycle — cascades transitions +
    //      stage_permissions (both ON DELETE CASCADE).
    // -----------------------------------------------------------------------
    {
      const existingDocs = (await tx.all("SELECT id FROM documents WHERE tenant_id = ?", [T])) as Array<{ id: number }>;
      if (existingDocs.length > 0) {
        const ids = existingDocs.map((d) => d.id);
        const ph = ids.map(() => "?").join(",");
        // Postgres aborts the whole transaction on the first statement error —
        // unlike SQLite, a caught JS exception here does NOT let the next
        // statement in this same transaction proceed. So this list must be
        // exactly the tables that (a) genuinely have a document_id column
        // and (b) do NOT already cascade-delete from documents (verified
        // against the live FK graph: assets, document_claims, esignatures,
        // document_transitions, document_versions and re_review_schedule all
        // have ON DELETE CASCADE from documents and clean up automatically
        // via the DELETE FROM documents below — deleting them explicitly
        // first, out of cascade order, is what broke document_versions
        // against re_review_schedule.document_version_id, a real FK with no
        // cascade of its own. claim_anchors and email_log have a document_id
        // FK with no cascade, and approval_codes' document_id isn't even a
        // real FK — all three need this explicit pre-delete or they're
        // orphaned (or, for approval_codes, collide on unique code at
        // re-insert). claim_approvals (scoped by claim_id) and annotations
        // (scoped by asset_id, cascades via assets) were never
        // document-scoped tables to begin with.
        for (const tbl of ["claim_anchors", "email_log", "approval_codes"]) {
          try {
            (await tx.run(`DELETE FROM ${tbl} WHERE document_id IN (${ph})`, [...ids]));
          } catch {
            /* table may not have document_id; ignore */
          }
        }
        (await tx.run(`DELETE FROM documents WHERE id IN (${ph})`, [...ids]));
      }
      (await tx.run("UPDATE approval_code_templates SET triggering_stage_id = NULL WHERE tenant_id = ?", [T]));
      (await tx.run("DELETE FROM stages WHERE tenant_id = ? AND lifecycle_id = ?", [T, LC]));
      // V2 lifecycle stages too — cascades its transitions + stage_permissions.
      (await tx.run("DELETE FROM stages WHERE tenant_id = ? AND lifecycle_id = ?", [T, LC2]));
      // V3 promotional lifecycle stages too — cascades its transitions + stage_permissions.
      (await tx.run("DELETE FROM stages WHERE tenant_id = ? AND lifecycle_id = ?", [T, LC3]));
      // NP Medical lifecycle stages — cascades its transitions + stage_permissions.
      (await tx.run("DELETE FROM stages WHERE tenant_id = ? AND lifecycle_id = ?", [T, LC_NP]));
    }

    // Reference content re-seeded later in this transaction (SKUs, country
    // calendars, PI documents + sections, claims library) is cleared first for
    // idempotency. FK-safe order: deleting claims cascades their pi-section
    // links, fair-balance pairings and approval audit rows; deleting
    // pi_documents cascades pi_sections; deleting calendars cascades holidays.
    // (document_claims were already removed with the documents above.)
    (await tx.run("DELETE FROM claims WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM pi_documents WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM skus WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM country_calendars WHERE tenant_id = ?", [T]));
    // FK-safe: user_divisions → users/divisions; then divisions itself.
    (await tx.run("DELETE FROM user_divisions WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM divisions WHERE tenant_id = ?", [T]));
    // Methods of delivery: join table ON DELETE CASCADE covers document_methods_of_delivery.
    (await tx.run("DELETE FROM document_methods_of_delivery WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM methods_of_delivery WHERE tenant_id = ?", [T]));
    (await tx.run("DELETE FROM languages WHERE tenant_id = ?", [T]));

    // Stages (recreated fresh each run after the teardown above)
    // [slug, name, order, color, ownerRole|null, sla|null, flags]
    type StageFlags = {
      med?: number; legal?: number; reg?: number; code?: number; esign?: number; watermark?: number;
    };
    const stageDefs: Array<[string, string, number, string, string | null, number | null, StageFlags]> = [
      ["draft", "Draft", 0, "#64748B", "author", null, {}],
      ["brand-manager-review", "Brand Manager Review", 1, "#005EB8", "brand-manager", 3, {}],
      ["designer-review", "Designer Review", 2, "#0EA5E9", "designer", 3, {}],
      ["medical-review", "Medical Review", 3, "#0033A0", "medical-reviewer", 3, { med: 1, esign: 1 }],
      ["regulatory-review", "Regulatory Review", 4, "#7C3AED", "regulatory-reviewer", 3, { reg: 1, esign: 1 }],
      ["approved", "Approved", 5, "#16A34A", null, null, { code: 1, watermark: 1 }],
    ];
    const stageId: Record<string, number> = {};
    for (const [slug, name, order, color, owner, sla, f] of stageDefs) {
      const ex = (await tx.get("SELECT id FROM stages WHERE tenant_id = ? AND lifecycle_id = ? AND slug = ?", [T, LC, slug])) as { id: number } | undefined;
      if (ex) {
        stageId[slug] = ex.id;
        continue;
      }
      stageId[slug] = (await tx.run(`INSERT INTO stages
             (tenant_id, lifecycle_id, name, slug, order_index, color, owner_role_id, sla_days,
              is_medical_review, is_legal_review, is_regulatory_review, issues_approval_code,
              requires_esignature, esign_meaning_required, applies_watermark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, LC, name, slug, order, color,
          owner ? roleId[owner] : null, sla,
          f.med ?? 0, f.legal ?? 0, f.reg ?? 0, f.code ?? 0,
          f.esign ?? 0, f.esign ?? 0, f.watermark ?? 0])).lastInsertRowid as number;
    }

    // Transitions (find-or-create by from+to+label)
    // [from, to, label, type, requiredRole, requireComment, requireEsign]
    const txnDefs: Array<[string, string, string, string, string, number, number]> = [
      ["draft", "brand-manager-review", "Submitted for Review", "forward", "author", 0, 0],
      ["brand-manager-review", "designer-review", "Brand Approved", "forward", "brand-manager", 0, 0],
      ["brand-manager-review", "draft", "Sent Back to Author", "send_back", "brand-manager", 1, 0],
      ["designer-review", "medical-review", "Design Approved", "forward", "designer", 0, 0],
      ["designer-review", "brand-manager-review", "Sent Back to Brand Manager", "send_back", "designer", 1, 0],
      ["medical-review", "regulatory-review", "Medical Approved", "forward", "medical-reviewer", 0, 1],
      ["medical-review", "designer-review", "Sent Back to Designer", "send_back", "medical-reviewer", 1, 0],
      ["regulatory-review", "approved", "Regulatory Approved", "forward", "regulatory-reviewer", 0, 1],
      ["regulatory-review", "medical-review", "Sent Back for Medical", "send_back", "regulatory-reviewer", 1, 0],
    ];
    const txnId: Record<string, number> = {}; // key `${from}->${to}`
    for (const [from, to, label, type, role, rc, re] of txnDefs) {
      const ex = (await tx.get("SELECT id FROM transitions WHERE tenant_id = ? AND from_stage_id = ? AND to_stage_id = ? AND action_label = ?", [T, stageId[from], stageId[to], label])) as { id: number } | undefined;
      txnId[`${from}->${to}`] = ex
        ? ex.id
        : ((await tx.run("INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature) VALUES (?,?,?,?,?,?,?,?,?)", [T, LC, stageId[from], stageId[to], label, type, roleId[role], rc, re]))
            .lastInsertRowid as number);
    }

    // Stage permissions: every non-admin role gets `view` + `add_comment` on
    // every stage so documents are broadly visible (DAC then narrows
    // brand-manager) and annotation tools work for reviewers/viewers.
    // CMS-132: Stakeholder is the pure view-only role — `view` only, never
    // `add_comment`, so it can browse but never annotate. actionsForRole()
    // centralizes that exception for all four grant loops below (V1/V2/V3/NP).
    const viewRoles = [
      "author", "medical-reviewer", "legal-reviewer", "regulatory-reviewer",
      "brand-manager", "designer", "marketing-head", "stakeholder",
    ];
    const actionsForRole = (rslug: string) =>
      rslug === "stakeholder" ? (["view"] as const) : (["view", "add_comment"] as const);
    // One-time cleanup: earlier seed runs granted stakeholder `add_comment`
    // everywhere before this rule existed. The find-or-create loops below
    // never delete stale grants, so an already-seeded tenant needs this to
    // actually become view-only instead of just stopping future grants.
    (await tx.run("DELETE FROM stage_permissions WHERE tenant_id = ? AND role_id = ? AND action = 'add_comment'", [T, roleId["stakeholder"]]));
    for (const sslug of Object.keys(stageId)) {
      for (const rslug of viewRoles) {
        for (const action of actionsForRole(rslug)) {
          const ex = (await tx.get("SELECT id FROM stage_permissions WHERE tenant_id = ? AND stage_id = ? AND role_id = ? AND action = ?", [T, stageId[sslug], roleId[rslug], action])) as { id: number } | undefined;
          if (!ex) {
            (await tx.run("INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?,?,?,?,1)", [T, stageId[sslug], roleId[rslug], action]));
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Wockhardt MLR Workflow V2 (LC2) — parallel 4-stage lifecycle:
    //   Brand Manager Review → Designer Review → Medical Review → Approved.
    // Mirrors V1 stage-flag conventions. Stage slugs are "v2-"-prefixed to
    // avoid any per-tenant slug collision with V1; display names match the
    // spec. Teardown above wipes LC2 stages each run, so inserts are fresh.
    // -----------------------------------------------------------------------
    const v2StageDefs: Array<[string, string, number, string, string | null, number | null, StageFlags]> = [
      ["v2-brand-manager-review", "Brand Manager Review", 0, "#005EB8", "brand-manager", 3, {}],
      ["v2-designer-review", "Designer Review", 1, "#0EA5E9", "designer", 3, {}],
      ["v2-medical-review", "Medical Review", 2, "#0033A0", "medical-reviewer", 3, { med: 1, esign: 1 }],
      ["v2-approved", "Approved", 3, "#16A34A", null, null, { code: 1, watermark: 1 }],
    ];
    const v2StageId: Record<string, number> = {};
    for (const [slug, name, order, color, owner, sla, f] of v2StageDefs) {
      v2StageId[slug] = (await tx.run(`INSERT INTO stages
             (tenant_id, lifecycle_id, name, slug, order_index, color, owner_role_id, sla_days,
              is_medical_review, is_legal_review, is_regulatory_review, issues_approval_code,
              requires_esignature, esign_meaning_required, applies_watermark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, LC2, name, slug, order, color,
          owner ? roleId[owner] : null, sla,
          f.med ?? 0, f.legal ?? 0, f.reg ?? 0, f.code ?? 0,
          f.esign ?? 0, f.esign ?? 0, f.watermark ?? 0])).lastInsertRowid as number;
    }

    // V2 transitions: 3 forward + 2 send-back. Medical → Approved requires an
    // e-signature; both send-backs require a comment. (Brand Manager Review is
    // the first stage; there is no Draft → submit step in V2.)
    const v2TxnDefs: Array<[string, string, string, string, string, number, number]> = [
      ["v2-brand-manager-review", "v2-designer-review", "Brand Approved", "forward", "brand-manager", 0, 0],
      ["v2-designer-review", "v2-medical-review", "Design Approved", "forward", "designer", 0, 0],
      ["v2-designer-review", "v2-brand-manager-review", "Sent Back to Brand Manager", "send_back", "designer", 1, 0],
      ["v2-medical-review", "v2-approved", "Medical Approved", "forward", "medical-reviewer", 0, 1],
      ["v2-medical-review", "v2-designer-review", "Sent Back to Designer", "send_back", "medical-reviewer", 1, 0],
    ];
    for (const [from, to, label, type, role, rc, re] of v2TxnDefs) {
      (await tx.run("INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature) VALUES (?,?,?,?,?,?,?,?,?)", [T, LC2, v2StageId[from], v2StageId[to], label, type, roleId[role], rc, re]));
    }

    // V2 view + add_comment permissions — same broad grant pattern as V1.
    for (const sslug of Object.keys(v2StageId)) {
      for (const rslug of viewRoles) {
        for (const action of actionsForRole(rslug)) {
          (await tx.run("INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?,?,?,?,1)", [T, v2StageId[sslug], roleId[rslug], action]));
        }
      }
    }

    // -----------------------------------------------------------------------
    // Wockhardt Promotional Content Approval (LC3) — 8-stage workflow:
    //   Draft → In Design → Marketing Review → Marketing Head Approval →
    //   Medical Approval → Legal Review → Regulatory Approval → Approved.
    // Stage slugs are "promo-v3-"-prefixed to avoid collision with V1/V2.
    // Teardown above wiped LC3 stages each run, so inserts are always fresh.
    // -----------------------------------------------------------------------
    const v3StageDefs: Array<[string, string, number, string, string | null, number | null, StageFlags]> = [
      ["promo-v3-draft",              "Draft",                     0, "#64748B", "brand-manager",      null, {}],
      ["promo-v3-in-design",          "In Design",                 1, "#3B82F6", "designer",            3,    {}],
      ["promo-v3-marketing-review",   "Marketing Review",          2, "#F97316", "brand-manager",       3,    {}],
      ["promo-v3-mktg-head-approval", "Marketing Head Approval",   3, "#F59E0B", "marketing-head",      3,    {}],
      ["promo-v3-medical-approval",   "Medical Approval",          4, "#7C3AED", "medical-reviewer",    3,    { med: 1 }],
      ["promo-v3-legal-review",       "Legal Review",              5, "#0D9488", "legal-reviewer",      3,    { legal: 1 }],
      ["promo-v3-regulatory-approval","Regulatory Approval",       6, "#4F46E5", "regulatory-reviewer", 3,    { reg: 1, esign: 1 }],
      ["promo-v3-approved",           "Approved",                  7, "#16A34A", null,                  null, { code: 1, watermark: 1 }],
    ];
    const v3StageId: Record<string, number> = {};
    for (const [slug, name, order, color, owner, sla, f] of v3StageDefs) {
      v3StageId[slug] = (await tx.run(`INSERT INTO stages
             (tenant_id, lifecycle_id, name, slug, order_index, color, owner_role_id, sla_days,
              is_medical_review, is_legal_review, is_regulatory_review, issues_approval_code,
              requires_esignature, esign_meaning_required, applies_watermark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, LC3, name, slug, order, color,
          owner ? roleId[owner] : null, sla,
          f.med ?? 0, f.legal ?? 0, f.reg ?? 0, f.code ?? 0,
          f.esign ?? 0, f.esign ?? 0, f.watermark ?? 0])).lastInsertRowid as number;
    }

    // V3 transitions: 13 total — 6 forward + 7 send-back.
    // All rejections require a comment (rc=1). Final Regulatory→Approved
    // requires an e-signature (re=1).
    const v3TxnDefs: Array<[string, string, string, string, string, number, number]> = [
      ["promo-v3-draft",              "promo-v3-in-design",          "Submit to Designer",       "forward",   "brand-manager",      0, 0],
      ["promo-v3-in-design",          "promo-v3-marketing-review",   "Submit to Marketing",      "forward",   "designer",           0, 0],
      ["promo-v3-marketing-review",   "promo-v3-in-design",          "Request Design Changes",   "send_back", "brand-manager",      1, 0],
      ["promo-v3-marketing-review",   "promo-v3-mktg-head-approval", "Submit for Approval",      "forward",   "brand-manager",      0, 0],
      ["promo-v3-mktg-head-approval", "promo-v3-marketing-review",   "Reject",                   "send_back", "marketing-head",     1, 0],
      ["promo-v3-mktg-head-approval", "promo-v3-medical-approval",   "Approve",                  "forward",   "marketing-head",     0, 0],
      ["promo-v3-medical-approval",   "promo-v3-marketing-review",   "Reject",                   "send_back", "medical-reviewer",   1, 0],
      ["promo-v3-medical-approval",   "promo-v3-in-design",          "Request Design Changes",   "send_back", "medical-reviewer",   1, 0],
      ["promo-v3-medical-approval",   "promo-v3-legal-review",       "Approve",                  "forward",   "medical-reviewer",   0, 0],
      ["promo-v3-legal-review",       "promo-v3-marketing-review",   "Reject",                   "send_back", "legal-reviewer",     1, 0],
      ["promo-v3-legal-review",       "promo-v3-regulatory-approval","Approve",                  "forward",   "legal-reviewer",     0, 0],
      ["promo-v3-regulatory-approval","promo-v3-marketing-review",   "Reject",                   "send_back", "regulatory-reviewer",1, 0],
      ["promo-v3-regulatory-approval","promo-v3-approved",           "Approve",                  "forward",   "regulatory-reviewer",0, 1],
    ];
    for (const [from, to, label, type, role, rc, re] of v3TxnDefs) {
      (await tx.run("INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature) VALUES (?,?,?,?,?,?,?,?,?)", [T, LC3, v3StageId[from], v3StageId[to], label, type, roleId[role], rc, re]));
    }

    // V3 view + add_comment permissions — same broad grant pattern as V1/V2.
    for (const sslug of Object.keys(v3StageId)) {
      for (const rslug of viewRoles) {
        for (const action of actionsForRole(rslug)) {
          (await tx.run("INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?,?,?,?,1)", [T, v3StageId[sslug], roleId[rslug], action]));
        }
      }
    }

    // -----------------------------------------------------------------------
    // Non-Promotional Medical Approval (LC_NP) — 4-stage workflow:
    //   Draft → Medical Lead Review → Regulatory Approval → Approved.
    // Stage slugs are "np-"-prefixed to avoid collision with V1/V2/V3.
    // Key rule from spec: every Send Back returns directly to the Initiator
    // (np-draft), never to an intermediate reviewer.
    // -----------------------------------------------------------------------
    const npStageDefs: Array<[string, string, number, string, string | null, number | null, StageFlags]> = [
      ["np-draft",               "Draft",                 0, "#64748B", "medical-advisor",      null, {}],
      ["np-medical-lead-review", "Medical Lead Review",   1, "#7C3AED", "medical-advisor-lead", 3,    {}],
      ["np-regulatory-approval", "Regulatory Approval",   2, "#4F46E5", "regulatory-approver",  3,    { reg: 1 }],
      ["np-approved",            "Approved",              3, "#16A34A", null,                   null, { code: 1, watermark: 1 }],
    ];
    const npStageId: Record<string, number> = {};
    for (const [slug, name, order, color, owner, sla, f] of npStageDefs) {
      npStageId[slug] = (await tx.run(`INSERT INTO stages
             (tenant_id, lifecycle_id, name, slug, order_index, color, owner_role_id, sla_days,
              is_medical_review, is_legal_review, is_regulatory_review, issues_approval_code,
              requires_esignature, esign_meaning_required, applies_watermark)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, LC_NP, name, slug, order, color,
          owner ? roleId[owner] : null, sla,
          f.med ?? 0, f.legal ?? 0, f.reg ?? 0, f.code ?? 0,
          f.esign ?? 0, f.esign ?? 0, f.watermark ?? 0])).lastInsertRowid as number;
    }

    // NP transitions: 3 forward + 2 send-back. Both send-backs require a
    // mandatory comment and route directly to np-draft (Initiator).
    const npTxnDefs: Array<[string, string, string, string, string, number, number]> = [
      ["np-draft",               "np-medical-lead-review", "Submit for Medical Lead Review",    "forward",   "medical-advisor",      0, 0],
      ["np-medical-lead-review", "np-regulatory-approval", "Approve — Forward to Regulatory",  "forward",   "medical-advisor-lead", 0, 0],
      ["np-medical-lead-review", "np-draft",               "Send Back to Initiator",            "send_back", "medical-advisor-lead", 1, 0],
      // Entry into np-approved issues an approval code, so it MUST capture an
      // e-signature (approval-code ↔ e-signature binding invariant).
      ["np-regulatory-approval", "np-approved",            "Approve",                           "forward",   "regulatory-approver",  0, 1],
      ["np-regulatory-approval", "np-draft",               "Send Back to Initiator",            "send_back", "regulatory-approver",  1, 0],
    ];
    const npTxnId: Record<string, number> = {};
    for (const [from, to, label, type, role, rc, re] of npTxnDefs) {
      npTxnId[`${from}->${to}`] = (await tx.run("INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature) VALUES (?,?,?,?,?,?,?,?,?)", [T, LC_NP, npStageId[from], npStageId[to], label, type, roleId[role], rc, re]))
        .lastInsertRowid as number;
    }

    // NP view + add_comment permissions — NP roles + broad access for audit/admin.
    // add_comment lets viewers leave sticky notes / comments without needing
    // transition rights (stage-owner / canEdit fallback alone blocked admins).
    const npViewRoles = [
      "medical-advisor", "medical-advisor-lead", "regulatory-approver",
      "tenant-admin", "stakeholder",
    ];
    for (const sslug of Object.keys(npStageId)) {
      for (const rslug of npViewRoles) {
        for (const action of actionsForRole(rslug)) {
          (await tx.run("INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed) VALUES (?,?,?,?,1)", [T, npStageId[sslug], roleId[rslug], action]));
        }
      }
    }

    // -----------------------------------------------------------------------
    // Non-Promotional OT field definitions (find-or-create).
    // Mirrors Promotional OT fields but scoped to OT_NP.
    // -----------------------------------------------------------------------
    const npFieldDefs: Array<[string, string, string, number, number, object]> = [
      ["np-therapy-area",    "Therapy Area",   "therapy_area_picker", 1, 1, {}],
      ["np-molecule",        "Molecule",        "molecule_picker",      1, 2, {}],
      ["np-brand",           "Brand",           "brand_picker",         0, 3, {}],
      ["np-target-country",  "Target Country",  "country_picker",       1, 4, {}],
      [
        "np-audience", "Audience", "multi_select", 0, 5,
        { options: [
          { value: "HCP",            label: "HCP" },
          { value: "Pharmacist",     label: "Pharmacist" },
          { value: "Patient",        label: "Patient" },
          { value: "Payer",          label: "Payer" },
          { value: "Internal Sales", label: "Internal Sales" },
          { value: "Medical Affairs",label: "Medical Affairs" },
        ] },
      ],
      ["np-language", "Language", "language_picker", 0, 6, {}],
      ["np-notes", "Notes", "long_text", 0, 7, {}],
    ];
    for (const [slug, name, type, req, order, cfg] of npFieldDefs) {
      const ex = (await tx.get("SELECT id FROM field_definitions WHERE tenant_id = ? AND object_type_id = ? AND slug = ?", [T, OT_NP, slug])) as { id: number } | undefined;
      if (ex) {
        (await tx.run("UPDATE field_definitions SET name = ?, field_type = ?, required = ?, order_index = ?, config_json = ? WHERE id = ?", [name, type, req, order, JSON.stringify(cfg), ex.id]));
      } else {
        (await tx.run("INSERT INTO field_definitions (tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?,?,?,?,?,?,?,?)", [T, OT_NP, name, slug, type, req, order, JSON.stringify(cfg)]));
      }
    }

    // NP approval code template: WOC-NP-{YYYY}-{SEQ:4} → WOC-NP-2026-0001.
    // Scoped to OT_NP so the engine picks it by (object_type_id, is_default=1).
    let tplNpRow = (await tx.get("SELECT id FROM approval_code_templates WHERE tenant_id = ? AND object_type_id = ?", [T, OT_NP])) as { id: number } | undefined;
    if (!tplNpRow) {
      const tplNpId = (await tx.run("INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string, is_default, sequence_counter, triggering_stage_id) VALUES (?,?,?,?,1,0,?)", [T, OT_NP, "Wockhardt Non-Promotional Approval Code", "WOC-NP-{YYYY}-{SEQ:4}", npStageId["np-approved"]]))
        .lastInsertRowid as number;
      tplNpRow = { id: tplNpId };
    } else {
      (await tx.run("UPDATE approval_code_templates SET triggering_stage_id = ?, template_string = ? WHERE id = ?", [npStageId["np-approved"], "WOC-NP-{YYYY}-{SEQ:4}", tplNpRow.id]));
    }
    const TPL_NP = tplNpRow.id;

    // Field definitions (find-or-create by slug).
    // Changes from previous seed:
    //   - "start-date" (new, required, order 1)
    //   - "country" replaces "target-country" (multi-picker, order 2)
    //   - "therapy-area" type upgraded to therapy_area_multi_picker (order 3)
    //   - "language" type upgraded to language_picker (order 7)
    // Delete the old "target-country" slug so the new "country" slug is inserted
    // fresh (the UPDATE branch only fires when slug matches exactly).
    (await tx.run("DELETE FROM field_definitions WHERE tenant_id = ? AND object_type_id = ? AND slug = ?", [T, OT, "target-country"]));

    // [slug, name, type, required, order, config]
    const fieldDefs: Array<[string, string, string, number, number, object]> = [
      ["start-date",  "Start Date",   "date",                     1, 1, {}],
      ["country",     "Country",      "country_multi_picker",     1, 2, {}],
      ["therapy-area","Therapy Area", "therapy_area_multi_picker",1, 3, {}],
      ["molecule",    "Molecule",     "molecule_picker",           1, 4, {}],
      ["brand",       "Brand",        "brand_picker",              1, 5, {}],
      // SKU is optional: Foviscu has no SKU, so a required picker would
      // block Foviscu doc creation. Stored as number[] via deriveDenormCols.
      ["sku",         "SKU",          "sku_picker",                0, 6, {}],
      ["language",    "Language",     "language_picker",           1, 7, {}],
      [
        "audience", "Audience", "multi_select", 0, 8,
        { options: [
          { value: "HCP", label: "HCP" },
          { value: "Pharmacist", label: "Pharmacist" },
          { value: "Patient", label: "Patient" },
          { value: "Payer", label: "Payer" },
          { value: "Internal Sales", label: "Internal Sales" },
        ] },
      ],
      ["notes",       "Notes",        "long_text",                 0, 9, {}],
    ];
    for (const [slug, name, type, req, order, cfg] of fieldDefs) {
      const ex = (await tx.get("SELECT id FROM field_definitions WHERE tenant_id = ? AND object_type_id = ? AND slug = ?", [T, OT, slug])) as { id: number } | undefined;
      if (ex) {
        (await tx.run("UPDATE field_definitions SET name = ?, field_type = ?, required = ?, order_index = ?, config_json = ? WHERE id = ?", [name, type, req, order, JSON.stringify(cfg), ex.id]));
      } else {
        (await tx.run("INSERT INTO field_definitions (tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?,?,?,?,?,?,?,?)", [T, OT, name, slug, type, req, order, JSON.stringify(cfg)]));
      }
    }

    // Approval-code template (find-or-create, default for OT)
    let tplRow = (await tx.get("SELECT id FROM approval_code_templates WHERE tenant_id = ? AND object_type_id = ?", [T, OT])) as { id: number } | undefined;
    if (!tplRow) {
      const tplId = (await tx.run("INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string, is_default, sequence_counter, triggering_stage_id) VALUES (?,?,?,?,1,0,?)", [T, OT, "Wockhardt Promotional Code", "WCK-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}", stageId["approved"]]))
        .lastInsertRowid as number;
      tplRow = { id: tplId };
    } else {
      (await tx.run("UPDATE approval_code_templates SET triggering_stage_id = ? WHERE id = ?", [stageId["approved"],
        tplRow.id]));
    }
    const TPL = tplRow.id;

    // -----------------------------------------------------------------------
    // 6b. Content taxonomy — Wockhardt's Document Types (Material / Reference /
    //     Component categories). All tenant-custom (is_standard=0). Powers the
    //     generic Step-27 Document Type column / filter / wizard picker /
    //     detail view and the per-document document_type_id assignment below.
    //     Idempotent on UNIQUE(tenant_id, type_code).
    // -----------------------------------------------------------------------
    // [type_code, type_label, category, description, display_order, content_type_flag]
    // content_type_flag: "promotional" for Material, "non_promotional" for Reference,
    // null for Component (components have no standalone content type classification).
    const taxonomyDefs: Array<[string, string, string, string, number, string | null]> = [
      ["visual_aid",       "Visual Aid",        "Material",   "Detail-aid shown to HCPs during a sales call",           10, "promotional"],
      ["brochure",         "Brochure",          "Material",   "Multi-page printed promotional brochure",                 20, "promotional"],
      ["leave_behind",     "Leave Behind",      "Material",   "Printed leaflet left with the HCP after a visit",        30, "promotional"],
      ["detailer",         "Detailer",          "Material",   "Interactive e-detailing presentation",                   40, "promotional"],
      ["emailer",          "Emailer",           "Material",   "HTML email campaign to HCPs",                            50, "promotional"],
      ["clinical_paper",   "Clinical Paper",    "Reference",  "Peer-reviewed clinical study reference",                 60, "non_promotional"],
      ["journal_article",  "Journal Article",   "Reference",  "Published medical journal article",                      70, "non_promotional"],
      ["medical_evidence", "Medical Evidence",  "Reference",  "Supporting medical evidence dossier",                    80, "non_promotional"],
      ["product_monograph","Product Monograph", "Reference",  "Full prescribing-information monograph",                 90, "non_promotional"],
      ["image_asset",      "Image Asset",       "Component",  "Reusable image or photograph",                          100, null],
      ["logo",             "Logo",              "Component",  "Brand or product logo asset",                           110, null],
      ["approved_claim",   "Approved Claim",    "Component",  "Pre-approved promotional claim text",                   120, null],
      ["content_block",    "Content Block",     "Component",  "Reusable approved content fragment",                    130, null],
      ["graph",            "Graph",             "Component",  "Data graph or plot asset",                              140, null],
      ["chart",            "Chart",             "Component",  "Tabular or comparison chart asset",                     150, null],
    ];
    const ctId: Record<string, number> = {};
    for (const [code, label, category, desc, order, ctFlag] of taxonomyDefs) {
      const ex = (await tx.get("SELECT id FROM content_taxonomy WHERE tenant_id = ? AND type_code = ?", [T, code])) as { id: number } | undefined;
      if (ex) {
        (await tx.run(`UPDATE content_taxonomy
             SET type_label = ?, description = ?, category = ?, display_order = ?,
                 content_type_flag = ?, is_active = 1, is_standard = 0
           WHERE id = ?`, [label, desc, category, order, ctFlag, ex.id]));
        ctId[code] = ex.id;
      } else {
        ctId[code] = (await tx.run(`INSERT INTO content_taxonomy
               (tenant_id, type_code, type_label, description, category, display_order, content_type_flag, is_active, is_standard)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)`, [T, code, label, desc, category, order, ctFlag])).lastInsertRowid as number;
      }
    }

    // -----------------------------------------------------------------------
    // 7. Documents — re-create 10 with full history. The teardown near the top
    //    of this seed already removed any prior documents (required before the
    //    stage delete), so no separate cleanup is needed here.
    // -----------------------------------------------------------------------
    const QTR = "Q2";
    const YY = "26";
    const YEAR = 2026;

    // [seq, title, brand, status, createdDaysAgo, contentTypeCode]
    // Statuses map to the rewritten 6-stage workflow:
    //   draft → brand-manager-review → designer-review → medical-review →
    //   regulatory-review → approved (terminal).
    type Status =
      | "draft" | "in_brand" | "in_designer" | "in_medical"
      | "in_regulatory" | "approved";
    const docDefs: Array<[number, string, string, Status, number, string]> = [
      [1, "Zaynich IV Antibiotic Detail Aid", "Zaynich", "approved", 40, "detailer"],
      [2, "Miqnaf Inhaler HCP Brochure", "Miqnaf", "in_brand", 4, "brochure"],
      [3, "Foviscu Oral Antibiotic Leaflet", "Foviscu", "in_designer", 12, "leave_behind"],
      [4, "Odrate Pediatric Suspension Mailer", "Odrate", "in_medical", 20, "emailer"],
      [5, "Wosulin Patient Starter Guide", "Wosulin", "in_regulatory", 25, "brochure"],
      [6, "Glaritus Titration Chart", "Glaritus", "draft", 2, "chart"],
      [7, "Wepox Nephrology Sales Aid", "Wepox", "approved", 60, "visual_aid"],
      [8, "Biovac-B Immunization Schedule Poster", "Biovac-B", "in_brand", 6, "visual_aid"],
      [9, "Zaynich AMR Awareness Booklet", "Zaynich", "approved", 35, "brochure"],
      [10, "Miqnaf Respiratory Symposium Deck", "Miqnaf", "in_designer", 18, "detailer"],
    ];

    // Path (ordered transition steps) per status.
    type Step = "submit" | "brandApprove" | "designApprove" | "medApprove" | "regApprove";
    const pathFor: Record<Status, { steps: Step[]; finalStage: string }> = {
      draft: { steps: [], finalStage: "draft" },
      in_brand: { steps: ["submit"], finalStage: "brand-manager-review" },
      in_designer: { steps: ["submit", "brandApprove"], finalStage: "designer-review" },
      in_medical: { steps: ["submit", "brandApprove", "designApprove"], finalStage: "medical-review" },
      in_regulatory: { steps: ["submit", "brandApprove", "designApprove", "medApprove"], finalStage: "regulatory-review" },
      approved: { steps: ["submit", "brandApprove", "designApprove", "medApprove", "regApprove"], finalStage: "approved" },
    };
    const stepMeta: Record<Step, { txn: string; from: string; to: string; user: string; esign?: string; code?: boolean }> = {
      submit: { txn: "draft->brand-manager-review", from: "draft", to: "brand-manager-review", user: "author@wockhardt.com" },
      brandApprove: { txn: "brand-manager-review->designer-review", from: "brand-manager-review", to: "designer-review", user: "brand@wockhardt.com" },
      designApprove: { txn: "designer-review->medical-review", from: "designer-review", to: "medical-review", user: "designer@wockhardt.com" },
      medApprove: { txn: "medical-review->regulatory-review", from: "medical-review", to: "regulatory-review", user: "medical@wockhardt.com", esign: "Medical Approval" },
      regApprove: { txn: "regulatory-review->approved", from: "regulatory-review", to: "approved", user: "regulatory@wockhardt.com", esign: "Regulatory Approval", code: true },
    };

    // Forward-transition email metadata — recipient roles own the destination
    // stage; the approval step also notifies the document owner + admin.
    const fwdEmail: Record<Step, { subject: string; recipientRoles: string[] }> = {
      submit: { subject: "is awaiting Brand Manager Review", recipientRoles: ["brand-manager"] },
      brandApprove: { subject: "is awaiting Designer Review", recipientRoles: ["designer"] },
      designApprove: { subject: "is awaiting Medical Review", recipientRoles: ["medical-reviewer"] },
      medApprove: { subject: "is awaiting Regulatory Review", recipientRoles: ["regulatory-reviewer"] },
      regApprove: { subject: "has been Approved", recipientRoles: ["author", "brand-manager", "tenant-admin"] },
    };

    let codeSeq = 0;
    for (const [seq, title, brand, status, createdDays, ctCode] of docDefs) {
      const createdAt = daysAgo(createdDays);
      const contentTypeId = ctId[ctCode];
      const author = userId["author@wockhardt.com"];
      const bId = brandId[brand];
      const mId = brandMolId[brand];
      const tId = taId[brandTa[brand]];
      const country = "IN";
      const startDate = new Date(createdAt).toISOString().split("T")[0]!;
      const dataJson = JSON.stringify({
        "start-date": startDate,
        "country": [country],
        "therapy-area": [tId],
        molecule: mId,
        brand: bId,
        audience: ["HCP"],
        language: ["english"],
        notes: `${brand} promotional material — demo seed.`,
      });
      const docNumber = `WCK-${YEAR}-${String(seq).padStart(4, "0")}`;

      const docId = (await tx.run(`INSERT INTO documents
             (tenant_id, object_type_id, lifecycle_id, document_number, title,
              current_stage_id, current_version_id, created_by, brand_id, molecule_id,
              therapy_area_id, target_country, countries_json, therapy_areas_json,
              languages_json, start_date, document_type_id, content_type,
              created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, OT, LC, docNumber, title,
          stageId[pathFor[status].finalStage], null, author, bId, mId,
          tId, country, JSON.stringify([country]), JSON.stringify([tId]),
          JSON.stringify(["english"]), startDate, contentTypeId, "promotional",
          iso(createdAt), iso(createdAt)])).lastInsertRowid as number;

      const versionId = (await tx.run("INSERT INTO document_versions (tenant_id, document_id, version_number, data_json, created_by, created_at) VALUES (?,?,?,?,?,?)", [T, docId, 1, dataJson, author, iso(createdAt)])).lastInsertRowid as number;
      (await tx.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, docId]));

      // Walk the path, emitting transitions (+ esign + approval code).
      const steps = pathFor[status].steps;
      const span = createdDays;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const meta = stepMeta[step];
        const performedAt = createdAt + ((i + 1) * span * 86_400_000) / (steps.length + 1);
        const performer = userId[meta.user];

        let esignId: number | null = null;
        if (meta.esign) {
          const u = (await tx.get("SELECT name, email FROM users WHERE id = ?", [performer])) as { name: string; email: string };
          const statement = `I, ${u.name}, certify ${meta.esign.toLowerCase()} of ${docNumber}.`;
          const hash = crypto
            .createHash("sha256")
            .update(`${docId}|${versionId}|${performer}|${meta.esign}|${performedAt}`)
            .digest("hex");
          esignId = (await tx.run(`INSERT INTO esignatures
                 (tenant_id, document_id, document_version_id, signer_user_id,
                  signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
                  binding_hash, intent, ip_address, user_agent, signed_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, docId, versionId, performer, u.name, u.email, meta.esign, statement,
              hash, "approve", "10.0.0.20", "Sciagen CMS Seed/1.0", iso(performedAt)])).lastInsertRowid as number;
        }

        let approvalCodeId: number | null = null;
        if (meta.code) {
          codeSeq += 1;
          const mol3 = molInn[brand].replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();
          const code = `WCK-${mol3}-${country}-${QTR}-${YY}-${String(codeSeq).padStart(4, "0")}`;
          const expiry = addWorkingDays(new Date(performedAt), WORKING_DAYS_PER_YEAR, new Set()).getTime();
          approvalCodeId = (await tx.run("INSERT INTO approval_codes (tenant_id, template_id, document_id, document_version_id, code, issued_by, issued_at, expiry_date) VALUES (?,?,?,?,?,?,?,?)", [T, TPL, docId, versionId, code, performer, iso(performedAt), iso(expiry)]))
            .lastInsertRowid as number;
        }

        const comment =
          meta.txn.endsWith("->approved")
            ? "Approved for use — final compliance sign-off complete."
            : null;
        (await tx.run(`INSERT INTO document_transitions
             (tenant_id, document_id, document_version_id, transition_id, from_stage_id,
              to_stage_id, performed_by, comment, esignature_id, approval_code_id, performed_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [T, docId, versionId, txnId[meta.txn],
          stageId[meta.from], stageId[meta.to], performer,
          comment, esignId, approvalCodeId, iso(performedAt)]));

        // Mirror the live notification engine: each forward transition emails
        // every active user who owns the destination stage (minus the actor).
        // Populates the admin Email Log screen with realistic history.
        const mailMeta = fwdEmail[step];
        if (mailMeta) {
          const recips = mailMeta.recipientRoles
            .flatMap((rs) => usersByRole[rs] ?? [])
            .filter((u, idx, arr) => arr.findIndex((x) => x.id === u.id) === idx)
            .filter((u) => u.id !== performer);
          const subject = `[${docNumber}] ${title} ${mailMeta.subject}`;
          const ctx = JSON.stringify({
            document_number: docNumber,
            title,
            from_stage: meta.from,
            to_stage: meta.to,
          });
          for (const r of recips) {
            (await tx.run(`INSERT INTO email_log
                 (tenant_id, event_type, document_id, recipient_user_id,
                  recipient_name_snapshot, recipient_email_snapshot,
                  subject, body_html, outbox_file_path, context_json, status, error, sent_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, "stage_transition_forward", docId, r.id,
              r.name ?? r.email, r.email,
              subject,
              `<p>${title} (${docNumber}) ${mailMeta.subject}.</p>`,
              null, ctx, "sent", null, iso(performedAt)]));
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // 7b. NP Demo Documents — 5 documents across all NP workflow stages.
    //     Created by medical.advisor@wockhardt.com. Reviewer and approval
    //     actions by medical.advisor.lead and regulatory.approver.
    // -----------------------------------------------------------------------
    type NpStatus = "np_draft" | "np_in_med_lead" | "np_in_regulatory" | "np_approved" | "np_sent_back";
    type NpStep = "npSubmit" | "npMedLeadApprove" | "npMedLeadSendBack" | "npRegApprove";

    // [seq, title, brand, status, createdDaysAgo]
    const npDocDefs: Array<[number, string, string, NpStatus, number]> = [
      [1, "Zaynich AMR Medical Education Slide Deck",    "Zaynich",  "np_in_med_lead",   6],
      [2, "Wosulin Diabetes Disease Awareness Guide",    "Wosulin",  "np_in_regulatory", 12],
      [3, "Wepox Scientific Communication Brief",        "Wepox",    "np_approved",      30],
      [4, "Miqnaf Medical Affairs Summary — COPD",       "Miqnaf",   "np_draft",          2],
      [5, "Glaritus Insulin Training Module (Revised)",  "Glaritus", "np_sent_back",     18],
    ];
    const npPathFor: Record<NpStatus, { steps: NpStep[]; finalStage: string }> = {
      np_draft:         { steps: [],                                               finalStage: "np-draft" },
      np_in_med_lead:   { steps: ["npSubmit"],                                     finalStage: "np-medical-lead-review" },
      np_in_regulatory: { steps: ["npSubmit", "npMedLeadApprove"],                 finalStage: "np-regulatory-approval" },
      np_approved:      { steps: ["npSubmit", "npMedLeadApprove", "npRegApprove"], finalStage: "np-approved" },
      np_sent_back:     { steps: ["npSubmit", "npMedLeadSendBack"],                finalStage: "np-draft" },
    };
    const npStepMeta: Record<NpStep, { txn: string; from: string; to: string; user: string; code?: boolean; esign?: string; comment?: string }> = {
      npSubmit:          { txn: "np-draft->np-medical-lead-review",                from: "np-draft",               to: "np-medical-lead-review", user: "medical.advisor@wockhardt.com" },
      npMedLeadApprove:  { txn: "np-medical-lead-review->np-regulatory-approval",  from: "np-medical-lead-review", to: "np-regulatory-approval",  user: "medical.advisor.lead@wockhardt.com" },
      npMedLeadSendBack: { txn: "np-medical-lead-review->np-draft",               from: "np-medical-lead-review", to: "np-draft",                user: "medical.advisor.lead@wockhardt.com",
                            comment: "Please revise the scientific references in Section 3 and ensure all data is from peer-reviewed sources. Resubmit when complete." },
      // code-issuing entry MUST carry an e-signature (approval-code ↔ e-sig binding)
      npRegApprove:      { txn: "np-regulatory-approval->np-approved",            from: "np-regulatory-approval", to: "np-approved",             user: "regulatory.approver@wockhardt.com", code: true, esign: "general" },
    };
    const npFwdEmail: Record<NpStep, { subject: string; recipientRoles: string[] }> = {
      npSubmit:          { subject: "is awaiting Medical Lead Review",       recipientRoles: ["medical-advisor-lead"] },
      npMedLeadApprove:  { subject: "is awaiting Regulatory Approval",       recipientRoles: ["regulatory-approver"] },
      npMedLeadSendBack: { subject: "has been sent back — action required",  recipientRoles: ["medical-advisor"] },
      npRegApprove:      { subject: "has been Approved",                     recipientRoles: ["medical-advisor", "tenant-admin"] },
    };

    const npMedAdvisor = userId["medical.advisor@wockhardt.com"];
    let npCodeSeq = 0;
    for (const [seq, title, brand, status, createdDays] of npDocDefs) {
      const createdAt = daysAgo(createdDays);
      const bId = brandId[brand];
      const mId = brandMolId[brand];
      const tId = taId[brandTa[brand]];
      const country = "IN";
      const docNumber = `WCK-NP-${YEAR}-${String(seq).padStart(4, "0")}`;
      const dataJson = JSON.stringify({
        "np-therapy-area":   tId,
        "np-molecule":       mId,
        "np-brand":          bId,
        "np-target-country": country,
        "np-audience":       ["HCP", "Medical Affairs"],
        "np-language":       ["english"],
        "np-notes":          `${brand} non-promotional medical content — demo seed.`,
      });

      const docId = (await tx.run(`INSERT INTO documents
             (tenant_id, object_type_id, lifecycle_id, document_number, title,
              current_stage_id, current_version_id, created_by, brand_id, molecule_id,
              therapy_area_id, target_country, content_type, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, OT_NP, LC_NP, docNumber, title,
          npStageId[npPathFor[status].finalStage], null, npMedAdvisor, bId, mId,
          tId, country, "non_promotional", iso(createdAt), iso(createdAt)])).lastInsertRowid as number;

      const versionId = (await tx.run("INSERT INTO document_versions (tenant_id, document_id, version_number, data_json, created_by, created_at) VALUES (?,?,?,?,?,?)", [T, docId, 1, dataJson, npMedAdvisor, iso(createdAt)])).lastInsertRowid as number;
      (await tx.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, docId]));

      // Walk the NP path, emitting transitions + approval codes.
      const npSteps = npPathFor[status].steps;
      const span = createdDays;
      for (let i = 0; i < npSteps.length; i++) {
        const step = npSteps[i];
        const meta = npStepMeta[step];
        const performedAt = createdAt + ((i + 1) * span * 86_400_000) / (npSteps.length + 1);
        const performer = userId[meta.user];

        let npEsignId: number | null = null;
        if (meta.esign) {
          const u = (await tx.get("SELECT name, email FROM users WHERE id = ?", [performer])) as { name: string; email: string };
          const statement = `I, ${u.name}, approve this transition for ${docNumber}.`;
          const hash = crypto
            .createHash("sha256")
            .update(`${docId}|${versionId}|${performer}|${meta.esign}|${performedAt}`)
            .digest("hex");
          npEsignId = (await tx.run(`INSERT INTO esignatures
                 (tenant_id, document_id, document_version_id, signer_user_id,
                  signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
                  binding_hash, intent, ip_address, user_agent, signed_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, docId, versionId, performer, u.name, u.email, meta.esign, statement,
              hash, "approve", "10.0.0.20", "Sciagen CMS Seed/1.0", iso(performedAt)])).lastInsertRowid as number;
        }

        let approvalCodeId: number | null = null;
        if (meta.code) {
          npCodeSeq += 1;
          const code = `WOC-NP-${YEAR}-${String(npCodeSeq).padStart(4, "0")}`;
          const expiry = addWorkingDays(new Date(performedAt), WORKING_DAYS_PER_YEAR, new Set()).getTime();
          approvalCodeId = (await tx.run("INSERT INTO approval_codes (tenant_id, template_id, document_id, document_version_id, code, issued_by, issued_at, expiry_date) VALUES (?,?,?,?,?,?,?,?)", [T, TPL_NP, docId, versionId, code, performer, iso(performedAt), iso(expiry)]))
            .lastInsertRowid as number;
        }

        const comment = meta.comment ?? (meta.txn.endsWith("->np-approved")
          ? "Non-promotional content approved — compliant with DPCO and medical education guidelines."
          : null);

        (await tx.run(`INSERT INTO document_transitions
             (tenant_id, document_id, document_version_id, transition_id, from_stage_id,
              to_stage_id, performed_by, comment, esignature_id, approval_code_id, performed_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [T, docId, versionId, npTxnId[meta.txn],
          npStageId[meta.from], npStageId[meta.to], performer,
          comment, npEsignId, approvalCodeId, iso(performedAt)]));

        // Mirror notification engine: email recipients per step.
        const mailMeta = npFwdEmail[step];
        const recips = mailMeta.recipientRoles
          .flatMap((rs) => (usersByRole[rs] ?? []))
          .filter((u, idx, arr) => arr.findIndex((x) => x.id === u.id) === idx)
          .filter((u) => u.id !== performer);
        const subject = `[${docNumber}] ${title} ${mailMeta.subject}`;
        const ctx = JSON.stringify({
          document_number: docNumber, title, from_stage: meta.from, to_stage: meta.to,
        });
        for (const r of recips) {
          (await tx.run(`INSERT INTO email_log
               (tenant_id, event_type, document_id, recipient_user_id,
                recipient_name_snapshot, recipient_email_snapshot,
                subject, body_html, outbox_file_path, context_json, status, error, sent_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, "stage_transition_forward", docId, r.id,
            r.name ?? r.email, r.email,
            subject, `<p>${title} (${docNumber}) ${mailMeta.subject}.</p>`,
            null, ctx, "sent", null, iso(performedAt)]));
        }
      }
    }

    // Bump NP OT sequence counter + NP approval code template counter past seeded set.
    (await tx.run("UPDATE object_types SET sequence_counter = ? WHERE id = ?", [npDocDefs.length, OT_NP]));
    (await tx.run("UPDATE approval_code_templates SET sequence_counter = ? WHERE id = ?", [npCodeSeq, TPL_NP]));

    logger.info({ tenant: "wockhardt", npDocs: npDocDefs.length, npApprovalCodes: npCodeSeq },
      "seedWockhardt: NP Medical workflow seeded");

    // -----------------------------------------------------------------------
    // 8. SKU master data (per brand, exact codes per spec). Cleared in the
    //    teardown above; brand-scoped picklist for promotional-material docs.
    // -----------------------------------------------------------------------
    // [brand, code, label, strength, dosage_form, pack_size]
    const skuDefs: Array<[string, string, string, string, string, string]> = [
      ["Zaynich", "ZAY-1G-INJ", "Zaynich 1g Injection", "1 g", "Powder for injection", "1 vial"],
      ["Zaynich", "ZAY-500MG-INJ", "Zaynich 500mg Injection", "500 mg", "Powder for injection", "1 vial"],
      ["Miqnaf", "MIQ-400MG-TAB", "Miqnaf 400mg Tablet", "400 mg", "Tablet", "10 tablets"],
      ["Odrate", "ODR-1G-INJ", "Odrate 1g Injection", "1 g", "Powder for injection", "1 vial"],
      ["Wosulin", "WOS-10ML-VIAL", "Wosulin 10ml Vial", "100 IU/ml", "Solution for injection", "10 ml vial"],
      ["Wosulin", "WOS-CARTRIDGE", "Wosulin 3ml Cartridge", "100 IU/ml", "Solution for injection", "5 x 3 ml cartridges"],
      ["Glaritus", "GLA-PEN", "Glaritus Disposable Pen", "100 IU/ml", "Solution for injection (pen)", "5 x 3 ml pens"],
      ["Glaritus", "GLA-CARTRIDGE", "Glaritus 3ml Cartridge", "100 IU/ml", "Solution for injection", "5 x 3 ml cartridges"],
      ["Wepox", "WEP-4000IU", "Wepox 4000 IU Injection", "4000 IU", "Solution for injection (PFS)", "1 prefilled syringe"],
      ["Wepox", "WEP-10000IU", "Wepox 10000 IU Injection", "10000 IU", "Solution for injection (PFS)", "1 prefilled syringe"],
      ["Biovac-B", "BIOVAC-ADULT", "Biovac-B Adult", "20 mcg/ml", "Suspension for injection", "1 vial"],
      ["Biovac-B", "BIOVAC-PAED", "Biovac-B Paediatric", "10 mcg/0.5ml", "Suspension for injection", "1 vial"],
    ];
    const skuIdByCode: Record<string, number> = {};
    for (const [brand, code, label, strength, form, pack] of skuDefs) {
      const r = (await tx.run("INSERT INTO skus (tenant_id, brand_id, code, label, strength, dosage_form, pack_size, is_active) VALUES (?,?,?,?,?,?,?,1)", [T, brandId[brand], code, label, strength, form, pack]));
      skuIdByCode[code] = Number(r.lastInsertRowid);
    }

    // -----------------------------------------------------------------------
    // 8b. Backfill existing seeded documents with their brand's default SKU
    //     (Issues 1 & 2). Writes data_json["sku"] on every version AND the
    //     documents.sku_id denorm column — the column the Documents-list SKU
    //     widget reads (the detail page prefers data_json["sku"], falling back
    //     to the column). Mirrors how the API's deriveDenormCols flows the first
    //     selected SKU into documents.sku_id. Foviscu has no SKU → left NULL by
    //     design (its docs correctly show "-"). Idempotent: docs are recreated
    //     fresh each run, so this re-patches them every time.
    // -----------------------------------------------------------------------
    const defaultSkuByBrand: Record<string, string> = {
      Zaynich: "ZAY-1G-INJ",
      Miqnaf: "MIQ-400MG-TAB",
      Odrate: "ODR-1G-INJ",
      Wosulin: "WOS-10ML-VIAL",
      Glaritus: "GLA-PEN",
      Wepox: "WEP-4000IU",
      "Biovac-B": "BIOVAC-ADULT",
    };
    const docsForSku = (await tx.all(`SELECT d.id AS id,
                (SELECT name FROM brands b WHERE b.id = d.brand_id) AS brand_name
           FROM documents d
          WHERE d.tenant_id = ? AND d.object_type_id = ?`, [T, OT])) as Array<{ id: number; brand_name: string | null }>;
    let skuBackfilled = 0;
    for (const d of docsForSku) {
      const code = d.brand_name ? defaultSkuByBrand[d.brand_name] : undefined;
      if (!code) continue;
      const skuId = skuIdByCode[code];
      if (!skuId) continue;
      (await tx.run("UPDATE documents SET sku_id = ? WHERE id = ? AND tenant_id = ?", [skuId, d.id, T]));
      const versions = (await tx.all("SELECT id, data_json FROM document_versions WHERE document_id = ? AND tenant_id = ?", [d.id, T])) as Array<{ id: number; data_json: string }>;
      for (const v of versions) {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(v.data_json || "{}") as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        parsed["sku"] = [skuId];
        (await tx.run("UPDATE document_versions SET data_json = ? WHERE id = ? AND tenant_id = ?", [JSON.stringify(parsed),
          v.id,
          T]));
      }
      skuBackfilled++;
    }
    logger.info({ tenant: "wockhardt", skuBackfilled }, "seedWockhardt: SKU backfill complete (Foviscu skipped — no SKU)");

    // -----------------------------------------------------------------------
    // 9. Country business calendars (15 export markets) + 2026 public holidays.
    //    Mon–Fri work week (Sat/Sun off). NOTE: the SLA calculator does not yet
    //    consume these — that integration is a shared engine change tracked
    //    separately; this seeds the calendar DATA so the admin screen is live.
    // -----------------------------------------------------------------------
    const WORK_WEEK = JSON.stringify({
      mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: false,
    });
    // [country_code, country_name, [[holiday_date, label], ...]]
    const calDefs: Array<[string, string, Array<[string, string]>]> = [
      ["DZA", "Algeria", [["2026-01-01", "New Year's Day"], ["2026-07-05", "Independence Day"], ["2026-11-01", "Revolution Day"]]],
      ["KEN", "Kenya", [["2026-01-01", "New Year's Day"], ["2026-06-01", "Madaraka Day"], ["2026-12-12", "Jamhuri Day"]]],
      ["MYS", "Malaysia", [["2026-01-01", "New Year's Day"], ["2026-08-31", "Merdeka Day"], ["2026-09-16", "Malaysia Day"]]],
      ["MOZ", "Mozambique", [["2026-01-01", "New Year's Day"], ["2026-06-25", "Independence Day"], ["2026-09-25", "Armed Forces Day"]]],
      ["MMR", "Myanmar", [["2026-01-04", "Independence Day"], ["2026-03-27", "Armed Forces Day"], ["2026-07-19", "Martyrs' Day"]]],
      ["NPL", "Nepal", [["2026-01-01", "New Year's Day"], ["2026-05-01", "Labour Day"], ["2026-09-19", "Constitution Day"]]],
      ["NGA", "Nigeria", [["2026-01-01", "New Year's Day"], ["2026-05-29", "Democracy Day"], ["2026-10-01", "Independence Day"]]],
      ["PHL", "Philippines", [["2026-01-01", "New Year's Day"], ["2026-06-12", "Independence Day"], ["2026-11-30", "Bonifacio Day"]]],
      ["RWA", "Rwanda", [["2026-01-01", "New Year's Day"], ["2026-07-01", "Independence Day"], ["2026-07-04", "Liberation Day"]]],
      ["LKA", "Sri Lanka", [["2026-01-01", "New Year's Day"], ["2026-02-04", "Independence Day"], ["2026-05-01", "Labour Day"]]],
      ["TZA", "Tanzania", [["2026-01-01", "New Year's Day"], ["2026-04-26", "Union Day"], ["2026-12-09", "Independence Day"]]],
      ["THA", "Thailand", [["2026-01-01", "New Year's Day"], ["2026-04-06", "Chakri Day"], ["2026-12-05", "King's Birthday"]]],
      ["UGA", "Uganda", [["2026-01-01", "New Year's Day"], ["2026-06-09", "Heroes Day"], ["2026-10-09", "Independence Day"]]],
      ["VNM", "Vietnam", [["2026-01-01", "New Year's Day"], ["2026-04-30", "Reunification Day"], ["2026-09-02", "National Day"]]],
      ["IDN", "Indonesia", [["2026-01-01", "New Year's Day"], ["2026-05-01", "Labour Day"], ["2026-08-17", "Independence Day"]]],
    ];
    for (const [cc, cname, holidays] of calDefs) {
      const calId = (await tx.run("INSERT INTO country_calendars (tenant_id, country_code, country_name, work_week_pattern, alternating_saturday_pattern) VALUES (?,?,?,?,NULL)", [T, cc, cname, WORK_WEEK])).lastInsertRowid as number;
      for (const [date, label] of holidays) {
        (await tx.run("INSERT INTO country_holidays (tenant_id, country_calendar_id, holiday_date, label, is_recurring) VALUES (?,?,?,?,1)", [T, calId, date, label]));
      }
    }

    // -----------------------------------------------------------------------
    // 9b. Divisions: 6 Wockhardt organizational divisions (per spec).
    //     Documents are backfilled with a division by brand; a sample of users
    //     from each functional area is linked to the relevant division.
    // -----------------------------------------------------------------------
    const divisionDefs = [
      ["Biosciences",         "biosciences"],
      ["Biopharma",           "biopharma"],
      ["Speciality",          "speciality"],
      ["Aesthetics",          "aesthetics"],
      ["Wockhardt Research",  "wockhardt-research"],
      ["Respiratory",         "respiratory"],
    ] as const;
    const divisionIdBySlug: Record<string, number> = {};
    for (const [name, slug] of divisionDefs) {
      const r = (await tx.run("INSERT INTO divisions (tenant_id, name, slug, status) VALUES (?,?,?,'active')", [T, name, slug]));
      divisionIdBySlug[slug] = Number(r.lastInsertRowid);
    }

    // Brand → division map (per spec).
    const brandToDivisionSlug: Record<string, string> = {
      Zaynich:     "biopharma",
      Miqnaf:      "speciality",
      Odrate:      "biopharma",
      Wosulin:     "biopharma",
      Glaritus:    "biopharma",
      Wepox:       "biosciences",
      "Biovac-B":  "biosciences",
      Foviscu:     "speciality",
    };

    // Backfill documents.division_id for every seeded Wockhardt document.
    const wDocs = (await tx.all(`SELECT d.id AS id,
                (SELECT name FROM brands b WHERE b.id = d.brand_id) AS brand_name
           FROM documents d
          WHERE d.tenant_id = ?`, [T])) as Array<{ id: number; brand_name: string | null }>;
    for (const d of wDocs) {
      const divSlug = d.brand_name ? brandToDivisionSlug[d.brand_name] : undefined;
      if (!divSlug) continue;
      const divId = divisionIdBySlug[divSlug];
      if (!divId) continue;
      (await tx.run("UPDATE documents SET division_id = ? WHERE id = ? AND tenant_id = ?", [divId, d.id, T]));
    }

    // Assign a representative set of users to divisions (multi-select).
    // Medical users → Biopharma; Regulatory → Speciality; Brand Mgr → Biopharma;
    // Designer → Biosciences; Admin → Biopharma + Research; Author → Biosciences.
    const userDivMap: Array<[string, string[]]> = [
      ["admin@wockhardt.com",       ["biopharma", "wockhardt-research"]],
      ["medical@wockhardt.com",     ["biopharma"]],
      ["suresh.rao@wockhardt.com",  ["biopharma"]],
      ["regulatory@wockhardt.com",  ["speciality"]],
      ["neha.gupta@wockhardt.com",  ["speciality"]],
      ["brand@wockhardt.com",       ["biopharma"]],
      ["priya.sharma@wockhardt.com",["biopharma"]],
      ["designer@wockhardt.com",    ["biosciences"]],
      ["arjun.mehta@wockhardt.com", ["biosciences"]],
      ["author@wockhardt.com",      ["biosciences"]],
    ];
    for (const [email, divSlugs] of userDivMap) {
      const user = (await tx.get("SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND tenant_id = ?", [email, T])) as { id: number } | undefined;
      if (!user) continue;
      for (const slug of divSlugs) {
        const divId = divisionIdBySlug[slug];
        if (!divId) continue;
        (await tx.run("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES (?,?,?) ON CONFLICT DO NOTHING", [T, user.id, divId]));
      }
    }
    logger.info({ tenant: "wockhardt", divisions: Object.keys(divisionIdBySlug).length }, "seedWockhardt: divisions seeded");

    // -----------------------------------------------------------------------
    // 9c. Methods of Delivery — 8 channels. All active. Backfill every Wockhardt
    //     document with "face-to-face" plus a secondary channel by brand.
    // -----------------------------------------------------------------------
    const methodDefs: Array<[string, string]> = [
      ["Face-to-Face", "face-to-face"],
      ["Email", "email"],
      ["TV", "tv"],
      ["Radio", "radio"],
      ["Print", "print"],
      ["Mobile", "mobile"],
      ["Website", "website"],
      ["Events & Exhibits", "events-exhibits"],
    ];
    const methodIdBySlug: Record<string, number> = {};
    for (const [name, slug] of methodDefs) {
      const r = (await tx.run("INSERT INTO methods_of_delivery (tenant_id, name, slug, status) VALUES (?,?,?,'active')", [T, name, slug]));
      methodIdBySlug[slug] = Number(r.lastInsertRowid);
    }
    // Secondary channel map: brand → additional method slug
    const brandToSecondaryMethod: Record<string, string> = {
      "Zaynich":   "email",
      "Miqnaf":    "mobile",
      "Odrate":    "print",
      "Wosulin":   "website",
      "Glaritus":  "mobile",
      "Wepox":     "email",
      "Biovac-B":  "events-exhibits",
      "Foviscu":   "website",
    };
    const wockDocs2 = (await tx.all("SELECT id, brand_id FROM documents WHERE tenant_id = ?", [T])) as { id: number; brand_id: number | null }[];
    const brandNameById2 = new Map<number, string>();
    const brandRows2 = (await tx.all("SELECT id, name FROM brands WHERE tenant_id = ?", [T])) as { id: number; name: string }[];
    for (const b of brandRows2) brandNameById2.set(b.id, b.name);

    const ffId = methodIdBySlug["face-to-face"];
    for (const doc of wockDocs2) {
      // Primary: face-to-face on every doc
      (await tx.run("INSERT INTO document_methods_of_delivery (tenant_id, document_id, method_id) VALUES (?,?,?) ON CONFLICT DO NOTHING", [T, doc.id, ffId]));
      // Secondary: brand-matched channel
      const bname = doc.brand_id != null ? (brandNameById2.get(doc.brand_id) ?? null) : null;
      if (bname) {
        const secondarySlug = brandToSecondaryMethod[bname];
        if (secondarySlug && secondarySlug !== "face-to-face") {
          const secId = methodIdBySlug[secondarySlug];
          if (secId) {
            (await tx.run("INSERT INTO document_methods_of_delivery (tenant_id, document_id, method_id) VALUES (?,?,?) ON CONFLICT DO NOTHING", [T, doc.id, secId]));
          }
        }
      }
    }
    logger.info({ tenant: "wockhardt", methods: methodDefs.length }, "seedWockhardt: methods of delivery seeded");

    // -----------------------------------------------------------------------
    // 8c. Languages reference data — 11 languages for Wockhardt.
    //     English is "common" (shown regardless of country selection).
    //     All Indian regional languages are "country-specific" (countries=["IN"]).
    //     Slugs are used as field values in documents' languages_json.
    // -----------------------------------------------------------------------
    // [slug, name, country_association, countries_json, sort_order]
    const langDefs: Array<[string, string, string, string | null, number]> = [
      ["english",   "English",   "common",           null,           1],
      ["hindi",     "Hindi",     "country-specific",  '["IN"]',       2],
      ["tamil",     "Tamil",     "country-specific",  '["IN"]',       3],
      ["telugu",    "Telugu",    "country-specific",  '["IN"]',       4],
      ["kannada",   "Kannada",   "country-specific",  '["IN"]',       5],
      ["malayalam", "Malayalam", "country-specific",  '["IN"]',       6],
      ["marathi",   "Marathi",   "country-specific",  '["IN"]',       7],
      ["bengali",   "Bengali",   "country-specific",  '["IN"]',       8],
      ["gujarati",  "Gujarati",  "country-specific",  '["IN"]',       9],
      ["punjabi",   "Punjabi",   "country-specific",  '["IN"]',      10],
      ["odia",      "Odia",      "country-specific",  '["IN"]',      11],
    ];
    for (const [slug, name, assoc, countriesJson, sortOrder] of langDefs) {
      (await tx.run("INSERT INTO languages (tenant_id, slug, name, country_association, countries_json, status, sort_order) VALUES (?,?,?,?,?,'active',?)", [T, slug, name, assoc, countriesJson, sortOrder]));
    }
    logger.info({ tenant: "wockhardt", languages: langDefs.length }, "seedWockhardt: languages seeded");

    // -----------------------------------------------------------------------
    // 10. Product Information (PI) documents: 7 brands × 5 countries, each with
    //     7 normalized pi_sections. Foviscu intentionally excluded per spec.
    //     IND-market section ids are captured for claim → PI-section linkage.
    // -----------------------------------------------------------------------
    const piBrands = ["Zaynich", "Odrate", "Miqnaf", "Wosulin", "Glaritus", "Wepox", "Biovac-B"];
    const piCountries: Array<[string, string]> = [
      ["IND", "India"], ["KEN", "Kenya"], ["NGA", "Nigeria"],
      ["PHL", "Philippines"], ["VNM", "Vietnam"],
    ];
    // [section_code, section_name]
    const piSectionDefs: Array<[string, string]> = [
      ["IND", "Indications"],
      ["DOS", "Dosage & Administration"],
      ["CON", "Contraindications"],
      ["WAR", "Warnings & Precautions"],
      ["ADV", "Adverse Events"],
      ["CLIN", "Clinical Studies"],
      ["STOR", "Storage Information"],
    ];
    const piSectionContent = (brand: string, inn: string, code: string, country: string): string => {
      switch (code) {
        case "IND": return `${brand} (${inn}) is indicated as per the approved ${country} prescribing information.`;
        case "DOS": return `Refer to the ${country} label for ${brand} dosage and administration. Dose is individualised by the prescriber.`;
        case "CON": return `${brand} is contraindicated in patients with known hypersensitivity to ${inn} or any excipient.`;
        case "WAR": return `Appropriate clinical monitoring is advised during ${brand} therapy; see full ${country} prescribing information.`;
        case "ADV": return `Adverse events reported with ${brand} are consistent with the known safety profile of ${inn}.`;
        case "CLIN": return `Clinical studies support the efficacy and safety of ${brand} (${inn}) in its approved indication.`;
        case "STOR": return `Store ${brand} as directed on the ${country} approved packaging. Do not use after the expiry date.`;
        default: return `${brand} prescribing information.`;
      }
    };
    const piSectionId: Record<string, number> = {}; // key `${brand}|${cc}|${section_code}`
    const piEffective = iso(daysAgo(120));
    for (const brand of piBrands) {
      const inn = molInn[brand];
      for (const [cc, cname] of piCountries) {
        const piId = (await tx.run("INSERT INTO pi_documents (tenant_id, brand_id, country_code, version, effective_date, status) VALUES (?,?,?,?,?,?)", [T, brandId[brand], cc, "1.0", piEffective, "active"])).lastInsertRowid as number;
        let ord = 0;
        for (const [scode, sname] of piSectionDefs) {
          const sid = (await tx.run("INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, section_code, content, ordinal) VALUES (?,?,?,?,?,?)", [T, piId, sname, scode, piSectionContent(brand, inn, scode, cname), ord++]))
            .lastInsertRowid as number;
          piSectionId[`${brand}|${cc}|${scode}`] = sid;
        }
      }
    }

    // -----------------------------------------------------------------------
    // 11. Claims Library — >=5 approved claims per brand (all 8), each with an
    //     approval audit row, linked to the brand's India-market PI section,
    //     plus a fair-balance efficacy<->safety pairing per brand.
    // -----------------------------------------------------------------------
    const claimApprovedAt = iso(daysAgo(30));
    const claimExpiry = iso(daysAgo(30) + 24 * 30 * 86_400_000);
    const claimCreator = userId["medical@wockhardt.com"];
    const claimApprover = userId["admin@wockhardt.com"];
    const approverRow = (await tx.get("SELECT name, email FROM users WHERE id = ?", [claimApprover])) as { name: string; email: string };
    // claim_type → PI section_code for linkage
    const claimSection: Record<string, string> = {
      efficacy: "CLIN", safety: "WAR", dosage: "DOS",
      administration: "DOS", clinical_evidence: "CLIN", differentiator: "IND",
    };
    // [claim_type, claim_text] — 6 per brand (efficacy, safety, dosage,
    // administration, clinical_evidence, differentiator).
    const claimLib: Record<string, Array<[string, string]>> = {
      Zaynich: [
        ["efficacy", "Zaynich achieves high clinical cure rates in complicated Gram-negative infections, including carbapenem-resistant Enterobacterales."],
        ["safety", "Zaynich has a well-characterised safety profile consistent with the cephalosporin/BLI class."],
        ["dosage", "The recommended Zaynich dose is administered every 8 hours by intravenous infusion."],
        ["administration", "Zaynich is reconstituted and administered as a 1-hour intravenous infusion."],
        ["clinical_evidence", "Phase 3 studies support Zaynich efficacy against multidrug-resistant Gram-negative pathogens."],
        ["differentiator", "Zaynich's zidebactam component restores activity against many resistant Gram-negative strains."],
      ],
      Foviscu: [
        ["efficacy", "Foviscu delivers high cure rates in community-acquired bacterial pneumonia."],
        ["safety", "Foviscu has a favourable tolerability profile with a short treatment course."],
        ["dosage", "Foviscu is administered once daily for three days."],
        ["administration", "Foviscu may be taken with or without food."],
        ["clinical_evidence", "Phase 3 data support Foviscu efficacy against macrolide-resistant respiratory strains."],
        ["differentiator", "Foviscu offers a three-day, once-daily macrolide regimen."],
      ],
      Odrate: [
        ["efficacy", "Odrate provides effective coverage against common respiratory and skin pathogens."],
        ["safety", "Odrate is generally well tolerated, with gastrointestinal events most commonly reported."],
        ["dosage", "Odrate is dosed twice daily with food for optimal absorption."],
        ["administration", "Administer Odrate after meals to enhance bioavailability."],
        ["clinical_evidence", "Clinical trials demonstrate Odrate non-inferiority to comparator cephalosporins."],
        ["differentiator", "Odrate offers broad oral cephalosporin coverage with twice-daily convenience."],
      ],
      Miqnaf: [
        ["efficacy", "Miqnaf improves lung function and asthma control versus ICS monotherapy."],
        ["safety", "Miqnaf's inhaled delivery minimises systemic corticosteroid exposure."],
        ["dosage", "Miqnaf is administered as two inhalations twice daily."],
        ["administration", "Patients should rinse the mouth after each Miqnaf inhalation."],
        ["clinical_evidence", "Pivotal trials confirm sustained symptom control with Miqnaf over 12 weeks."],
        ["differentiator", "Miqnaf combines an ICS and a fast-onset LABA in a single inhaler."],
      ],
      Wosulin: [
        ["efficacy", "Wosulin provides effective glycaemic control in patients with diabetes mellitus."],
        ["safety", "Hypoglycaemia is the most common adverse effect; dose individualisation is advised."],
        ["dosage", "Wosulin dosage is individualised based on patient blood glucose monitoring."],
        ["administration", "Wosulin is administered by subcutaneous injection approximately 30 minutes before meals."],
        ["clinical_evidence", "Wosulin demonstrates bioequivalence to reference human insulin."],
        ["differentiator", "Wosulin offers reliable human insulin therapy across multiple presentations."],
      ],
      Glaritus: [
        ["efficacy", "Glaritus provides 24-hour basal glycaemic control with once-daily dosing."],
        ["safety", "Glaritus is associated with a lower risk of nocturnal hypoglycaemia versus NPH insulin."],
        ["dosage", "Glaritus is titrated to fasting plasma glucose targets."],
        ["administration", "Glaritus is administered subcutaneously once daily at the same time each day."],
        ["clinical_evidence", "Clinical studies confirm Glaritus efficacy as a long-acting basal insulin."],
        ["differentiator", "Glaritus delivers a flat, peakless 24-hour insulin profile."],
      ],
      Wepox: [
        ["efficacy", "Wepox effectively raises haemoglobin in anaemia associated with chronic kidney disease."],
        ["safety", "Blood pressure should be monitored during Wepox therapy."],
        ["dosage", "Wepox dosing is titrated to the target haemoglobin level."],
        ["administration", "Wepox may be administered by subcutaneous or intravenous route."],
        ["clinical_evidence", "Trials demonstrate Wepox efficacy in reducing red-blood-cell transfusion requirements."],
        ["differentiator", "Wepox offers flexible dosing across CKD and oncology-related anaemia."],
      ],
      "Biovac-B": [
        ["efficacy", "Biovac-B induces protective anti-HBs antibody levels in over 95% of healthy recipients."],
        ["safety", "Biovac-B is well tolerated; injection-site reactions are the most common events."],
        ["dosage", "Biovac-B is administered as a three-dose schedule at 0, 1 and 6 months."],
        ["administration", "Biovac-B is given by intramuscular injection in the deltoid region."],
        ["clinical_evidence", "Seroprotection studies confirm a durable immune response after Biovac-B vaccination."],
        ["differentiator", "Biovac-B provides recombinant hepatitis B protection in adult and paediatric presentations."],
      ],
    };
    for (const brand of Object.keys(claimLib)) {
      const bId = brandId[brand];
      const mId = brandMolId[brand];
      let effClaimId: number | null = null;
      let safClaimId: number | null = null;
      for (const [ctype, text] of claimLib[brand]) {
        const claimId = (await tx.run(`INSERT INTO claims
               (tenant_id, claim_text, claim_type, brand_id, molecule_id,
                approval_status, approved_at, approved_by, expires_at, version,
                created_by, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [T, text, ctype, bId, mId,
            "approved", claimApprovedAt, claimApprover, claimExpiry, 1,
            claimCreator, claimApprovedAt, claimApprovedAt])).lastInsertRowid as number;

        // Immutable approval audit row (mirrors the e-signature snapshot shape).
        (await tx.run(`INSERT INTO claim_approvals
             (tenant_id, claim_id, approver_user_id, approver_name_snapshot,
              approver_email_snapshot, intent, comment, password_verified,
              ip_address, user_agent, acted_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [T, claimId, claimApprover, approverRow.name, approverRow.email,
          "approve", "Approved during content library setup.", 1,
          "10.0.0.10", "Sciagen CMS Seed/1.0", claimApprovedAt]));

        // Link to the brand's India-market PI section (Foviscu has no PI doc).
        const sid = piSectionId[`${brand}|IND|${claimSection[ctype]}`];
        if (sid) {
          (await tx.run("INSERT INTO claim_pi_sections (tenant_id, claim_id, pi_section_id, page_reference) VALUES (?,?,?,?)", [T, claimId, sid, `${brand} PI — ${claimSection[ctype]}`]));
        }

        if (ctype === "efficacy") effClaimId = claimId;
        if (ctype === "safety") safClaimId = claimId;
      }
      // Fair-balance pairing: efficacy claim must be presented with its safety claim.
      if (effClaimId && safClaimId) {
        (await tx.run("INSERT INTO claim_pairings (tenant_id, efficacy_claim_id, safety_claim_id, pairing_reason) VALUES (?,?,?,?)", [T, effClaimId, safClaimId,
          "Fair balance: efficacy claims must be presented with corresponding safety information."]));
      }
    }

    // Backfill document-scoped claim_pi_sections rows (migration 052).
    // For every Wockhardt document with a brand, link the brand's PI-section-backed
    // claims to that document so the Where Used tab shows PI evidence per document.
    (await tx.run(`INSERT INTO claim_pi_sections
         (tenant_id, claim_id, pi_section_id, document_id, page_reference, created_at)
       SELECT cps.tenant_id, cps.claim_id, cps.pi_section_id, d.id, cps.page_reference, cps.created_at
         FROM claim_pi_sections cps
         JOIN pi_sections ps  ON ps.id  = cps.pi_section_id
         JOIN pi_documents pid ON pid.id = ps.pi_document_id
         JOIN documents d      ON d.brand_id = pid.brand_id AND d.tenant_id = cps.tenant_id
        WHERE cps.document_id IS NULL
          AND cps.tenant_id = ?
       ON CONFLICT DO NOTHING`, [T]));

    // Bump OT sequence counter + template counter past the seeded set.
    (await tx.run("UPDATE object_types SET sequence_counter = ? WHERE id = ?", [docDefs.length, OT]));
    (await tx.run("UPDATE approval_code_templates SET sequence_counter = ? WHERE id = ?", [codeSeq, TPL]));
  });

  logger.info({ tenant: "wockhardt" }, "seedWockhardt complete (10 demo documents)");
}

/**
 * Restore Non-Promotional Medical Approval stage flags to the Replit-canonical
 * confirmation contract, without a destructive re-seed:
 *   np-draft               — no flags
 *   np-medical-lead-review — no CODE / no stage ESIGN (assign only on entry)
 *   np-regulatory-approval — REG only (eSign only on txn into Approved)
 *   np-approved            — CODE + watermark, no owner, no stage ESIGN
 *
 * Also supersedes active approval codes on NP documents that are not currently
 * on the Approved stage (those codes were issued early because CODE was
 * wrongly set on intermediate stages).
 */
async function repairNpWorkflowStageFlags(db: Db, tenantId: number): Promise<void> {
  const lc = (await db.get(
    "SELECT id FROM lifecycles WHERE tenant_id = ? AND slug = ?",
    [tenantId, "wockhardt-np-medical"],
  )) as { id: number } | undefined;
  if (!lc) return;

  const stages = (await db.all(
    `SELECT id, slug, requires_esignature, is_medical_review, is_legal_review,
            is_regulatory_review, issues_approval_code, applies_watermark, owner_role_id
       FROM stages WHERE tenant_id = ? AND lifecycle_id = ?`,
    [tenantId, lc.id],
  )) as Array<{
    id: number; slug: string;
    requires_esignature: number; is_medical_review: number; is_legal_review: number;
    is_regulatory_review: number; issues_approval_code: number; applies_watermark: number;
    owner_role_id: number | null;
  }>;
  if (stages.length === 0) return;

  const want: Record<string, {
    requires_esignature: number; is_medical_review: number; is_legal_review: number;
    is_regulatory_review: number; issues_approval_code: number; applies_watermark: number;
    clearOwner: boolean;
  }> = {
    "np-draft":               { requires_esignature: 0, is_medical_review: 0, is_legal_review: 0, is_regulatory_review: 0, issues_approval_code: 0, applies_watermark: 0, clearOwner: false },
    "np-medical-lead-review": { requires_esignature: 0, is_medical_review: 0, is_legal_review: 0, is_regulatory_review: 0, issues_approval_code: 0, applies_watermark: 0, clearOwner: false },
    "np-regulatory-approval": { requires_esignature: 0, is_medical_review: 0, is_legal_review: 0, is_regulatory_review: 1, issues_approval_code: 0, applies_watermark: 0, clearOwner: false },
    "np-approved":            { requires_esignature: 0, is_medical_review: 0, is_legal_review: 0, is_regulatory_review: 0, issues_approval_code: 1, applies_watermark: 1, clearOwner: true },
  };

  let repaired = 0;
  for (const s of stages) {
    const w = want[s.slug];
    if (!w) continue;
    const ownerWrong = w.clearOwner && s.owner_role_id != null;
    const flagsWrong =
      Number(s.requires_esignature) !== w.requires_esignature ||
      Number(s.is_medical_review) !== w.is_medical_review ||
      Number(s.is_legal_review) !== w.is_legal_review ||
      Number(s.is_regulatory_review) !== w.is_regulatory_review ||
      Number(s.issues_approval_code) !== w.issues_approval_code ||
      Number(s.applies_watermark) !== w.applies_watermark;
    if (!flagsWrong && !ownerWrong) continue;

    await db.run(
      `UPDATE stages SET
         requires_esignature = ?, esign_meaning_required = ?,
         is_medical_review = ?, is_legal_review = ?, is_regulatory_review = ?,
         issues_approval_code = ?, applies_watermark = ?,
         owner_role_id = CASE WHEN ? = 1 THEN NULL ELSE owner_role_id END
       WHERE id = ? AND tenant_id = ?`,
      [
        w.requires_esignature, w.requires_esignature,
        w.is_medical_review, w.is_legal_review, w.is_regulatory_review,
        w.issues_approval_code, w.applies_watermark,
        w.clearOwner ? 1 : 0,
        s.id, tenantId,
      ],
    );
    repaired++;
  }

  // Supersede codes issued while a document was still on a non-Approved NP stage.
  const superseded = await db.run(
    `UPDATE approval_codes ac
        SET status = 'superseded',
            superseded_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
      WHERE ac.tenant_id = ?
        AND ac.status = 'active'
        AND EXISTS (
          SELECT 1 FROM documents d
          JOIN stages s ON s.id = d.current_stage_id
          JOIN lifecycles l ON l.id = d.lifecycle_id
          WHERE d.id = ac.document_id
            AND d.tenant_id = ?
            AND l.slug = 'wockhardt-np-medical'
            AND s.slug <> 'np-approved'
        )`,
    [tenantId, tenantId],
  );

  if (repaired > 0 || (superseded.changes ?? 0) > 0) {
    logger.info(
      { tenant: "wockhardt", stagesRepaired: repaired, codesSuperseded: superseded.changes ?? 0 },
      "seedWockhardt: repaired NP workflow confirmation flags",
    );
  }
}

/**
 * Ensure Non-Promotional "Language" uses language_picker (options from the
 * tenant languages table / countries_json), not a hardcoded single_select.
 * Safe to run every boot; no document teardown.
 */
async function repairNpLanguagePicker(db: Db, tenantId: number): Promise<void> {
  const row = (await db.get(
    `SELECT fd.id, fd.field_type, fd.config_json
       FROM field_definitions fd
       JOIN object_types ot ON ot.id = fd.object_type_id
      WHERE fd.tenant_id = ?
        AND ot.slug = 'non-promotional-material'
        AND fd.slug = 'np-language'`,
    [tenantId],
  )) as { id: number; field_type: string; config_json: string | null } | undefined;
  if (!row) return;
  if (row.field_type === "language_picker" && (row.config_json === "{}" || row.config_json == null)) return;

  await db.run(
    `UPDATE field_definitions
        SET field_type = 'language_picker', config_json = '{}', name = 'Language'
      WHERE id = ? AND tenant_id = ?`,
    [row.id, tenantId],
  );
  logger.info(
    { tenant: "wockhardt", fieldId: row.id, fromType: row.field_type },
    "seedWockhardt: repaired NP Language to language_picker",
  );
}
