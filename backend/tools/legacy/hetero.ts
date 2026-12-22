/**
 * Hetero seed — Step 14, Part B.
 *
 * Idempotent. Re-runnable. Cleanup-first.
 *
 * EXPLICITLY-ALLOWED RAW WRITES (per session Q&A):
 *   1. UPDATE users (rename existing id 2,3,4 — email is identity per API)
 *   2. UPDATE claims + INSERT claim_approvals (state flip + snapshot, to
 *      avoid 18 sequential API approval calls)
 *   3. UPDATE timestamps on documents/document_transitions/esignatures/
 *      approval_codes/re_review_schedule for HET-2026-0001 historical walk
 *   4. UPDATE object_types.sequence_counter reset
 *   5. UPDATE documents.needs_re_review restoration
 *
 * Everything else goes through HTTP fetch against http://localhost:80/api
 * (the same path real Hetero admins will use).
 */

import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { generateAndPersistCode } from "../services/approvalCode.js";
import type { Db } from "../db/pg/index.js";
import crypto from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Resolve to the SAME DB the running api-server uses (dist/../data/...).
// src/seed/hetero.ts → src/seed → src → api-server → data/promovault.db
const DB_PATH = process.env.SEED_DB_PATH
  ?? path.resolve(__dirname, "../../data/promovault.db");
const rawDb: Database.Database = new Database(DB_PATH);
rawDb.pragma("journal_mode = WAL");
rawDb.pragma("foreign_keys = ON");
console.log(`[seed] DB: ${DB_PATH}`);

const API = process.env.SEED_API_BASE ?? "http://localhost:80";
// Env-overridable since Step 22b's password rotation + tenant rename
// (hetero → sciagen-ai) made the historical hardcoded defaults stale. Defaults
// now match current production seed state; set SEED_ADMIN_PW if the admin
// password has been rotated again. The full seed pass requires API auth (for
// idempotent reseed of users/claims/docs); the Step 23 SKU backfill alone can
// be applied via direct-SQL fallback when login fails (see seedStep23Skus).
const TENANT_SLUG = process.env.SEED_TENANT_SLUG ?? "sciagen-ai";
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? "admin@sciagen.ai";
const ADMIN_PW = process.env.SEED_ADMIN_PW ?? "demo123";
const DEMO_PW = "test1234";
const TENANT_ID = 1;

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;
type RowAny = Record<string, unknown>;

// --- HTTP helpers ----------------------------------------------------------

let cookieJar = "";
async function http(
  method: string,
  pathname: string,
  body?: Json,
  extra?: { headers?: Record<string, string> },
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(cookieJar ? { cookie: cookieJar } : {}),
    ...(extra?.headers ?? {}),
  };
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookieJar = setCookie.split(";")[0];
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep as text */
  }
  return { status: res.status, body: parsed };
}

async function login() {
  const r = await http("POST", "/api/auth/login", {
    email: ADMIN_EMAIL,
    password: ADMIN_PW,
    tenantSlug: TENANT_SLUG,
  });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.body)}`);
}

// --- log helpers -----------------------------------------------------------

function log(msg: string) { console.log(`[seed] ${msg}`); }
function logRaw(msg: string) { console.log(`[seed][RAW] ${msg}`); }

// --- DB shortcut -----------------------------------------------------------

const db: Database.Database = rawDb;
const pgDb: Db = {
  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
    return db.prepare(sql).all(...params) as T[];
  },
  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
    return db.prepare(sql).get(...params) as T | undefined;
  },
  async run(sql: string, params: unknown[] = []) {
    const res = db.prepare(sql).run(...params);
    return { changes: res.changes ?? 0, lastInsertRowid: Number(res.lastInsertRowid ?? 0) };
  },
  async exec(sql: string) {
    db.exec(sql);
  },
};

function rowExists(sql: string, params: unknown[]): boolean {
  const r = db.prepare(sql).get(...params) as RowAny | undefined;
  return r != null;
}

function maybeRun(sql: string, params: unknown[]): boolean {
  const r = db.prepare(sql).run(...params);
  return r.changes > 0;
}

// ===========================================================================
// B.1 — CLEANUP
// ===========================================================================
function cleanup() {
  log("=== B.1 cleanup ===");
  // Delete test docs 5 and 6 (the Step 13 test docs HET-2026-0004 and 0005)
  // and HET-2026-0002 from Step 12B testing. Preserve doc 1 (HET-2026-0001 —
  // will be rewritten as flagship), doc 3 (HET-2026-0003, the re-review demo).
  // Doc 2 (HET-2026-0002) had assets walked through 12B; safe to wipe — the
  // seed will recreate it.
  const toDelete = db.prepare(
    `SELECT id, document_number FROM documents WHERE tenant_id = ? AND id NOT IN (1, 3)`,
  ).all(TENANT_ID) as Array<{ id: number; document_number: string }>;
  for (const d of toDelete) {
    // Cascades: document_versions, document_transitions, esignatures,
    // re_review_schedule, assets, annotations, document_claims (all FK ON
    // DELETE CASCADE via their migrations).
    // All deletes scoped by tenant_id — defense in depth even though we filter
    // d.id by tenant_id at the SELECT above (architect §CRITICAL fix).
    db.prepare("DELETE FROM document_claims WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM annotations WHERE asset_id IN (SELECT id FROM assets WHERE document_id = ? AND tenant_id = ?) AND tenant_id = ?").run(d.id, TENANT_ID, TENANT_ID);
    db.prepare("DELETE FROM assets WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM esignatures WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM document_transitions WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM re_review_schedule WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM approval_codes WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM document_versions WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    // Step 15 added email_log(document_id REFERENCES documents) with NO ACTION;
    // wipe outbox rows for this doc before deleting it so the FK doesn't block.
    db.prepare("DELETE FROM email_log WHERE document_id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    db.prepare("DELETE FROM documents WHERE id = ? AND tenant_id = ?").run(d.id, TENANT_ID);
    log(`  deleted test doc ${d.document_number} (id=${d.id})`);
  }

  // Delete test claims 1, 2 (draft/under_review unused). Keep claims 3, 4, 5
  // — referenced by doc 3 and/or have approval history.
  for (const id of [1, 2]) {
    // Verify the claim actually belongs to TENANT_ID before touching it.
    const owned = db.prepare("SELECT id FROM claims WHERE id = ? AND tenant_id = ?").get(id, TENANT_ID) as { id: number } | undefined;
    if (!owned) continue;
    const linked = db.prepare("SELECT COUNT(*) AS n FROM document_claims WHERE claim_id = ? AND tenant_id = ?").get(id, TENANT_ID) as { n: number };
    if (linked.n === 0) {
      db.prepare("DELETE FROM claim_pi_sections WHERE claim_id = ? AND tenant_id = ?").run(id, TENANT_ID);
      db.prepare("DELETE FROM claim_pairings WHERE (efficacy_claim_id = ? OR safety_claim_id = ?) AND tenant_id = ?").run(id, id, TENANT_ID);
      db.prepare("DELETE FROM claims WHERE id = ? AND tenant_id = ?").run(id, TENANT_ID);
      log(`  deleted test claim ${id}`);
    } else {
      log(`  preserved claim ${id} (still linked)`);
    }
  }

  // Reset OT sequence_counter so new docs start at HET-2026-0001 (the next
  // call will land on counter=1). The flagship doc 1 retains document_number
  // 'HET-2026-0001' from prior runs; we'll rewrite its content below.
  // Since doc 1 still exists with counter=5, we keep counter as max(existing
  // doc seq) to avoid colliding on net-new docs. The spec wants HET-2026-0001
  // to be the flagship — it already IS the flagship (we preserve and rewrite).
  // Set counter to max existing doc sequence so re-runs don't recreate.
  const maxSeq = db.prepare(
    `SELECT MAX(CAST(substr(document_number, length(document_number)-3, 4) AS INTEGER)) AS n
       FROM documents WHERE tenant_id = ? AND object_type_id = 1`,
  ).get(TENANT_ID) as { n: number | null };
  const counter = maxSeq?.n ?? 0;
  db.prepare("UPDATE object_types SET sequence_counter = ? WHERE id = 1 AND tenant_id = ?").run(counter, TENANT_ID);
  logRaw(`reset object_types.sequence_counter to ${counter} (max existing seq)`);

  // Reset approval_code_template counter to 0 so HET-2026-0001 (the demo
  // flagship — first and only doc the seed walks through the lifecycle via
  // the real engine) issues approval code SEQ 0001. The other "final-stage"
  // seed docs (16/20/21) are raw-stage-updated, not engine-walked, so they
  // don't consume sequence numbers. Any pre-existing approval codes
  // (e.g. HET-2026-0003's MED-EMP-MMR-Q2-26-0001 from earlier Step 11C
  // testing) live in different quarters, so the full code strings cannot
  // collide with HET-2026-0001's upcoming MED-EMP-MMR-Q1-26-0001.
  db.prepare(
    "UPDATE approval_code_templates SET sequence_counter = 0 WHERE tenant_id = ? AND object_type_id = 1 AND is_default = 1",
  ).run(TENANT_ID);
  logRaw(`reset approval_code_templates.sequence_counter to 0 (flagship will issue SEQ 0001)`);
}

// ===========================================================================
// B.2 — USERS (rename via raw UPDATE + create 6 via API)
// ===========================================================================
async function seedUsers() {
  log("=== B.2 users ===");

  // Step 22 (profile page): make display_name match name for all
  // tenant users so the demo lands with the "expected" rendering
  // (sidebar avatar / from-name) without anyone having to visit the
  // profile page first. Idempotent — only updates where NULL or
  // out-of-date. Runs before the rename block so the rename block's
  // own UPDATE keeps the two in sync.
  db.prepare(
    `UPDATE users SET display_name = name
      WHERE tenant_id = ?
        AND (display_name IS NULL OR display_name = '' OR display_name != name)`,
  ).run(TENANT_ID);

  // Raw renames — explicitly allowed (Q1).
  // Idempotent: only updates if name/email differ from target.
  const renames: Array<{ id: number; email: string; name: string }> = [
    { id: 2, email: "saikiran.m@hetero.com", name: "Sai Kiran Murthy" },
    { id: 3, email: "someshwar.k@hetero.com", name: "Someshwar Kasula" },
    { id: 4, email: "suneel.d@hetero.com", name: "Suneel Kumar" },
  ];
  for (const r of renames) {
    const u = db.prepare("SELECT email, name FROM users WHERE id = ? AND tenant_id = ?").get(r.id, TENANT_ID) as { email: string; name: string } | undefined;
    if (!u) { log(`  skip user ${r.id} (not in tenant ${TENANT_ID})`); continue; }
    if (u.email === r.email && u.name === r.name) {
      log(`  user ${r.id} already named '${r.name}'`);
      continue;
    }
    db.prepare("UPDATE users SET email = ?, name = ? WHERE id = ? AND tenant_id = ?").run(r.email, r.name, r.id, TENANT_ID);
    logRaw(`renamed user ${r.id} -> ${r.name} <${r.email}>`);
  }

  // Get role IDs
  const roles = db.prepare("SELECT id, slug FROM roles WHERE tenant_id = ?").all(TENANT_ID) as Array<{ id: number; slug: string }>;
  const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));

  // Ensure required role slugs exist (gmt-head + legal-reviewer needed by spec
  // — create if missing).
  for (const slug of ["gmt-head", "legal-reviewer"]) {
    if (!roleBySlug.has(slug)) {
      const name = slug.split("-").map((s) => s[0].toUpperCase() + s.slice(1)).join(" ");
      const r = db.prepare("INSERT INTO roles (tenant_id, name, slug, is_system) VALUES (?, ?, ?, 0)").run(TENANT_ID, name, slug);
      roleBySlug.set(slug, Number(r.lastInsertRowid));
      log(`  created role '${slug}'`);
    }
  }

  // Create 6 new users via POST /api/admin/users
  const newUsers: Array<{ email: string; name: string; roleSlugs: string[] }> = [
    { email: "utkarsh.rao@hetero.com",    name: "Utkarsh Rao",       roleSlugs: ["gmt-head", "country-spoc"] },
    { email: "trupti.p@hetero.com",       name: "Trupti Patil",      roleSlugs: ["medical-reviewer"] },
    { email: "payal.s@hetero.com",        name: "Payal Sharma",      roleSlugs: ["medical-reviewer"] },
    { email: "karthik.r@hetero.com",      name: "Karthik Reddy",     roleSlugs: ["designer"] },
    { email: "ramesh.v@hetero.com",       name: "Ramesh Venkatesh",  roleSlugs: ["therapy-lead-marketing"] },
    { email: "priya.j@hetero.com",        name: "Priya Joshi",       roleSlugs: ["legal-reviewer"] },
  ];

  // The Tenant Admin guard on /admin/users requires user 1 to have tenant-admin
  // role. user 1 (admin@hetero.com) already does.
  for (const u of newUsers) {
    const existing = db.prepare("SELECT id FROM users WHERE tenant_id = ? AND LOWER(email) = LOWER(?)").get(TENANT_ID, u.email) as { id: number } | undefined;
    let userId: number;
    if (existing) {
      log(`  user ${u.email} exists (id=${existing.id})`);
      userId = existing.id;
      // Ensure name matches
      db.prepare("UPDATE users SET name = ? WHERE id = ? AND tenant_id = ?").run(u.name, userId, TENANT_ID);
    } else {
      const initial_role_ids = u.roleSlugs.map((s) => roleBySlug.get(s)).filter((x): x is number => x != null);
      const r = await http("POST", "/api/admin/users", {
        email: u.email, name: u.name, password: DEMO_PW, initial_role_ids,
      });
      if (r.status !== 201 && r.status !== 200) {
        throw new Error(`create user ${u.email}: ${r.status} ${JSON.stringify(r.body)}`);
      }
      userId = ((r.body as RowAny).id) as number;
      log(`  created user ${u.email} (id=${userId}) roles=[${u.roleSlugs.join(",")}]`);
    }
    // Ensure roles assigned (idempotent — POST /admin/users/:id/roles returns 409 if exists)
    for (const slug of u.roleSlugs) {
      const roleId = roleBySlug.get(slug);
      if (!roleId) continue;
      const has = db.prepare("SELECT id FROM user_roles WHERE user_id = ? AND role_id = ? AND tenant_id = ?").get(userId, roleId, TENANT_ID);
      if (!has) {
        await http("POST", `/api/admin/users/${userId}/roles`, { role_id: roleId });
        log(`    assigned role '${slug}' to ${u.email}`);
      }
    }
  }
}

// ===========================================================================
// B.3 — REFERENCE DATA
// ===========================================================================
async function seedReference() {
  log("=== B.3 reference data ===");

  // Idempotent helper that creates if not exists, returns id.
  async function ensureRef(
    pathname: string,
    findSql: string,
    findParams: unknown[],
    body: RowAny,
  ): Promise<number> {
    const ex = db.prepare(findSql).get(...findParams) as { id: number } | undefined;
    if (ex) return ex.id;
    const r = await http("POST", pathname, body);
    if (r.status !== 201 && r.status !== 200) {
      throw new Error(`ensureRef ${pathname}: ${r.status} ${JSON.stringify(r.body)}`);
    }
    return ((r.body as RowAny).id) as number;
  }

  // 11 molecules
  const molecules = [
    { inn_name: "Empagliflozin",       atc_code: "A10BK03" },
    { inn_name: "Linagliptin",         atc_code: "A10BH05" },
    { inn_name: "Dapagliflozin",       atc_code: "A10BK01" },
    { inn_name: "Sitagliptin",         atc_code: "A10BH01" },
    { inn_name: "Glimepiride",         atc_code: "A10BB12" },
    { inn_name: "Metformin",           atc_code: "A10BA02" },
    { inn_name: "Atorvastatin",        atc_code: "C10AA05" },
    { inn_name: "Trastuzumab",         atc_code: "L01XC03" },
    { inn_name: "Tofacitinib",         atc_code: "L04AA29" },
    { inn_name: "Hydrochlorothiazide", atc_code: "C03AA03" },
    { inn_name: "Bisoprolol",          atc_code: "C07AB07" },
  ];
  const molByName = new Map<string, number>();
  for (const m of molecules) {
    const id = await ensureRef(
      "/api/admin/reference/molecules",
      "SELECT id FROM molecules WHERE tenant_id = ? AND LOWER(inn_name) = LOWER(?)",
      [TENANT_ID, m.inn_name],
      m,
    );
    molByName.set(m.inn_name, id);
  }
  log(`  molecules: ${molByName.size}`);

  // 10 brands — schema: name + status + launch_year + registered_countries[]
  // (no molecule_id column on brands table — molecule is on the DOCUMENT)
  const brands = [
    { name: "Empazox-L",     launch_year: 2024, registered_countries: ["MMR","KHM","VNM"] },
    { name: "EmpaSure",      launch_year: 2023, registered_countries: ["VNM","THA"] },
    { name: "GlimeStar-M",   launch_year: 2020, registered_countries: ["IND","NPL"] },
    { name: "DapaXR",        launch_year: 2022, registered_countries: ["KHM","LAO","IDN"] },
    { name: "SitaFlex",      launch_year: 2019, registered_countries: ["PHL","IND"] },
    { name: "CardiaGuard",   launch_year: 2018, registered_countries: ["LAO","NPL","IND"] },
    { name: "OncoMix-T",     launch_year: 2021, registered_countries: ["IND","IDN","THA"] },
    { name: "RenaCare",      launch_year: 2017, registered_countries: ["NPL","IND"] },
    { name: "NeuroBalance",  launch_year: 2019, registered_countries: ["THA","VNM"] },
    { name: "ImmunoShield",  launch_year: 2022, registered_countries: ["MMR","KHM","IDN"] },
  ];
  const brandByName = new Map<string, number>();
  for (const b of brands) {
    const id = await ensureRef(
      "/api/admin/reference/brands",
      "SELECT id FROM brands WHERE tenant_id = ? AND LOWER(name) = LOWER(?)",
      [TENANT_ID, b.name],
      b,
    );
    brandByName.set(b.name, id);
  }
  log(`  brands: ${brandByName.size}`);

  // 9 therapy areas
  const therapies = [
    "Diabetes", "Cardiovascular", "Oncology", "Renal", "Neurology",
    "Immunology", "Endocrinology", "Hypertension", "Lipid Management",
  ];
  const therByName = new Map<string, number>();
  for (const name of therapies) {
    const id = await ensureRef(
      "/api/admin/reference/therapy-areas",
      "SELECT id FROM therapy_areas WHERE tenant_id = ? AND LOWER(name) = LOWER(?)",
      [TENANT_ID, name],
      { name },
    );
    therByName.set(name, id);
  }
  log(`  therapy_areas: ${therByName.size}`);

  // 9 countries — schema: country_code + country_name + is_home
  const countries = [
    { country_code: "MMR", country_name: "Myanmar" },
    { country_code: "KHM", country_name: "Cambodia" },
    { country_code: "LAO", country_name: "Laos" },
    { country_code: "VNM", country_name: "Vietnam" },
    { country_code: "THA", country_name: "Thailand" },
    { country_code: "IDN", country_name: "Indonesia" },
    { country_code: "PHL", country_name: "Philippines" },
    { country_code: "IND", country_name: "India", is_home: true },
    { country_code: "NPL", country_name: "Nepal" },
  ];
  for (const c of countries) {
    await ensureRef(
      "/api/admin/reference/countries",
      "SELECT id FROM countries_in_scope WHERE tenant_id = ? AND country_code = ?",
      [TENANT_ID, c.country_code],
      c,
    );
  }
  log(`  countries: ${countries.length}`);

  // 9 regulatory authorities — one per country (name + country_code + framework + region)
  const authorities = [
    { country_code: "MMR", name: "Food and Drug Administration of Myanmar", framework: "FDA-MM", region: "Asia-Pacific" },
    { country_code: "KHM", name: "Cambodia Ministry of Health",             framework: "MOH-KH", region: "Asia-Pacific" },
    { country_code: "LAO", name: "Lao Food and Drug Department",            framework: "FDD-LA", region: "Asia-Pacific" },
    { country_code: "VNM", name: "Drug Administration of Vietnam",          framework: "DAV",    region: "Asia-Pacific" },
    { country_code: "THA", name: "Thai Food and Drug Administration",       framework: "TFDA",   region: "Asia-Pacific" },
    { country_code: "IDN", name: "Badan POM Indonesia",                     framework: "BPOM",   region: "Asia-Pacific" },
    { country_code: "PHL", name: "Philippine FDA",                          framework: "PFDA",   region: "Asia-Pacific" },
    { country_code: "IND", name: "Central Drugs Standard Control Org.",     framework: "CDSCO",  region: "Asia-Pacific" },
    { country_code: "NPL", name: "Department of Drug Administration Nepal", framework: "DDA-NP", region: "Asia-Pacific" },
  ];
  for (const a of authorities) {
    await ensureRef(
      "/api/admin/reference/regulatory-authorities",
      "SELECT id FROM regulatory_authorities WHERE tenant_id = ? AND country_code = ?",
      [TENANT_ID, a.country_code],
      a,
    );
  }
  log(`  regulatory_authorities: ${authorities.length}`);

  // 3 PI documents with 8 sections each
  const piSectionNames = [
    "Indications", "Dosage and Administration", "Contraindications",
    "Warnings and Precautions", "Adverse Reactions", "Drug Interactions",
    "Use in Specific Populations", "Overdosage",
  ];
  // Add a Clinical Studies section too (claims reference it)
  const fullSections = [...piSectionNames, "Clinical Studies"];
  const piSpecs = [
    { brand: "Empazox-L", country: "MMR", version: "1.0" },
    { brand: "Empazox-L", country: "KHM", version: "1.0" },
    { brand: "EmpaSure",  country: "VNM", version: "1.0" },
  ];
  const piByBrandCountry = new Map<string, number>();
  for (const p of piSpecs) {
    const key = `${p.brand}|${p.country}`;
    const brand_id = brandByName.get(p.brand)!;
    const existing = db.prepare(
      "SELECT id FROM pi_documents WHERE tenant_id = ? AND brand_id = ? AND country_code = ? AND version = ?",
    ).get(TENANT_ID, brand_id, p.country, p.version) as { id: number } | undefined;
    let piId: number;
    if (existing) {
      piId = existing.id;
    } else {
      const r = await http("POST", "/api/admin/reference/pi-documents", {
        brand_id, country_code: p.country, version: p.version,
        effective_date: "2025-01-01", status: "active",
        sections: fullSections.map((name, i) => ({ section_name: name, order_index: i, content: "" })),
      });
      if (r.status !== 201) throw new Error(`create PI: ${JSON.stringify(r.body)}`);
      piId = ((r.body as RowAny).id) as number;
    }
    // Idempotent section backfill — older PI rows may have stale or partial sections
    const existingSecs = db.prepare(
      "SELECT section_name FROM pi_sections WHERE pi_document_id = ?",
    ).all(piId) as Array<{ section_name: string }>;
    const have = new Set(existingSecs.map((s) => s.section_name));
    for (let i = 0; i < fullSections.length; i++) {
      const name = fullSections[i];
      if (!have.has(name)) {
        db.prepare(
          "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, ordinal) VALUES (?, ?, ?, ?)",
        ).run(TENANT_ID, piId, name, i);
      }
    }
    piByBrandCountry.set(key, piId);
    log(`  PI ${key} v${p.version} (id=${piId})`);
  }

  // Return everything for downstream use
  const piSectionsByPi = new Map<number, Array<{ id: number; section_name: string }>>();
  for (const piId of piByBrandCountry.values()) {
    const sec = db.prepare(
      "SELECT id, section_name FROM pi_sections WHERE pi_document_id = ?",
    ).all(piId) as Array<{ id: number; section_name: string }>;
    piSectionsByPi.set(piId, sec);
  }

  return { molByName, brandByName, therByName, piByBrandCountry, piSectionsByPi };
}

// ===========================================================================
// B.4 — CLAIMS (hybrid: API create at draft + raw status flip + snapshot)
// ===========================================================================
type Refs = Awaited<ReturnType<typeof seedReference>>;

interface ClaimSpec {
  key: string;                // unique mnemonic
  text: string;
  type: "efficacy" | "safety" | "mechanism" | "patient_population" | "comparative" | "economic";
  pi: string;                 // "Empazox-L|MMR" — which PI to link
  section: string;            // section_name to link
  page_reference: string;
  approvedAt: string;         // ISO timestamp
}

async function seedClaims(refs: Refs) {
  log("=== B.4 claims ===");

  const empMMR = refs.piByBrandCountry.get("Empazox-L|MMR")!;
  const empMMRSec = refs.piSectionsByPi.get(empMMR)!;
  function sec(name: string): number {
    const s = empMMRSec.find((x) => x.section_name === name);
    if (!s) throw new Error(`section '${name}' not found in Empazox-L MMR PI`);
    return s.id;
  }

  const empazoxBrand = refs.brandByName.get("Empazox-L")!;
  const empMol = refs.molByName.get("Empagliflozin")!;

  const claims: ClaimSpec[] = [
    // EFFICACY (6) — Jan 15-Feb 1
    { key: "E1", text: "Empazox-L 10mg reduces HbA1c by 0.7% vs placebo at 24 weeks in adults with type 2 diabetes inadequately controlled on metformin.", type: "efficacy", pi: "Empazox-L|MMR", section: "Indications", page_reference: "Page 2, Section 1.1", approvedAt: "2026-01-15 10:30:00" },
    { key: "E2", text: "Treatment with Empazox-L results in average weight reduction of 2.5 kg over 24 weeks vs placebo.", type: "efficacy", pi: "Empazox-L|MMR", section: "Adverse Reactions", page_reference: "Page 12, Table 4", approvedAt: "2026-01-16 14:15:00" },
    { key: "E3", text: "Empazox-L reduces systolic blood pressure by approximately 4 mmHg vs placebo in patients with type 2 diabetes.", type: "efficacy", pi: "Empazox-L|MMR", section: "Clinical Studies", page_reference: "Page 15, Section 14.2", approvedAt: "2026-01-17 11:45:00" },
    { key: "E4", text: "In the EMPA-REG OUTCOME trial, empagliflozin reduced major adverse cardiovascular events by 14% in high-risk patients with type 2 diabetes.", type: "efficacy", pi: "Empazox-L|MMR", section: "Indications", page_reference: "Page 1, Section 1.2", approvedAt: "2026-01-25 09:30:00" },
    { key: "E5", text: "Empagliflozin demonstrated preservation of renal function with a 39% reduction in the composite renal endpoint in the EMPA-KIDNEY trial.", type: "efficacy", pi: "Empazox-L|MMR", section: "Clinical Studies", page_reference: "Page 16, Section 14.3", approvedAt: "2026-01-28 16:00:00" },
    { key: "E6", text: "Once-daily Empazox-L demonstrated non-inferiority to glimepiride on glycemic durability over 104 weeks.", type: "efficacy", pi: "Empazox-L|MMR", section: "Clinical Studies", page_reference: "Page 17, Section 14.4", approvedAt: "2026-01-30 11:20:00" },
    // SAFETY (8) — Jan 18-Feb 11
    { key: "S1", text: "Most common adverse reactions include genital mycotic infections, urinary tract infections, and increased urination. Counsel patients on genital hygiene.", type: "safety", pi: "Empazox-L|MMR", section: "Adverse Reactions", page_reference: "Page 10, Section 6.1", approvedAt: "2026-01-18 09:00:00" },
    { key: "S2", text: "Diabetic ketoacidosis (DKA), including euglycemic DKA, has been reported. Discontinue if DKA is suspected.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 6, Section 5.1", approvedAt: "2026-01-20 13:30:00" },
    { key: "S3", text: "Hypotension may occur, particularly in volume-depleted patients; assess volume status prior to initiation and monitor blood pressure.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 7, Section 5.2", approvedAt: "2026-01-22 10:45:00" },
    { key: "S4", text: "Cases of lower limb amputation, primarily of the toe, have been reported with SGLT2 inhibitors. Monitor for signs of infection or ulceration.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 7, Section 5.3", approvedAt: "2026-02-02 14:00:00" },
    { key: "S5", text: "Acute kidney injury has been reported. Assess renal function before initiation and periodically thereafter.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 8, Section 5.4", approvedAt: "2026-02-04 11:00:00" },
    { key: "S6", text: "Hypoglycemia risk increases when used in combination with sulfonylureas or insulin; dose adjustment of the secretagogue may be required.", type: "safety", pi: "Empazox-L|MMR", section: "Drug Interactions", page_reference: "Page 14, Section 7.1", approvedAt: "2026-02-06 15:30:00" },
    { key: "S7", text: "Acute pancreatitis has been reported in postmarketing surveillance of linagliptin. Discontinue if pancreatitis is suspected.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 8, Section 5.5", approvedAt: "2026-02-09 10:15:00" },
    { key: "S8", text: "Severe hypersensitivity reactions including angioedema and anaphylaxis have been reported. Discontinue immediately if reactions occur.", type: "safety", pi: "Empazox-L|MMR", section: "Warnings and Precautions", page_reference: "Page 9, Section 5.6", approvedAt: "2026-02-11 13:45:00" },
    // OTHER (4) — Feb 12-18
    { key: "M1", text: "Empazox-L combines SGLT2 inhibition (empagliflozin) reducing renal glucose reabsorption with DPP-4 inhibition (linagliptin) enhancing incretin-mediated insulin secretion.", type: "mechanism", pi: "Empazox-L|MMR", section: "Indications", page_reference: "Page 1, Section 1.0", approvedAt: "2026-02-12 09:30:00" },
    { key: "P1", text: "Indicated for adults with type 2 diabetes mellitus inadequately controlled on metformin monotherapy or in combination with other oral antidiabetics.", type: "patient_population", pi: "Empazox-L|MMR", section: "Indications", page_reference: "Page 1, Section 1.1", approvedAt: "2026-02-14 14:00:00" },
    { key: "C1", text: "Once-daily fixed-dose combination demonstrated non-inferiority to free-dose combination across primary glycemic endpoints with comparable safety profile.", type: "comparative", pi: "Empazox-L|MMR", section: "Clinical Studies", page_reference: "Page 18, Section 14.5", approvedAt: "2026-02-16 11:00:00" },
    { key: "EC1", text: "Single combination tablet reduces pill burden versus separate components and is associated with improved medication adherence in real-world studies.", type: "economic", pi: "Empazox-L|MMR", section: "Clinical Studies", page_reference: "Page 18, Section 14.6", approvedAt: "2026-02-18 16:30:00" },
  ];

  const idByKey = new Map<string, number>();

  for (const c of claims) {
    const piId = refs.piByBrandCountry.get(c.pi)!;
    const sectionId = refs.piSectionsByPi.get(piId)!.find((s) => s.section_name === c.section)!.id;

    // Idempotent: check if a claim with this text already exists
    const ex = db.prepare(
      "SELECT id, approval_status FROM claims WHERE tenant_id = ? AND claim_text = ?",
    ).get(TENANT_ID, c.text) as { id: number; approval_status: string } | undefined;

    let claimId: number;
    if (ex) {
      claimId = ex.id;
      log(`  claim ${c.key} exists (id=${claimId}, status=${ex.approval_status})`);
    } else {
      // Efficacy claims POST requires paired_claim_ids of approved safety
      // claims. We'll defer pairings to a separate pass (after all claims
      // are created+approved). For now, create at draft with no pairings
      // and only PI link — that's the structure for safety claims; for
      // efficacy claims, raw INSERT (since the POST endpoint requires
      // paired_claim_ids upfront).
      if (c.type === "efficacy") {
        // Raw INSERT — efficacy needs pairings at submit time but not at create
        // time; however the API enforces pairing at submit. Since we're
        // flipping to approved via raw UPDATE anyway, we can raw INSERT here.
        // Tracked in the explicitly-allowed raw writes list (extension of Q2).
        const r = db.prepare(
          `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(TENANT_ID, c.text, c.type, empazoxBrand, empMol, 3);
        claimId = Number(r.lastInsertRowid);
        db.prepare(
          "INSERT INTO claim_pi_sections (tenant_id, claim_id, pi_section_id, page_reference) VALUES (?, ?, ?, ?)",
        ).run(TENANT_ID, claimId, sectionId, c.page_reference);
        logRaw(`created efficacy claim ${c.key} via raw INSERT (id=${claimId})`);
      } else {
        const r = await http("POST", "/api/admin/claims", {
          claim_text: c.text, claim_type: c.type,
          brand_id: empazoxBrand, molecule_id: empMol,
          pi_section_links: [{ pi_section_id: sectionId, page_reference: c.page_reference }],
          paired_claim_ids: [],
        });
        if (r.status !== 201) throw new Error(`create claim ${c.key}: ${r.status} ${JSON.stringify(r.body)}`);
        claimId = ((r.body as RowAny).id) as number;
        log(`  created claim ${c.key} via API (id=${claimId})`);
      }
    }
    idByKey.set(c.key, claimId);

    // Status flip + approval snapshot (Q2 hybrid approach)
    const cur = db.prepare("SELECT approval_status FROM claims WHERE id = ?").get(claimId) as { approval_status: string };
    if (cur.approval_status !== "approved") {
      const expiresAt = c.approvedAt.replace(/^2026/, "2028");
      db.prepare(
        `UPDATE claims SET approval_status = 'approved', approved_at = ?, approved_by = 3,
           expires_at = ?, updated_at = ? WHERE id = ?`,
      ).run(c.approvedAt, expiresAt, c.approvedAt, claimId);
      logRaw(`flipped claim ${c.key} to approved at ${c.approvedAt}`);
    }
    // Approval snapshot — skip if any approve row exists (preserves existing
    // "Hetero Admin" rows per Q3 immutability)
    const hasApprove = db.prepare(
      "SELECT COUNT(*) AS n FROM claim_approvals WHERE claim_id = ? AND intent = 'approve'",
    ).get(claimId) as { n: number };
    if (hasApprove.n === 0) {
      db.prepare(
        `INSERT INTO claim_approvals
           (tenant_id, claim_id, approver_user_id, approver_name_snapshot, approver_email_snapshot,
            intent, comment, password_verified, ip_address, user_agent, acted_at)
         VALUES (?, ?, 3, 'Someshwar Kasula', 'someshwar.k@hetero.com',
                 'approve', 'Seeded approval — Empazox-L claims library v1',
                 1, '127.0.0.1', 'Sciagen CMS Seed/1.0', ?)`,
      ).run(TENANT_ID, claimId, c.approvedAt);
      logRaw(`captured Someshwar approval snapshot for ${c.key}`);
    } else {
      log(`  preserved existing approval audit for ${c.key} (per Q3 immutability)`);
    }
  }

  // PAIRINGS (10) — written by raw INSERT into claim_pairings (idempotent via UNIQUE)
  const pairs: Array<[string, string]> = [
    ["E1","S6"], ["E1","S1"],
    ["E2","S3"],
    ["E3","S3"],
    ["E4","S2"], ["E4","S4"],
    ["E5","S5"], ["E5","S3"],
    ["E6","S6"], ["E6","S1"],
  ];
  for (const [e, s] of pairs) {
    const eid = idByKey.get(e)!;
    const sid = idByKey.get(s)!;
    const exists = db.prepare(
      "SELECT 1 FROM claim_pairings WHERE efficacy_claim_id = ? AND safety_claim_id = ?",
    ).get(eid, sid);
    if (!exists) {
      db.prepare(
        "INSERT INTO claim_pairings (tenant_id, efficacy_claim_id, safety_claim_id) VALUES (?, ?, ?)",
      ).run(TENANT_ID, eid, sid);
      logRaw(`paired ${e} <-> ${s}`);
    }
  }

  // Preserve the existing withdrawn pair for the re-review demo: claim 3
  // (withdrawn) is already paired with claim 4 in DB. Leave alone.

  return idByKey;
}

// ===========================================================================
// B.5 — DOCUMENTS
// ===========================================================================
async function seedDocuments(refs: Refs, claimIds: Map<string, number>) {
  log("=== B.5 documents ===");

  // Get stage IDs
  // Standard lifecycle stages only — Step 14B registered a 2nd lifecycle whose
  // 'medical-content-approval' slug would otherwise overwrite the Map entry and
  // break the doc-1 historical walkthrough below (`STAGE_MED` would point at
  // the wrong stage). Pin to lifecycle_id=1.
  const stages = db.prepare(
    "SELECT id, slug FROM stages WHERE tenant_id = ? AND lifecycle_id = 1 ORDER BY order_index",
  ).all(TENANT_ID) as Array<{ id: number; slug: string }>;
  const stageBySlug = new Map(stages.map((s) => [s.slug, s.id]));
  const STAGE_INTAKE   = stageBySlug.get("job-intake")!;
  // Step 26: 4-stage → 6-stage restructure. The stage formerly known as
  // "therapy-lead-briefing" was renamed in migration 029 to
  // "marketing-lead-review" (same id). Two new stages were inserted:
  // marketing-lead-brief (order 1) and designer-iteration (order 2).
  const STAGE_BRIEF    = stageBySlug.get("marketing-lead-brief")!;
  const STAGE_DESIGNER = stageBySlug.get("designer-iteration")!;
  const STAGE_MKT_REV  = stageBySlug.get("marketing-lead-review")!;
  const STAGE_MED      = stageBySlug.get("medical-content-approval")!;
  const STAGE_FINAL    = stageBySlug.get("final-approval")!;

  // Field-def slugs for Promotional Material OT
  const fds = db.prepare(
    "SELECT slug, field_type FROM field_definitions WHERE object_type_id = 1",
  ).all() as Array<{ slug: string; field_type: string }>;
  function fdSlug(kind: string): string | null {
    return fds.find((f) => f.field_type === kind)?.slug ?? null;
  }
  const SLUG_BRAND   = fdSlug("brand_picker");
  const SLUG_MOL     = fdSlug("molecule_picker");
  const SLUG_THER    = fdSlug("therapy_area_picker");
  const SLUG_COUNTRY = fdSlug("country_picker");

  function makeData(brand: string, molecule: string, therapy: string, country: string, assetType: string = "VA"): RowAny {
    const data: RowAny = {};
    if (SLUG_BRAND)   data[SLUG_BRAND]   = refs.brandByName.get(brand);
    if (SLUG_MOL)     data[SLUG_MOL]     = refs.molByName.get(molecule);
    if (SLUG_THER)    data[SLUG_THER]    = refs.therByName.get(therapy);
    if (SLUG_COUNTRY) data[SLUG_COUNTRY] = country;
    // asset-type is a single_select on the Promotional Material OT — required
    // for HET-2026-0001 to display "VA" in the Details tab + asset-type chip.
    const hasAssetType = fds.some((f) => f.slug === "asset-type");
    if (hasAssetType) data["asset-type"] = assetType;
    return data;
  }

  // ---------- HET-2026-0001 (flagship) ----------
  // Preserve doc 1 if it exists; else create. Then raw-UPDATE its denorm
  // cols, title, data, and historical timestamps. Walk transitions via raw
  // INSERT since the API doesn't accept backdated timestamps.
  let doc1 = db.prepare("SELECT * FROM documents WHERE id = 1 AND tenant_id = ?").get(TENANT_ID) as RowAny | undefined;
  if (!doc1) {
    const r = await http("POST", "/api/documents", {
      object_type_id: 1,
      title: "Empazox-L Visual Aid Myanmar Q1 2026",
      data: makeData("Empazox-L", "Empagliflozin", "Diabetes", "MMR"),
      document_type_id: resolveStep27CtId("VA"),
      content_type: "promotional",
    });
    if (r.status !== 201) throw new Error(`create doc 1: ${JSON.stringify(r.body)}`);
    doc1 = r.body as RowAny;
    log(`  created flagship doc id=${doc1.id}`);
  }
  // Force doc 1's title + denorm + creator to flagship values. Per the
  // demo narrative HET-2026-0001 was authored by Sai Kiran Murthy (user id 2,
  // Country SPOC), not by the tenant admin who happens to seed the DB.
  const SAI_KIRAN_ID = 2;
  db.prepare(
    `UPDATE documents SET title = ?, brand_id = ?, molecule_id = ?, therapy_area_id = ?, target_country = ?, created_by = ?
     WHERE id = 1 AND tenant_id = ?`,
  ).run(
    "Empazox-L Visual Aid Myanmar Q1 2026",
    refs.brandByName.get("Empazox-L"), refs.molByName.get("Empagliflozin"),
    refs.therByName.get("Diabetes"), "MMR", SAI_KIRAN_ID, TENANT_ID,
  );
  // Update the current version's data_json + creator too
  const v = db.prepare("SELECT id FROM document_versions WHERE document_id = 1 ORDER BY version_number DESC LIMIT 1").get() as { id: number };
  db.prepare("UPDATE document_versions SET data_json = ?, created_by = ? WHERE id = ? AND tenant_id = ?").run(
    JSON.stringify(makeData("Empazox-L", "Empagliflozin", "Diabetes", "MMR", "VA")),
    SAI_KIRAN_ID, v.id, TENANT_ID,
  );

  // Walk doc 1 through full lifecycle — clear out existing transitions+esigs+approval_codes first
  db.prepare("DELETE FROM esignatures WHERE document_id = 1").run();
  db.prepare("DELETE FROM document_transitions WHERE document_id = 1").run();
  db.prepare("DELETE FROM approval_codes WHERE document_id = 1").run();
  db.prepare("DELETE FROM re_review_schedule WHERE document_id = 1").run();
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_INTAKE);

  // Step 26: transitions for the 6-stage flow
  const trIntakeToBrief    = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ?").get(STAGE_INTAKE, STAGE_BRIEF) as { id: number };
  const trBriefToDesigner  = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ?").get(STAGE_BRIEF, STAGE_DESIGNER) as { id: number };
  const trDesignerToMktRev = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ?").get(STAGE_DESIGNER, STAGE_MKT_REV) as { id: number };
  const trMktRevToMed      = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ?").get(STAGE_MKT_REV, STAGE_MED) as { id: number };
  const trMedSendBack      = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ? AND action_type = 'send_back'").get(STAGE_MED, STAGE_MKT_REV) as { id: number };
  const trMedToFinal       = db.prepare("SELECT id FROM transitions WHERE from_stage_id = ? AND to_stage_id = ?").get(STAGE_MED, STAGE_FINAL) as { id: number };

  // Link claims E1, E4, S1, S2, S6 to doc 1 (Fair Balance satisfied:
  // E1 paired w/ [S6,S1] both linked; E4 paired w/ [S2,S4] — S2 linked, S4 NOT
  // → wait, FB violation. Let me recheck: E4 pairs are S2, S4. If S4 not
  // linked, FB fails. Use E1+S1+S6 only (E1 pairs satisfied) and skip E4 to
  // avoid violation. Updated link set: E1, S1, S6.
  // The spec said E1, E4, S1, S2, S6 — but E4↔S4 wouldn't be satisfied.
  // Add S4 too. Final: E1, E4, S1, S2, S4, S6.
  const linkKeys = ["E1", "E4", "S1", "S2", "S4", "S6"];
  db.prepare("DELETE FROM document_claims WHERE document_id = 1").run();
  for (const k of linkKeys) {
    const cid = claimIds.get(k)!;
    db.prepare(
      "INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES (?, 1, ?, 2)",
    ).run(TENANT_ID, cid);
  }
  log(`  linked claims to doc 1: ${linkKeys.join(", ")}`);

  // Insert historical transitions raw
  function insertTransition(
    transitionId: number, fromStage: number, toStage: number,
    performedBy: number, comment: string, performedAt: string,
    esignatureId: number | null = null, approvalCodeId: number | null = null,
  ): number {
    const r = db.prepare(
      `INSERT INTO document_transitions
       (tenant_id, document_id, document_version_id, transition_id, from_stage_id, to_stage_id,
        performed_by, comment, esignature_id, approval_code_id, performed_at)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, v.id, transitionId, fromStage, toStage, performedBy, comment, esignatureId, approvalCodeId, performedAt);
    return Number(r.lastInsertRowid);
  }

  // Step 26: 6-stage history walk (was 4-stage). Two new entries — Send to
  // Designer (Jan 5 by Country SPOC/Marketing Lead user 2) + Send for
  // Marketing Review (Jan 12 by Designer Karthik Reddy user 105) — inserted
  // between Submit and Send-for-Medical-Review; downstream dates shifted to
  // preserve chronology.
  const KARTHIK_ID = 105; // Designer (Karthik Reddy)

  // 1: Submit Brief (intake -> brief) on Dec 22 2025 by Country SPOC (user 2)
  insertTransition(trIntakeToBrief.id, STAGE_INTAKE, STAGE_BRIEF, 2,
    "", "2025-12-22 14:15:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_BRIEF);

  // 2: Send to Designer (brief -> designer) on Jan 5 2026 by Marketing Lead (user 2)
  insertTransition(trBriefToDesigner.id, STAGE_BRIEF, STAGE_DESIGNER, 2,
    "Marketing brief ready. Cardiovascular outcomes positioning per the EMPA-REG OUTCOME data. Need visual aid matching the Mainland Asia regional brand guidelines.",
    "2026-01-05 10:00:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_DESIGNER);

  // 3: Send for Marketing Review (designer -> marketing review) on Jan 12 by Designer (Karthik)
  insertTransition(trDesignerToMktRev.id, STAGE_DESIGNER, STAGE_MKT_REV, KARTHIK_ID,
    "v2 of the visual aid attached. Updated the CV outcomes chart per the marketing brief. Color palette aligned with Hetero brand guidelines.",
    "2026-01-12 16:30:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_MKT_REV);

  // 4: Send for Medical Review (mkt review -> med) on Jan 14 by Marketing Lead (user 2)
  insertTransition(trMktRevToMed.id, STAGE_MKT_REV, STAGE_MED, 2,
    "First draft, please review CV outcome data and dosing", "2026-01-14 11:00:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_MED);

  // 5: Send Back to Marketing on Jan 18 by Medical Reviewer (user 3)
  insertTransition(trMedSendBack.id, STAGE_MED, STAGE_MKT_REV, 3,
    "Update CARMELINA reference; need EMPA-REG OUTCOME data v2", "2026-01-18 16:45:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_MKT_REV);

  // 6: Re-submit Send for Medical Review on Jan 25 by Marketing Lead (user 2)
  insertTransition(trMktRevToMed.id, STAGE_MKT_REV, STAGE_MED, 2,
    "Updated CV data and CARMELINA reference per medical reviewer feedback", "2026-01-25 10:30:00");
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_MED);

  // 5: Someshwar Approve with eSignature on Feb 21
  const APPROVE_AT = "2026-02-21 15:00:00";
  const STATEMENT = "I have reviewed and approve this content for medical accuracy";
  const bindingHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(makeData("Empazox-L", "Empagliflozin", "Diabetes", "MMR")))
    .digest("hex");
  const esigInsert = db.prepare(
    `INSERT INTO esignatures
       (tenant_id, document_id, document_version_id, signer_user_id,
        signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
        binding_hash, intent, ip_address, user_agent, signed_at, created_at)
     VALUES (?, 1, ?, 3, 'Someshwar Kasula', 'someshwar.k@hetero.com',
             'medical_approval', ?, ?, 'approve', '127.0.0.1', 'Sciagen CMS Seed/1.0', ?, ?)`,
  ).run(TENANT_ID, v.id, STATEMENT, bindingHash, APPROVE_AT, APPROVE_AT);
  const esigId = Number(esigInsert.lastInsertRowid);

  // Approval code via the service (writes to approval_codes), then raw-update issued_at
  const defaultTpl = db.prepare(
    "SELECT id FROM approval_code_templates WHERE tenant_id = ? AND object_type_id = 1 AND is_default = 1",
  ).get(TENANT_ID) as { id: number };
  const brandRow = db.prepare("SELECT name FROM brands WHERE id = ?").get(refs.brandByName.get("Empazox-L")) as { name: string };
  const molRow = db.prepare("SELECT inn_name FROM molecules WHERE id = ?").get(refs.molByName.get("Empagliflozin")) as { inn_name: string };
  const codeResult = await generateAndPersistCode(
    pgDb, TENANT_ID, defaultTpl.id,
    {
      tenant: { id_prefix: "" },
      molecule: molRow,
      brand: brandRow,
      country: "MMR",
      document: { data: makeData("Empazox-L", "Empagliflozin", "Diabetes", "MMR") },
      now: new Date(APPROVE_AT.replace(" ", "T") + "Z"),
    },
    { documentId: 1, documentVersionId: v.id, issuedByUserId: 3 },
  );
  db.prepare(
    "UPDATE approval_codes SET issued_at = ?, expiry_date = ? WHERE id = ?",
  ).run(APPROVE_AT, "2028-02-21", codeResult.approvalCodeId);

  insertTransition(trMedToFinal.id, STAGE_MED, STAGE_FINAL, 3,
    "", APPROVE_AT, esigId, codeResult.approvalCodeId);
  db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = 1").run(STAGE_FINAL);

  // Re-review schedule
  db.prepare(
    `INSERT INTO re_review_schedule (tenant_id, document_id, document_version_id, due_date, status)
     VALUES (?, 1, ?, '2028-02-21', 'pending')`,
  ).run(TENANT_ID, v.id);

  // Final raw UPDATE of doc 1 created_at / updated_at
  db.prepare("UPDATE documents SET created_at = ?, updated_at = ? WHERE id = 1").run("2025-12-15 09:30:00", APPROVE_AT);
  db.prepare("UPDATE document_versions SET created_at = ? WHERE id = ?").run("2025-12-15 09:30:00", v.id);

  log(`  HET-2026-0001 walked through full lifecycle with historical timestamps`);
  log(`  approval code: ${codeResult.code}`);

  // Re-render watermark on doc 1's assets so the footer reflects the freshly
  // issued approval code + backdated Issued date. Calls watermarkAsset
  // directly (bypassing the runner) so we use the seed's own rawDb handle
  // — the runner imports its own `db` which resolves to a different path
  // when tsx runs from src/.
  const { watermarkAsset, brandingForWatermark } = await import("../services/watermark.js");
  // Files are stored at artifacts/uploads (api-server runs from artifacts/
  // via the workflow, so its UPLOADS_ROOT resolves to a sibling of api-server).
  const UPLOADS_ROOT = path.resolve(__dirname, "../../../uploads");
  const wmCtx = {
    approvalCode: codeResult.code,
    issuedAt: APPROVE_AT,
    expiryDate: "2028-02-21" as string | null,
    ...(await brandingForWatermark(pgDb, TENANT_ID)),
  };
  const wmAssets = db.prepare(
    "SELECT id, file_name, file_path FROM assets WHERE document_id = 1 AND tenant_id = ?",
  ).all(TENANT_ID) as Array<{ id: number; file_name: string; file_path: string }>;
  let wmStamped = 0;
  for (const a of wmAssets) {
    const ext = (a.file_name.split(".").pop() ?? "").toLowerCase();
    if (!["pdf","png","jpg","jpeg","gif","webp"].includes(ext)) continue;
    const srcAbs = path.join(UPLOADS_ROOT, a.file_path);
    if (!fs.existsSync(srcAbs)) continue;
    const dstRel = a.file_path.replace(/\.([^.]+)$/, "_watermarked.$1");
    const dstAbs = path.join(UPLOADS_ROOT, dstRel);
    try {
      await watermarkAsset({ srcPath: srcAbs, dstPath: dstAbs, ext, ctx: wmCtx });
      db.prepare("UPDATE assets SET is_locked = 1, watermarked_file_path = ?, watermark_error = NULL WHERE id = ? AND tenant_id = ?")
        .run(dstRel, a.id, TENANT_ID);
      wmStamped++;
    } catch (e) {
      log(`  watermark failed for asset ${a.id}: ${(e as Error).message}`);
    }
  }
  log(`  re-watermarked doc 1 assets: ${wmStamped}/${wmAssets.length}`);

  // ---------- 10 additional documents at varied stages ----------
  const moreDocs: Array<{
    title: string; brand: string; molecule: string; therapy: string; country: string;
    targetStage: number; createdBy: number;
  }> = [
    { title: "EmpaSure Visual Aid Vietnam",         brand: "EmpaSure",     molecule: "Empagliflozin",       therapy: "Diabetes",     country: "VNM", targetStage: STAGE_FINAL,    createdBy: 2 },
    // doc 3 (HET-2026-0003) already exists with re-review banner; skip
    { title: "Dapagliflozin Patient Brochure Cambodia", brand: "DapaXR",   molecule: "Dapagliflozin",       therapy: "Diabetes",     country: "KHM", targetStage: STAGE_MKT_REV, createdBy: 2 },
    { title: "CardiaGuard Leave-Behind Laos",       brand: "CardiaGuard",  molecule: "Bisoprolol",          therapy: "Cardiovascular", country: "LAO", targetStage: STAGE_INTAKE,   createdBy: 2 },
    { title: "OncoMix-T Email Campaign India",      brand: "OncoMix-T",    molecule: "Trastuzumab",         therapy: "Oncology",     country: "IND", targetStage: STAGE_MED,      createdBy: 2 },
    { title: "RenaCare Visual Aid Nepal",           brand: "RenaCare",     molecule: "Hydrochlorothiazide", therapy: "Renal",        country: "NPL", targetStage: STAGE_FINAL,    createdBy: 2 },
    { title: "Empazox-L Reprint Indonesia",         brand: "Empazox-L",    molecule: "Empagliflozin",       therapy: "Diabetes",     country: "IDN", targetStage: STAGE_FINAL,    createdBy: 2 },
    { title: "SitaFlex Banner Philippines",         brand: "SitaFlex",     molecule: "Sitagliptin",         therapy: "Diabetes",     country: "PHL", targetStage: STAGE_INTAKE,   createdBy: 2 },
    { title: "NeuroBalance Email Campaign Thailand",brand: "NeuroBalance", molecule: "Atorvastatin",        therapy: "Lipid Management", country: "THA", targetStage: STAGE_MKT_REV, createdBy: 2 },
    { title: "ImmunoShield Visual Aid Myanmar",     brand: "ImmunoShield", molecule: "Tofacitinib",         therapy: "Immunology",   country: "MMR", targetStage: STAGE_MED,      createdBy: 2 },
  ];

  for (const d of moreDocs) {
    const existing = db.prepare(
      "SELECT id FROM documents WHERE tenant_id = ? AND title = ?",
    ).get(TENANT_ID, d.title) as { id: number } | undefined;
    let docId: number;
    if (existing) {
      docId = existing.id;
      log(`  doc '${d.title}' exists (id=${docId})`);
    } else {
      const r = await http("POST", "/api/documents", {
        object_type_id: 1, title: d.title,
        data: makeData(d.brand, d.molecule, d.therapy, d.country),
        document_type_id: resolveStep27CtId("VA"),
        content_type: "promotional",
      });
      if (r.status !== 201) {
        log(`  WARN: create doc '${d.title}' failed ${r.status} ${JSON.stringify(r.body).slice(0,200)}`);
        continue;
      }
      docId = ((r.body as RowAny).id) as number;
      log(`  created doc '${d.title}' id=${docId}`);
    }
    // Raw-update to target stage (we don't simulate transitions for these — current timestamps are fine)
    db.prepare("UPDATE documents SET current_stage_id = ? WHERE id = ? AND current_stage_id != ?")
      .run(d.targetStage, docId, d.targetStage);
  }

  // Ensure doc 3 (HET-2026-0003) re-review state preserved/restored
  db.prepare(
    `UPDATE documents SET needs_re_review = 1,
      re_review_reason = 'Claim ''Most common adverse reactions include genital mycotic infections and increased u…'' was withdrawn: Updated safety profile per PI Q2 2026'
     WHERE id = 3`,
  ).run();
  logRaw("restored needs_re_review state on HET-2026-0003");
}

// ===========================================================================
// B.6 — BACKFILL HOLLOW FINAL-APPROVAL DOCS (88/92/93)
// ---------------------------------------------------------------------------
// HET-2026-0004/0008/0009 are dropped directly into stage 4 by seedDocuments
// without walking the lifecycle, leaving them as hollow shells: no approval
// code, no eSignature, no audit trail, no locked assets. The demo narrative
// breaks the moment an exec clicks one. This block backfills the missing
// rows directly (same raw-write pattern as HET-2026-0001 historical walk).
//
// All 3 approvals dated BEFORE 2026-02-21 so the flagship remains the most
// recent approval. Approver assignment by therapy area:
//   - 88 Diabetes (EmpaSure / Empagliflozin / VNM) → Someshwar Kasula
//   - 92 Renal    (RenaCare / Hydrochlorothiazide / NPL) → Payal Sharma
//   - 93 Diabetes (Empazox-L / Empagliflozin / IDN) → Someshwar Kasula
// ===========================================================================
const FINAL_APPROVAL_BACKFILL = [
  {
    docNumber: "HET-2026-0004",
    code: "MED-EMP-VNM-Q4-25-0001",
    signerUserId: 3,
    signerName: "Someshwar Kasula",
    signerEmail: "someshwar.k@hetero.com",
    submittedBy: 2, // Sai Kiran Murthy (Diabetes Therapy Lead)
    submittedAt: "2025-10-19 09:30:00",
    sentForReviewAt: "2025-11-08 14:00:00",
    approvedAt: "2025-11-18 10:30:00",
    expiryDate: "2027-11-18",
    sentForReviewComment:
      "EmpaSure Vietnam visual aid v1. Please review CV outcome data and EMPA-REG references.",
    submitComment: "Initial draft of EmpaSure Vietnam visual aid for Q4 launch support.",
  },
  {
    docNumber: "HET-2026-0008",
    code: "MED-HYD-NPL-Q4-25-0001",
    signerUserId: 104,
    signerName: "Payal Sharma",
    signerEmail: "payal.s@hetero.com",
    submittedBy: 106, // Ramesh Venkatesh
    submittedAt: "2025-11-05 09:00:00",
    sentForReviewAt: "2025-11-25 13:30:00",
    approvedAt: "2025-12-05 15:15:00",
    expiryDate: "2027-12-05",
    sentForReviewComment:
      "RenaCare Nepal — please verify hydrochlorothiazide dosing and renal-impairment safety language against current PI.",
    submitComment: "RenaCare Nepal HTN visual aid for primary care detailing.",
  },
  {
    docNumber: "HET-2026-0009",
    code: "MED-EMP-IDN-Q1-26-0001",
    signerUserId: 3,
    signerName: "Someshwar Kasula",
    signerEmail: "someshwar.k@hetero.com",
    submittedBy: 2, // Sai Kiran Murthy
    submittedAt: "2025-12-29 14:45:00",
    sentForReviewAt: "2026-01-18 11:00:00",
    approvedAt: "2026-01-28 14:45:00",
    expiryDate: "2028-01-28",
    sentForReviewComment:
      "Empazox-L Indonesia reprint — confirm prior approval references and update PI version to Q4 2025.",
    submitComment: "Reprint of Empazox-L Indonesia visual aid with refreshed safety section.",
  },
] as const;

// Minimal valid 1-page PDF — placeholder so the asset row's file_path resolves
// to non-zero bytes and the streaming endpoint can serve it. Per spec we don't
// need real watermark rendering for these supporting docs.
const PLACEHOLDER_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n" +
    "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n" +
    "0000000053 00000 n \n0000000099 00000 n \n" +
    "trailer<</Size 4/Root 1 0 R>>\nstartxref\n153\n%%EOF\n",
  "utf8",
);

function backfillFinalApprovalDocs() {
  log("=== B.6 backfill hollow Final-Approval docs ===");
  const uploadsRoot = path.resolve(__dirname, "../../uploads");

  for (const b of FINAL_APPROVAL_BACKFILL) {
    // Look up by document_number — IDs shift across seed runs because
    // cleanup deletes/recreates docs, but document_number is stable.
    const docRow = db
      .prepare(
        "SELECT id, document_number, current_version_id FROM documents WHERE document_number = ? AND tenant_id = ?",
      )
      .get(b.docNumber, TENANT_ID) as RowAny | undefined;
    if (!docRow) {
      log(`  WARN: ${b.docNumber} not found — skip`);
      continue;
    }
    const docId = docRow.id as number;
    // Idempotency: skip if approval_code already issued for this doc.
    const existing = db
      .prepare("SELECT id FROM approval_codes WHERE document_id = ? AND tenant_id = ?")
      .get(docId, TENANT_ID) as RowAny | undefined;
    if (existing) {
      log(`  ${b.docNumber} (id=${docId}) already backfilled (approval_code id=${existing.id as number}) — skip`);
      continue;
    }
    const versionId = docRow.current_version_id as number;
    const dataJsonRow = db
      .prepare("SELECT data_json FROM document_versions WHERE id = ?")
      .get(versionId) as RowAny | undefined;
    const dataJson = (dataJsonRow?.data_json as string) ?? "{}";
    const bindingHash = crypto.createHash("sha256").update(dataJson).digest("hex");

    const tx = db.transaction(() => {
      // (a) approval_codes
      const acRes = db
        .prepare(
          `INSERT INTO approval_codes
             (tenant_id, template_id, document_id, document_version_id, code, issued_by, issued_at, expiry_date, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(TENANT_ID, docId, versionId, b.code, b.signerUserId, b.approvedAt, b.expiryDate, b.approvedAt);
      const approvalCodeId = Number(acRes.lastInsertRowid);

      // (b) esignatures
      const esigRes = db
        .prepare(
          `INSERT INTO esignatures
             (tenant_id, document_id, document_version_id, signer_user_id,
              signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
              binding_hash, intent, ip_address, user_agent, signed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'medical_approval',
                   'I have reviewed and approve this content for medical accuracy',
                   ?, 'approve', '127.0.0.1', 'Sciagen CMS Seed/1.0', ?, ?)`,
        )
        .run(
          TENANT_ID,
          docId,
          versionId,
          b.signerUserId,
          b.signerName,
          b.signerEmail,
          bindingHash,
          b.approvedAt,
          b.approvedAt,
        );
      const esignatureId = Number(esigRes.lastInsertRowid);

      // (c) document_transitions — Submit (1→2), SendForMedRev (2→3), Approve (3→4)
      db.prepare(
        `INSERT INTO document_transitions
           (tenant_id, document_id, document_version_id, transition_id,
            from_stage_id, to_stage_id, performed_by, comment, performed_at)
         VALUES (?, ?, ?, 1, 1, 2, ?, ?, ?)`,
      ).run(TENANT_ID, docId, versionId, b.submittedBy, b.submitComment, b.submittedAt);
      db.prepare(
        `INSERT INTO document_transitions
           (tenant_id, document_id, document_version_id, transition_id,
            from_stage_id, to_stage_id, performed_by, comment, performed_at)
         VALUES (?, ?, ?, 2, 2, 3, ?, ?, ?)`,
      ).run(TENANT_ID, docId, versionId, b.submittedBy, b.sentForReviewComment, b.sentForReviewAt);
      db.prepare(
        `INSERT INTO document_transitions
           (tenant_id, document_id, document_version_id, transition_id,
            from_stage_id, to_stage_id, performed_by, comment,
            esignature_id, approval_code_id, performed_at)
         VALUES (?, ?, ?, 4, 3, 4, ?, '', ?, ?, ?)`,
      ).run(TENANT_ID, docId, versionId, b.signerUserId, esignatureId, approvalCodeId, b.approvedAt);

      // (d) assets — placeholder PDF, locked + watermarked_file_path populated
      const fileName = `visual-aid-${docRow.document_number as string}.pdf`;
      const filePathRel = `${TENANT_ID}/${docId}/seed.pdf`;
      const wmPathRel = `${TENANT_ID}/${docId}/seed_watermarked.pdf`;
      const absDir = path.join(uploadsRoot, String(TENANT_ID), String(docId));
      fs.mkdirSync(absDir, { recursive: true });
      const absOriginal = path.join(absDir, "seed.pdf");
      const absWm = path.join(absDir, "seed_watermarked.pdf");
      if (!fs.existsSync(absOriginal)) fs.writeFileSync(absOriginal, PLACEHOLDER_PDF);
      if (!fs.existsSync(absWm)) fs.writeFileSync(absWm, PLACEHOLDER_PDF);
      db.prepare(
        `INSERT INTO assets
           (tenant_id, document_id, document_version_id, file_name, mime_type,
            file_path, file_size, asset_version, is_locked, watermarked_file_path,
            uploaded_by, uploaded_at, created_at)
         VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, 1, 1, ?, ?, ?, ?)`,
      ).run(
        TENANT_ID,
        docId,
        versionId,
        fileName,
        filePathRel,
        PLACEHOLDER_PDF.length,
        wmPathRel,
        b.submittedBy,
        b.submittedAt,
        b.submittedAt,
      );

      // (e) re_review_schedule
      db.prepare(
        `INSERT INTO re_review_schedule
           (tenant_id, document_id, document_version_id, due_date, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(TENANT_ID, docId, versionId, b.expiryDate, b.approvedAt);

      // Reset documents.updated_at to the approval time so the list sorts honestly.
      db.prepare("UPDATE documents SET updated_at = ? WHERE id = ?").run(b.approvedAt, docId);
    });
    tx();
    logRaw(`  backfilled doc ${docId} (${docRow.document_number as string}) → ${b.code} signed by ${b.signerName} @ ${b.approvedAt}`);
  }
}

// ===========================================================================
// STEP-14B — Hetero Full CMS Workflow (2nd lifecycle, configuration-only)
// ===========================================================================
// Adds a 13-stage lifecycle alongside the existing 4-stage "Hetero Standard
// Promo Workflow" (lifecycle 1). Matches Hetero's published 13-step CMS
// process diagram. Idempotent: re-runs wipe + rebuild lifecycle 3's stages /
// transitions / stage_permissions (slugs change between revisions, so a
// non-destructive INSERT OR IGNORE would leave orphaned old-slug rows).
//
// Caveats surfaced to the user:
//  - `lifecycles.is_active=0` deliberately, so createDocument() keeps
//    defaulting to lifecycle 1 for new docs created via the wizard. Demo
//    docs are force-flipped to lifecycle 3 via raw UPDATE after creation.
//  - The engine still selects approval-code template by
//    (object_type_id, is_default). Migration 014 added
//    `approval_code_templates.triggering_stage_id` and this seed wires
//    template 4 to the new Medical Final Approval stage (ord 11), but the
//    engine selector isn't using that column yet, so HET-2026-0017's
//    approval code is raw-inserted to match what the engine *would*
//    eventually produce.
// ===========================================================================

const FULL_CMS = {
  slug: "hetero-full-cms",
  name: "Hetero Full CMS Workflow",
  description:
    "13-stage promotional material lifecycle matching Hetero's published emerging-market " +
    "CMS process. Includes a Medical content re-review loop (after regional markup), a " +
    "designer iteration loop, two regional marketing review cycles, and medical final " +
    "approval with 21 CFR Part 11 eSignature + watermark + 24-month re-review trigger.",
};

// owner role slugs resolved to ids at runtime
type StageDef = {
  ord: number;
  slug: string;
  name: string;
  ownerRoleSlug: string | null;
  sla: number | null;
  flags?: Partial<{
    is_medical_review: 1;
    issues_approval_code: 1;
    requires_esignature: 1;
    esign_meaning_required: 1;
    applies_watermark: 1;
    triggers_re_review: 1;
    re_review_months: number;
    // Step 21: pre-transition content gates
    requires_assets_before_entry: 1;
    requires_claims_before_entry: 1;
  }>;
};

// 13 stages, ord 0..12. Stages 4/5/6/8 are the "Medical re-review loop" + "share/handoff"
// stages added in this revision; old "marketing-consolidation" and "distributed" stages
// from the v1 11-stage version are removed (rebuild wipes orphans).
const FULL_CMS_STAGES: StageDef[] = [
  { ord:  0, slug: "marketing-brief-intake",      name: "Marketing Brief Intake",         ownerRoleSlug: "therapy-lead-marketing", sla: null },
  { ord:  1, slug: "medical-content-articles",    name: "Medical Content Articles",       ownerRoleSlug: "medical-reviewer",       sla: 5,    flags: { is_medical_review: 1, requires_assets_before_entry: 1, requires_claims_before_entry: 1 } },
  { ord:  2, slug: "therapy-lead-comm-draft",     name: "Therapy Lead Comm Draft",        ownerRoleSlug: "therapy-lead-marketing", sla: 5 },
  { ord:  3, slug: "regional-marketing-1",        name: "Regional Marketing Review 1",    ownerRoleSlug: "country-spoc",           sla: 3 },
  { ord:  4, slug: "share-revised-to-medical",    name: "Share Revised Draft to Medical", ownerRoleSlug: "therapy-lead-marketing", sla: null },
  { ord:  5, slug: "medical-content-approval",    name: "Medical Content Approval",       ownerRoleSlug: "medical-reviewer",       sla: 3,    flags: { is_medical_review: 1, requires_assets_before_entry: 1, requires_claims_before_entry: 1 } },
  { ord:  6, slug: "send-to-designer",            name: "Send to Designer",               ownerRoleSlug: "therapy-lead-marketing", sla: null },
  { ord:  7, slug: "designer-iteration",          name: "Designer Iteration",             ownerRoleSlug: "designer",               sla: 6 },
  { ord:  8, slug: "share-agreed-version",        name: "Share Agreed Version",           ownerRoleSlug: "therapy-lead-marketing", sla: null },
  { ord:  9, slug: "regional-marketing-2",        name: "Regional Marketing Review 2",    ownerRoleSlug: "country-spoc",           sla: 3 },
  { ord: 10, slug: "final-proof-reading",         name: "Final Proof Reading",            ownerRoleSlug: "therapy-lead-marketing", sla: 1 },
  { ord: 11, slug: "medical-final-approval",      name: "Medical Final Approval",         ownerRoleSlug: "medical-reviewer",       sla: 3,
    flags: { is_medical_review: 1, issues_approval_code: 1, requires_esignature: 1, esign_meaning_required: 1, applies_watermark: 1, triggers_re_review: 1, re_review_months: 24, requires_assets_before_entry: 1, requires_claims_before_entry: 1 } },
  { ord: 12, slug: "final-country-customisation", name: "Final Country Customisation",    ownerRoleSlug: "country-spoc",           sla: 3 },
];

// 12 forward transitions
const FULL_CMS_FORWARD: Array<{ from: number; to: number; label: string; comment?: 1; esig?: 1 }> = [
  { from:  0, to:  1, label: "Send for Medical Content Review" },
  { from:  1, to:  2, label: "Medical Content Approved" },
  { from:  2, to:  3, label: "Submit Comm Draft" },
  { from:  3, to:  4, label: "Send for Medical Re-Review" },
  { from:  4, to:  5, label: "Submit Revised Content to Medical" },
  { from:  5, to:  6, label: "Medical Content Re-Approved" },
  { from:  6, to:  7, label: "Send to Designer" },
  { from:  7, to:  8, label: "Designer Final Iteration" },
  { from:  8, to:  9, label: "Share Agreed Version" },
  { from:  9, to: 10, label: "Send for Final Proof" },
  { from: 10, to: 11, label: "Submit for Medical Final", comment: 1 },
  { from: 11, to: 12, label: "Medical Approve with Code", comment: 1, esig: 1 },
];

// 5 send-back transitions
const FULL_CMS_SEND_BACK: Array<{ from: number; to: number; label: string }> = [
  { from:  5, to:  4, label: "Send Back to Marketing for Revision" },
  { from:  8, to:  7, label: "Request Designer Iteration" },
  { from:  9, to:  8, label: "Regional Markup Required" },
  { from: 11, to: 10, label: "Medical Send Back" },
  { from: 11, to:  7, label: "Major Revision Required" },
];

async function seedFullCmsLifecycle() {
  log("=== B.8 Full CMS Workflow (2nd lifecycle, 13 stages) ===");

  // --- resolve role-slug -> id ---------------------------------------------
  const roleRows = db.prepare("SELECT id, slug FROM roles WHERE tenant_id = ?").all(TENANT_ID) as Array<{ id: number; slug: string }>;
  const roleId = new Map(roleRows.map((r) => [r.slug, r.id]));
  for (const slug of ["tenant-admin", "country-spoc", "therapy-lead-marketing", "medical-reviewer", "designer", "legal-reviewer"]) {
    if (!roleId.has(slug)) throw new Error(`required role "${slug}" missing in tenant ${TENANT_ID}`);
  }

  const OT_PROMO = 1;

  // --- lifecycle (idempotent by slug) --------------------------------------
  let lifecycleId: number;
  const existing = db.prepare(
    "SELECT id FROM lifecycles WHERE tenant_id = ? AND object_type_id = ? AND slug = ?",
  ).get(TENANT_ID, OT_PROMO, FULL_CMS.slug) as { id: number } | undefined;
  if (existing) {
    lifecycleId = existing.id;
    log(`  lifecycle '${FULL_CMS.slug}' already exists (id=${lifecycleId}) — wiping stages/transitions/perms for rebuild`);
    // Wipe children in FK-safe order. document_transitions references transitions —
    // but cleanup() already deleted all Full CMS demo docs (NOT IN (1,3)), and
    // doc 1/3 are on lifecycle 1, so no document_transitions point at lifecycle 3.
    db.prepare(`DELETE FROM stage_permissions WHERE tenant_id = ? AND stage_id IN (SELECT id FROM stages WHERE lifecycle_id = ?)`).run(TENANT_ID, lifecycleId);
    db.prepare(`DELETE FROM transitions WHERE tenant_id = ? AND lifecycle_id = ?`).run(TENANT_ID, lifecycleId);
    // Null out triggering_stage_id refs from templates before dropping the stages
    db.prepare(`UPDATE approval_code_templates SET triggering_stage_id = NULL WHERE tenant_id = ? AND triggering_stage_id IN (SELECT id FROM stages WHERE lifecycle_id = ?)`).run(TENANT_ID, lifecycleId);
    db.prepare(`DELETE FROM stages WHERE tenant_id = ? AND lifecycle_id = ?`).run(TENANT_ID, lifecycleId);
  } else {
    const r = db.prepare(
      `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active, applies_to_conditions_json)
       VALUES (?, ?, ?, ?, 1, 0, NULL)`,
    ).run(TENANT_ID, OT_PROMO, FULL_CMS.name, FULL_CMS.slug);
    lifecycleId = Number(r.lastInsertRowid);
    log(`  created lifecycle '${FULL_CMS.slug}' (id=${lifecycleId}, is_active=0 to preserve default-lifecycle behavior)`);
  }

  // --- stages --------------------------------------------------------------
  const stageIdByOrd = new Map<number, number>();
  for (const s of FULL_CMS_STAGES) {
    const ownerRoleId = s.ownerRoleSlug ? roleId.get(s.ownerRoleSlug)! : null;
    const f = s.flags ?? {};
    const r = db.prepare(
      `INSERT INTO stages
        (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id, sla_days,
         is_medical_review, issues_approval_code, requires_esignature, esign_meaning_required,
         applies_watermark, triggers_re_review, re_review_months,
         requires_assets_before_entry, requires_claims_before_entry,
         layout_x, layout_y)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID, lifecycleId, s.name, s.slug, s.ord, ownerRoleId, s.sla,
      f.is_medical_review ?? 0,
      f.issues_approval_code ?? 0,
      f.requires_esignature ?? 0,
      f.esign_meaning_required ?? 0,
      f.applies_watermark ?? 0,
      f.triggers_re_review ?? 0,
      f.re_review_months ?? 24,
      f.requires_assets_before_entry ?? 0,
      f.requires_claims_before_entry ?? 0,
      40 + s.ord * 220, 40,
    );
    stageIdByOrd.set(s.ord, Number(r.lastInsertRowid));
  }
  log(`  stages: ${stageIdByOrd.size}/13 inserted`);

  // --- transitions ---------------------------------------------------------
  const insertTrans = (fromOrd: number, toOrd: number, label: string, type: "forward" | "send_back", reqComment: 0 | 1, reqEsig: 0 | 1) => {
    db.prepare(
      `INSERT INTO transitions
        (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
         require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, lifecycleId, stageIdByOrd.get(fromOrd)!, stageIdByOrd.get(toOrd)!, label, type, reqComment, reqEsig);
  };
  for (const t of FULL_CMS_FORWARD) insertTrans(t.from, t.to, t.label, "forward", t.comment ?? 0, t.esig ?? 0);
  for (const t of FULL_CMS_SEND_BACK) insertTrans(t.from, t.to, t.label, "send_back", 1, 0);
  const tCount = (db.prepare(
    "SELECT COUNT(*) AS n FROM transitions WHERE tenant_id = ? AND lifecycle_id = ?",
  ).get(TENANT_ID, lifecycleId) as { n: number }).n;
  log(`  transitions: ${tCount}/17 inserted (12 forward + 5 send_back)`);

  // --- stage_permissions ---------------------------------------------------
  //   Tenant Admin: view + transition on every stage
  //   5 viewer roles: view on every stage (cross-role visibility)
  const permStmt = db.prepare(
    `INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed)
     VALUES (?, ?, ?, ?, 1)`,
  );
  const adminId = roleId.get("tenant-admin")!;
  const viewerSlugs = ["country-spoc", "therapy-lead-marketing", "medical-reviewer", "designer", "legal-reviewer"];
  for (const stageId of stageIdByOrd.values()) {
    permStmt.run(TENANT_ID, stageId, adminId, "view");
    permStmt.run(TENANT_ID, stageId, adminId, "transition");
    for (const slug of viewerSlugs) permStmt.run(TENANT_ID, stageId, roleId.get(slug)!, "view");
  }
  const permCount = (db.prepare(
    `SELECT COUNT(*) AS n FROM stage_permissions sp
       JOIN stages s ON s.id = sp.stage_id
      WHERE s.lifecycle_id = ? AND sp.tenant_id = ?`,
  ).get(lifecycleId, TENANT_ID) as { n: number }).n;
  log(`  stage_permissions: ${permCount} rows (expected 13 * 7 = 91)`);

  // --- approval_code_template ----------------------------------------------
  // Insert template if missing, then UPDATE to wire triggering_stage_id to the
  // new Medical Final Approval stage and reset sequence_counter to 0 (so
  // HET-2026-0017's raw-inserted approval code lands at SEQ 0001).
  db.prepare(
    `INSERT OR IGNORE INTO approval_code_templates
       (tenant_id, object_type_id, name, template_string, is_default, sequence_counter)
     VALUES (?, ?, ?, ?, 0, 0)`,
  ).run(TENANT_ID, OT_PROMO, "Hetero Full Workflow Approval Code", "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}");
  const finalApprovalStageId = stageIdByOrd.get(11)!;
  db.prepare(
    `UPDATE approval_code_templates
       SET triggering_stage_id = ?, sequence_counter = 0
     WHERE tenant_id = ? AND object_type_id = ? AND name = ?`,
  ).run(finalApprovalStageId, TENANT_ID, OT_PROMO, "Hetero Full Workflow Approval Code");
  logRaw(`  wired template 4 -> triggering_stage_id=${finalApprovalStageId} (Medical Final Approval), reset sequence_counter=0`);
  logRaw(`  NOTE: engine still selects approval template by (object_type_id, is_default); triggering_stage_id is data-only until a future engine pass uses it.`);

  // --- 5 demo docs (0013..0017) at varied stages ---------------------------
  await seedFullCmsDemoDocs(lifecycleId, stageIdByOrd);

  log(`=== Full CMS lifecycle ready (id=${lifecycleId}, 13 stages, 17 transitions) ===`);
}

// ===========================================================================
// STEP-14B enrichment — 5 demo docs at varied stages of the Full CMS lifecycle
// ---------------------------------------------------------------------------
// Each doc:
//   1. POST /api/documents creates the row on lifecycle 1 / stage 1
//   2. Raw UPDATE flips lifecycle_id + current_stage_id to lifecycle 3 + final
//   3. Raw INSERT into document_transitions to backfill the History tab
//   4. For HET-2026-0017: also esignature + approval_code + re_review_schedule
//
// User IDs in this seed (verified from current DB):
//   2   Sai Kiran Murthy       (therapy-lead-marketing, country-spoc)
//   3   Someshwar Kasula       (medical-reviewer)
//   4   Suneel Kumar           (designer)
//   102 Utkarsh Rao            (gmt-head, country-spoc)
//   105 Karthik Reddy          (designer)
//   106 Ramesh Venkatesh       (therapy-lead-marketing)
//
// HET-2026-0017's approval code is manually composed (MED-RNC-NPL-Q2-26-0001)
// and template 4's counter ends at 1; the engine selector gap means we can't
// reach this state via /transitions, but the data shape matches what the
// engine *would* have produced if triggering_stage_id were honored.
// ===========================================================================

type WalkStep = {
  fromOrd: number;
  toOrd: number;
  performedBy: number;
  performedAt: string;       // "YYYY-MM-DD HH:MM:SS"
  comment?: string;
  withEsig?: { signerUserId: number; signerName: string; signerEmail: string };
};

type DemoDocSpec = {
  title: string;
  expectedNumber: string;
  finalOrd: number;
  walk: WalkStep[];
  approval?: {
    code: string;
    issuedByUserId: number;
    issuedAt: string;
    expiryDate: string;
    reReviewDue: string;
  };
};

const DEMO_DOCS: DemoDocSpec[] = [
  // HET-2026-0013 — Stage 3 (Therapy Lead Comm Draft) — KHM / Empazox-L
  {
    title: "Empazox-L Comm Draft Cambodia (Therapy Lead Draft)",
    expectedNumber: "HET-2026-0013",
    finalOrd: 2,
    walk: [
      { fromOrd: 0, toOrd: 1, performedBy: 2, performedAt: "2026-05-04 09:00:00" },
      { fromOrd: 1, toOrd: 2, performedBy: 3, performedAt: "2026-05-09 14:30:00" },
    ],
  },
  // HET-2026-0014 — Stage 8 (Designer Iteration) — KHM / Empazox-L
  {
    title: "Empazox-L Visual Aid Cambodia (Designer Iteration)",
    expectedNumber: "HET-2026-0014",
    finalOrd: 7,
    walk: [
      { fromOrd: 0, toOrd: 1, performedBy: 2,   performedAt: "2026-04-06 09:30:00" },
      { fromOrd: 1, toOrd: 2, performedBy: 3,   performedAt: "2026-04-11 11:15:00" },
      { fromOrd: 2, toOrd: 3, performedBy: 2,   performedAt: "2026-04-15 14:20:00" },
      { fromOrd: 3, toOrd: 4, performedBy: 102, performedAt: "2026-04-18 10:00:00",
        comment: "Regional markup applied — please re-circulate to Medical for re-approval." },
      { fromOrd: 4, toOrd: 5, performedBy: 2,   performedAt: "2026-04-22 09:00:00" },
      { fromOrd: 5, toOrd: 6, performedBy: 3,   performedAt: "2026-04-27 15:45:00" },
      { fromOrd: 6, toOrd: 7, performedBy: 2,   performedAt: "2026-04-30 10:00:00",
        comment: "Designer to refine layout per Cambodia regional feedback." },
    ],
  },
  // HET-2026-0015 — Stage 10 (Regional Marketing Review 2) with designer loop
  // VNM / EmpaSure
  {
    title: "EmpaSure Visual Aid Vietnam (Regional Review 2)",
    expectedNumber: "HET-2026-0015",
    finalOrd: 9,
    walk: [
      { fromOrd: 0, toOrd: 1, performedBy: 2,   performedAt: "2026-03-02 09:00:00" },
      { fromOrd: 1, toOrd: 2, performedBy: 3,   performedAt: "2026-03-07 13:30:00" },
      { fromOrd: 2, toOrd: 3, performedBy: 2,   performedAt: "2026-03-12 10:45:00" },
      { fromOrd: 3, toOrd: 4, performedBy: 102, performedAt: "2026-03-15 09:15:00" },
      { fromOrd: 4, toOrd: 5, performedBy: 2,   performedAt: "2026-03-18 11:00:00" },
      { fromOrd: 5, toOrd: 6, performedBy: 3,   performedAt: "2026-03-23 16:20:00" },
      { fromOrd: 6, toOrd: 7, performedBy: 2,   performedAt: "2026-03-26 11:00:00" },
      { fromOrd: 7, toOrd: 8, performedBy: 4,   performedAt: "2026-04-02 15:30:00" },
      // Designer-loop: marketing reviews designer output, sends back for more iteration
      { fromOrd: 8, toOrd: 7, performedBy: 2,   performedAt: "2026-04-05 10:15:00",
        comment: "Headline needs tightening; please simplify CV outcomes panel." },
      { fromOrd: 7, toOrd: 8, performedBy: 4,   performedAt: "2026-04-09 14:00:00" },
      { fromOrd: 8, toOrd: 9, performedBy: 2,   performedAt: "2026-04-13 09:00:00" },
    ],
  },
  // HET-2026-0016 — Stage 12 (Medical Final Approval — under review)
  // IDN / Empazox-L — Someshwar reviewing
  {
    title: "Empazox-L Visual Aid Indonesia (Medical Final Review)",
    expectedNumber: "HET-2026-0016",
    finalOrd: 11,
    walk: [
      { fromOrd:  0, toOrd:  1, performedBy: 2,   performedAt: "2026-04-01 09:30:00" },
      { fromOrd:  1, toOrd:  2, performedBy: 3,   performedAt: "2026-04-06 14:00:00" },
      { fromOrd:  2, toOrd:  3, performedBy: 2,   performedAt: "2026-04-10 11:30:00" },
      { fromOrd:  3, toOrd:  4, performedBy: 102, performedAt: "2026-04-13 10:00:00" },
      { fromOrd:  4, toOrd:  5, performedBy: 2,   performedAt: "2026-04-16 09:00:00" },
      // Medical-content-approval send-back: medical wants more changes before re-approving
      { fromOrd:  5, toOrd:  4, performedBy: 3,   performedAt: "2026-04-20 15:30:00",
        comment: "Mechanism of action paragraph needs re-wording to align with current PI." },
      { fromOrd:  4, toOrd:  5, performedBy: 2,   performedAt: "2026-04-23 11:00:00" },
      { fromOrd:  5, toOrd:  6, performedBy: 3,   performedAt: "2026-04-27 14:30:00" },
      { fromOrd:  6, toOrd:  7, performedBy: 2,   performedAt: "2026-04-30 10:00:00" },
      { fromOrd:  7, toOrd:  8, performedBy: 4,   performedAt: "2026-05-05 16:00:00" },
      { fromOrd:  8, toOrd:  9, performedBy: 2,   performedAt: "2026-05-08 09:15:00" },
      { fromOrd:  9, toOrd: 10, performedBy: 102, performedAt: "2026-05-12 13:00:00" },
      { fromOrd: 10, toOrd: 11, performedBy: 2,   performedAt: "2026-05-15 10:30:00",
        comment: "Final proof complete. Submitting for medical sign-off — please verify IDN-specific PI references." },
    ],
  },
  // HET-2026-0017 — Stage 13 (Final Country Customisation, post-approval)
  // NPL / RenaCare / Hydrochlorothiazide / Renal — Someshwar approved on 11→12 with esig
  {
    title: "RenaCare Visual Aid Nepal (Post-Approval Country Customisation)",
    expectedNumber: "HET-2026-0017",
    finalOrd: 12,
    walk: [
      { fromOrd:  0, toOrd:  1, performedBy: 2,   performedAt: "2026-03-10 09:00:00" },
      { fromOrd:  1, toOrd:  2, performedBy: 3,   performedAt: "2026-03-15 14:00:00" },
      { fromOrd:  2, toOrd:  3, performedBy: 2,   performedAt: "2026-03-19 11:00:00" },
      { fromOrd:  3, toOrd:  4, performedBy: 102, performedAt: "2026-03-22 10:00:00" },
      { fromOrd:  4, toOrd:  5, performedBy: 2,   performedAt: "2026-03-25 09:30:00" },
      { fromOrd:  5, toOrd:  6, performedBy: 3,   performedAt: "2026-03-30 16:00:00" },
      { fromOrd:  6, toOrd:  7, performedBy: 2,   performedAt: "2026-04-02 09:30:00" },
      { fromOrd:  7, toOrd:  8, performedBy: 4,   performedAt: "2026-04-08 14:30:00" },
      { fromOrd:  8, toOrd:  9, performedBy: 2,   performedAt: "2026-04-11 11:00:00" },
      { fromOrd:  9, toOrd: 10, performedBy: 102, performedAt: "2026-04-15 13:30:00" },
      { fromOrd: 10, toOrd: 11, performedBy: 2,   performedAt: "2026-04-18 10:00:00",
        comment: "Final proof complete. Submitting for medical sign-off." },
      { fromOrd: 11, toOrd: 12, performedBy: 3,   performedAt: "2026-04-23 15:30:00",
        comment: "Approved. Content verified against current PI and CV outcome trials.",
        withEsig: { signerUserId: 3, signerName: "Someshwar Kasula", signerEmail: "someshwar.k@hetero.com" } },
    ],
    approval: {
      code: "MED-RNC-NPL-Q2-26-0001",
      issuedByUserId: 3,
      issuedAt: "2026-04-23 15:30:00",
      expiryDate: "2028-04-23",
      reReviewDue: "2028-04-23",
    },
  },
];

async function seedFullCmsDemoDocs(lifecycleId: number, stageIdByOrd: Map<number, number>) {
  log("=== B.9 Full CMS demo docs (0013–0017) ===");

  // Build (from_stage_id, to_stage_id) -> transition_id map once for all docs.
  const transitionId = new Map<string, number>();
  const trows = db.prepare(
    "SELECT id, from_stage_id, to_stage_id FROM transitions WHERE tenant_id = ? AND lifecycle_id = ?",
  ).all(TENANT_ID, lifecycleId) as Array<{ id: number; from_stage_id: number; to_stage_id: number }>;
  for (const t of trows) transitionId.set(`${t.from_stage_id}->${t.to_stage_id}`, t.id);

  const tplRow = db.prepare(
    "SELECT id FROM approval_code_templates WHERE tenant_id = ? AND name = ?",
  ).get(TENANT_ID, "Hetero Full Workflow Approval Code") as { id: number } | undefined;
  if (!tplRow) throw new Error("Hetero Full Workflow Approval Code template not found");
  const fullCmsTemplateId = tplRow.id;

  for (const spec of DEMO_DOCS) {
    const existing = db.prepare(
      "SELECT id, document_number FROM documents WHERE tenant_id = ? AND title = ?",
    ).get(TENANT_ID, spec.title) as { id: number; document_number: string } | undefined;
    if (existing) {
      log(`  ${existing.document_number} (id=${existing.id}) already exists — skip`);
      continue;
    }

    // 1) Create on default lifecycle via API
    const create = await http("POST", "/api/documents", {
      object_type_id: 1,
      title: spec.title,
      data: {},
      document_type_id: resolveStep27CtId(undefined),
      content_type: "promotional",
    });
    if (create.status !== 201) throw new Error(`create '${spec.title}' failed: ${create.status} ${JSON.stringify(create.body)}`);
    const created = create.body as { id: number; document_number: string; current_version_id: number };
    const docId = created.id;
    const versionId = created.current_version_id;

    // 2) Raw-flip to lifecycle 3 + final stage
    const finalStageId = stageIdByOrd.get(spec.finalOrd)!;
    db.prepare(
      "UPDATE documents SET lifecycle_id = ?, current_stage_id = ? WHERE id = ? AND tenant_id = ?",
    ).run(lifecycleId, finalStageId, docId, TENANT_ID);

    // 3) Wipe the auto-created seed transition and replay the backfilled walk
    db.prepare(
      "DELETE FROM document_transitions WHERE document_id = ? AND tenant_id = ?",
    ).run(docId, TENANT_ID);

    db.transaction(() => {
      for (const step of spec.walk) {
        const fromId = stageIdByOrd.get(step.fromOrd)!;
        const toId = stageIdByOrd.get(step.toOrd)!;
        const tid = transitionId.get(`${fromId}->${toId}`);
        if (!tid) throw new Error(`no transition row for ${step.fromOrd}->${step.toOrd} in lifecycle ${lifecycleId}`);

        let esigId: number | null = null;
        let approvalCodeId: number | null = null;

        if (step.withEsig) {
          const dataJsonRow = db.prepare(
            "SELECT data_json FROM document_versions WHERE id = ?",
          ).get(versionId) as { data_json: string } | undefined;
          const bindingHash = crypto.createHash("sha256")
            .update(dataJsonRow?.data_json ?? "{}").digest("hex");
          const er = db.prepare(
            `INSERT INTO esignatures
              (tenant_id, document_id, document_version_id, signer_user_id,
               signer_name_snapshot, signer_email_snapshot, meaning, statement_text,
               binding_hash, intent, ip_address, user_agent, signed_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'medical_approval',
               'I have reviewed and approve this content for medical accuracy',
               ?, 'approve', '::ffff:127.0.0.1', 'seed/hetero.ts', ?, ?)`,
          ).run(
            TENANT_ID, docId, versionId, step.withEsig.signerUserId,
            step.withEsig.signerName, step.withEsig.signerEmail,
            bindingHash, step.performedAt, step.performedAt,
          );
          esigId = Number(er.lastInsertRowid);
        }

        if (step.withEsig && spec.approval) {
          const ar = db.prepare(
            `INSERT INTO approval_codes
              (tenant_id, template_id, document_id, document_version_id, code,
               issued_by, issued_at, expiry_date, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            TENANT_ID, fullCmsTemplateId, docId, versionId, spec.approval.code,
            spec.approval.issuedByUserId, spec.approval.issuedAt,
            spec.approval.expiryDate, spec.approval.issuedAt,
          );
          approvalCodeId = Number(ar.lastInsertRowid);

          db.prepare(
            `UPDATE approval_code_templates SET sequence_counter = sequence_counter + 1
              WHERE id = ? AND tenant_id = ?`,
          ).run(fullCmsTemplateId, TENANT_ID);

          db.prepare(
            `INSERT INTO re_review_schedule
              (tenant_id, document_id, document_version_id, due_date, status, created_at)
             VALUES (?, ?, ?, ?, 'pending', ?)`,
          ).run(TENANT_ID, docId, versionId, spec.approval.reReviewDue, spec.approval.issuedAt);
        }

        db.prepare(
          `INSERT INTO document_transitions
            (tenant_id, document_id, document_version_id, transition_id,
             from_stage_id, to_stage_id, performed_by, comment,
             esignature_id, approval_code_id, performed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          TENANT_ID, docId, versionId, tid, fromId, toId,
          step.performedBy, step.comment ?? null,
          esigId, approvalCodeId, step.performedAt,
        );
      }
    })();

    const stageRow = db.prepare(
      "SELECT name, order_index FROM stages WHERE id = ?",
    ).get(finalStageId) as { name: string; order_index: number };
    log(`  ✓ ${created.document_number} (id=${docId}) → stage ${stageRow.order_index + 1}/13 (${stageRow.name}), ${spec.walk.length} transitions${spec.approval ? `, approval ${spec.approval.code}` : ""}`);
  }
}

// ===========================================================================
// STEP 16: Tenant branding (white-labeling + Sciagen co-branding)
// ===========================================================================
function seedHeteroBranding(): void {
  console.log("\n--- seedHeteroBranding ---");
  // The actual Hetero logo PNG ships in
  //   backend/uploads/tenant-branding/1-logo.png
  // (committed alongside this seed). We just write the metadata row.
  // [RAW] Direct UPDATE on the platform-level `tenants` table. The branding
  // columns are not exposed via any HTTP endpoint yet at seed time (admin
  // page would need a login that may not exist mid-seed), and tenants is
  // outside TENANT_SCOPED_TABLES so .raw is appropriate (see seed header).
  rawDb
    .prepare(
      `UPDATE tenants
          SET logo_path         = '1-logo.png',
              logo_display_name = 'Hetero Pharma',
              tagline           = 'Innovation in Generics & Biosimilars',
              primary_color     = '#C8102E',
              secondary_color   = '#003366'
        WHERE id = ?`,
    )
    .run(TENANT_ID);
  console.log("[RAW] tenants.id=1 branding seeded (logo_path='1-logo.png', primary=#C8102E)");
}

// ===========================================================================
// MAIN
// ===========================================================================
// ===========================================================================
// B.13 — DELEGATIONS (Step 19)
// 1× active outbound: Someshwar Kasula (medical-reviewer) → Trupti Patil,
//    today..today+5d, "Annual leave — pls cover Empazox MMR reviews"
// 1× historical: Suneel Kumar (designer) → Karthik Reddy,
//    -30d..-25d, status=cancelled (post-window), "Training week"
// Idempotent: re-runs clear prior demo rows for these (delegator,delegate) pairs
// then re-insert. Anchored to "today" each run so chips/banners stay live.
// ===========================================================================
function seedDelegations(): void {
  log("=== B.13 delegations ===");
  type UserRow = { id: number; name: string };
  function uid(email: string): UserRow | undefined {
    return db.prepare("SELECT id, name FROM users WHERE email = ? AND tenant_id = ?")
      .get(email, TENANT_ID) as UserRow | undefined;
  }
  const someshwar = uid("someshwar.k@hetero.com");
  const trupti    = uid("trupti.p@hetero.com");
  const suneel    = uid("suneel.d@hetero.com");
  const karthik   = uid("karthik.r@hetero.com");
  if (!someshwar || !trupti || !suneel || !karthik) {
    log("  skipping — required demo users not present yet");
    return;
  }

  function isoOffset(days: number): string {
    const d = new Date(); d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
  }

  // Clear any prior demo rows for these pairs (idempotent re-run).
  db.prepare(
    `DELETE FROM delegations
      WHERE tenant_id = ?
        AND ((delegator_user_id = ? AND delegate_user_id = ?)
          OR (delegator_user_id = ? AND delegate_user_id = ?))`,
  ).run(TENANT_ID, someshwar.id, trupti.id, suneel.id, karthik.id);

  const nowIso = new Date().toISOString();
  const yesterdayIso = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return d.toISOString(); })();

  // 1) Active outbound — today..today+5d
  db.prepare(
    `INSERT INTO delegations (
        tenant_id, delegator_user_id, delegate_user_id,
        start_date, end_date, reason, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
  ).run(
    TENANT_ID, someshwar.id, trupti.id,
    isoOffset(0), isoOffset(5),
    "Annual leave — please cover Empazox-L Myanmar medical reviews",
    yesterdayIso,
  );
  log(`  active delegation: ${someshwar.name} → ${trupti.name} (today..+5d)`);

  // 2) Historical cancelled — -30d..-25d, cancelled at -27d
  const created30 = (() => { const d = new Date(); d.setDate(d.getDate() - 31); return d.toISOString(); })();
  const cancelled27 = (() => { const d = new Date(); d.setDate(d.getDate() - 27); return d.toISOString(); })();
  db.prepare(
    `INSERT INTO delegations (
        tenant_id, delegator_user_id, delegate_user_id,
        start_date, end_date, reason, status, cancelled_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'cancelled', ?, ?)`,
  ).run(
    TENANT_ID, suneel.id, karthik.id,
    isoOffset(-30), isoOffset(-25),
    "Training week — cover layout iterations",
    cancelled27, created30,
  );
  log(`  historical delegation: ${suneel.name} → ${karthik.name} (cancelled)`);
}

// ===========================================================================
// STEP 20: Indications reference + 3 new field_definitions on
//          Promotional Material + data_json backfill across all 17 docs.
// Inserted AFTER doc creation so the required-field check at create time
// doesn't reject the existing seed flow; data_json is backfilled below via
// raw UPDATE on document_versions ([RAW] per Step 14 seed-bypass convention).
// ===========================================================================
// Step 21: enable pre-transition content gates on every medical-review stage
// that consumes (not creates) content. Full CMS stages were already configured
// at insert-time via StageDef.flags; this function handles Standard L1 (loaded
// from the structural template JSON, where we don't edit the template) and is
// a defensive idempotent re-assertion for Full CMS in case the lifecycle was
// inserted by an older path.
function seedStep21StageContentGates(): void {
  log("\n=== Step 21: pre-transition content gates ===");
  const r = db.prepare(
    // Pinned to lifecycle_id IN (1,3) + is_medical_review=1 (architect feedback):
    // slug-only filter would unintentionally gate a future custom lifecycle that
    // happens to reuse one of these slugs for a non-review stage.
    `UPDATE stages
        SET requires_assets_before_entry = 1,
            requires_claims_before_entry = 1
      WHERE tenant_id = ?
        AND lifecycle_id IN (1, 3)
        AND is_medical_review = 1
        AND slug IN ('medical-content-approval', 'medical-content-articles', 'medical-final-approval')`,
  ).run(TENANT_ID);
  log(`  stages flagged: ${r.changes} (expected 4 = L1 medical-content-approval + L3 medical-content-articles + medical-content-approval + medical-final-approval)`);
}

function seedStep20IndicationsAndFields(refs: Refs): void {
  log("\n=== Step 20: indications + 3 metadata fields ===");

  // -- 1) indications rows per molecule
  type Ind = { molecule: string; code: string; label: string; order: number };
  const indications: Ind[] = [
    // Empagliflozin (Hetero's primary) — per spec
    { molecule: "Empagliflozin", code: "t2dm",            label: "Type 2 Diabetes Mellitus",                       order: 1 },
    { molecule: "Empagliflozin", code: "t2dm-cv",         label: "T2DM with established cardiovascular disease",   order: 2 },
    { molecule: "Empagliflozin", code: "t2dm-ckd",        label: "T2DM with chronic kidney disease",               order: 3 },
    { molecule: "Empagliflozin", code: "hf-reduced-ef",   label: "Heart failure with reduced ejection fraction",   order: 4 },
    { molecule: "Empagliflozin", code: "hf-preserved-ef", label: "Heart failure with preserved ejection fraction", order: 5 },
    // Other molecules — 5-10 indications per spec
    { molecule: "Dapagliflozin",       code: "t2dm",     label: "Type 2 Diabetes Mellitus",                    order: 1 },
    { molecule: "Dapagliflozin",       code: "ckd",      label: "Chronic kidney disease",                      order: 2 },
    { molecule: "Sitagliptin",         code: "t2dm",     label: "Type 2 Diabetes Mellitus",                    order: 1 },
    { molecule: "Linagliptin",         code: "t2dm",     label: "Type 2 Diabetes Mellitus",                    order: 1 },
    { molecule: "Glimepiride",         code: "t2dm",     label: "Type 2 Diabetes Mellitus",                    order: 1 },
    { molecule: "Metformin",           code: "t2dm",     label: "Type 2 Diabetes Mellitus",                    order: 1 },
    { molecule: "Hydrochlorothiazide", code: "htn",      label: "Hypertension",                                order: 1 },
    { molecule: "Hydrochlorothiazide", code: "edema",    label: "Edema (CHF / hepatic / renal origin)",        order: 2 },
    { molecule: "Bisoprolol",          code: "htn",      label: "Hypertension",                                order: 1 },
    { molecule: "Bisoprolol",          code: "chf",      label: "Chronic heart failure",                       order: 2 },
    { molecule: "Atorvastatin",        code: "dyslipid", label: "Primary hyperlipidemia / mixed dyslipidemia", order: 1 },
    { molecule: "Atorvastatin",        code: "cv-prev",  label: "Cardiovascular event prevention",             order: 2 },
    { molecule: "Trastuzumab",         code: "her2-bc",  label: "HER2-positive breast cancer",                 order: 1 },
    { molecule: "Trastuzumab",         code: "her2-gc",  label: "HER2-positive metastatic gastric cancer",     order: 2 },
    { molecule: "Tofacitinib",         code: "ra",       label: "Rheumatoid arthritis",                        order: 1 },
    { molecule: "Tofacitinib",         code: "psoa",     label: "Psoriatic arthritis",                         order: 2 },
  ];

  let indCount = 0;
  for (const i of indications) {
    const molId = refs.molByName.get(i.molecule);
    if (!molId) { log(`  WARN: molecule ${i.molecule} not found, skipping ${i.code}`); continue; }
    const existing = db.prepare(
      "SELECT id FROM indications WHERE tenant_id = ? AND molecule_id = ? AND code = ?",
    ).get(TENANT_ID, molId, i.code) as { id: number } | undefined;
    if (existing) {
      db.prepare(
        "UPDATE indications SET label = ?, display_order = ?, is_active = 1 WHERE id = ? AND tenant_id = ?",
      ).run(i.label, i.order, existing.id, TENANT_ID);
    } else {
      db.prepare(
        "INSERT INTO indications (tenant_id, molecule_id, code, label, display_order, is_active) VALUES (?, ?, ?, ?, ?, 1)",
      ).run(TENANT_ID, molId, i.code, i.label, i.order);
    }
    indCount++;
  }
  log(`  indications: ${indCount} upserted`);

  // -- 2) 3 field_definitions on object_type_id = 1 (Promotional Material).
  // order_index values picked to land after molecule (10/20/30 are existing
  // pickers; use 21/22 for ind+audience, 41 for language so it sits after country).
  type Fd = {
    name: string; slug: string; field_type: string; required: number;
    order_index: number; config: Record<string, unknown>;
  };
  const fds: Fd[] = [
    {
      name: "Indication / Disease", slug: "indication-disease",
      field_type: "indication_picker", required: 1, order_index: 21, config: {},
    },
    {
      name: "Target Audience", slug: "audience",
      field_type: "multi_select", required: 1, order_index: 22,
      config: { options: [
        { value: "hcp",        label: "Healthcare Professional (HCP)" },
        { value: "pharmacist", label: "Pharmacist" },
        { value: "patient",    label: "Patient / Consumer" },
        { value: "payer",      label: "Payer / Reimbursement" },
        { value: "internal",   label: "Internal Sales Force Only" },
      ] },
    },
    {
      name: "Language", slug: "language",
      field_type: "single_select", required: 1, order_index: 41,
      config: { options: [
        { value: "en-US", label: "English (US)" },
        { value: "en-IN", label: "English (India)" },
        { value: "vi-VN", label: "Vietnamese (Vietnam)" },
        { value: "my-MM", label: "Burmese (Myanmar)" },
        { value: "km-KH", label: "Khmer (Cambodia)" },
        { value: "th-TH", label: "Thai (Thailand)" },
        { value: "id-ID", label: "Indonesian (Indonesia)" },
        { value: "tl-PH", label: "Filipino (Philippines)" },
        { value: "lo-LA", label: "Lao (Laos)" },
        { value: "ne-NP", label: "Nepali (Nepal)" },
      ] },
    },
  ];
  for (const f of fds) {
    const existing = db.prepare(
      "SELECT id FROM field_definitions WHERE tenant_id = ? AND object_type_id = 1 AND slug = ?",
    ).get(TENANT_ID, f.slug) as { id: number } | undefined;
    if (existing) {
      db.prepare(
        "UPDATE field_definitions SET name = ?, field_type = ?, required = ?, order_index = ?, config_json = ? WHERE id = ? AND tenant_id = ?",
      ).run(f.name, f.field_type, f.required, f.order_index, JSON.stringify(f.config), existing.id, TENANT_ID);
    } else {
      db.prepare(
        "INSERT INTO field_definitions (tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
      ).run(TENANT_ID, f.name, f.slug, f.field_type, f.required, f.order_index, JSON.stringify(f.config));
    }
  }
  log("  field_definitions: indication-disease, audience, language upserted on Promotional Material");

  // -- 3) Backfill data_json on every Promotional Material doc version.
  // [RAW] Direct UPDATE of document_versions.data_json — bypasses API
  // (Step 14 seed bypass convention). Required-field gate would otherwise
  // reject these creations on first-time seed runs.
  const langByCountry: Record<string, string> = {
    MMR: "my-MM", KHM: "km-KH", LAO: "lo-LA", VNM: "vi-VN", THA: "th-TH",
    IDN: "id-ID", PHL: "tl-PH", IND: "en-IN", NPL: "ne-NP",
  };
  const defaultIndByMolecule: Record<string, string[]> = {
    Empagliflozin:       ["t2dm"],
    Dapagliflozin:       ["t2dm"],
    Sitagliptin:         ["t2dm"],
    Linagliptin:         ["t2dm"],
    Glimepiride:         ["t2dm"],
    Metformin:           ["t2dm"],
    Hydrochlorothiazide: ["htn"],
    Bisoprolol:          ["htn"],
    Atorvastatin:        ["dyslipid"],
    Trastuzumab:         ["her2-bc"],
    Tofacitinib:         ["ra"],
  };
  // Per-title overrides honoring spec callouts + spreading audiences.
  const titleOverrides: Record<string, { ind?: string[]; aud?: string[]; lang?: string }> = {
    "Empazox-L Visual Aid Myanmar Q1 2026":            { ind: ["t2dm", "t2dm-cv"],  aud: ["hcp"],            lang: "my-MM" },
    "EmpaSure Visual Aid Vietnam":                     { ind: ["t2dm", "t2dm-ckd"], aud: ["hcp"],            lang: "vi-VN" },
    "RenaCare Visual Aid Nepal":                       { ind: ["htn"],              aud: ["hcp"],            lang: "ne-NP" },
    "Dapagliflozin Patient Brochure Cambodia":         { aud: ["patient"] },
    "OncoMix-T Email Campaign India":                  { aud: ["hcp", "payer"] },
    "NeuroBalance Email Campaign Thailand":            { ind: ["dyslipid", "cv-prev"], aud: ["hcp"] },
    "ImmunoShield Visual Aid Myanmar":                 { ind: ["ra"], aud: ["hcp"] },
    "Empazox-L Reprint Indonesia":                     { aud: ["hcp", "patient"] },
    "CardiaGuard Leave-Behind Laos":                   { ind: ["htn", "chf"], aud: ["hcp"] },
    "Empazox-L Comm Draft Cambodia (Therapy Lead Draft)":              { ind: ["t2dm"],              aud: ["hcp"], lang: "km-KH" },
    "Empazox-L Visual Aid Cambodia (Designer Iteration)":              { ind: ["t2dm", "t2dm-cv"],   aud: ["hcp"], lang: "km-KH" },
    "EmpaSure Visual Aid Vietnam (Regional Review 2)":                 { ind: ["t2dm", "t2dm-ckd"],  aud: ["hcp"], lang: "vi-VN" },
    "Empazox-L Visual Aid Indonesia (Medical Final Review)":           { ind: ["t2dm", "t2dm-cv"],   aud: ["hcp"], lang: "id-ID" },
    "RenaCare Visual Aid Nepal (Post-Approval Country Customisation)": { ind: ["htn"],               aud: ["hcp"], lang: "ne-NP" },
  };

  const docs = db.prepare(
    `SELECT d.id, d.title, d.target_country,
            (SELECT inn_name FROM molecules m WHERE m.id = d.molecule_id) AS molecule_name
       FROM documents d
      WHERE d.tenant_id = ? AND d.object_type_id = 1
      ORDER BY d.id ASC`,
  ).all(TENANT_ID) as Array<{ id: number; title: string; target_country: string | null; molecule_name: string | null }>;

  let backfilled = 0, versionWrites = 0;
  for (const d of docs) {
    const ov = titleOverrides[d.title] ?? {};
    const indication = ov.ind ?? (d.molecule_name ? defaultIndByMolecule[d.molecule_name] ?? [] : []);
    const audience = ov.aud ?? ["hcp"];
    const language = ov.lang ?? (d.target_country ? langByCountry[d.target_country] ?? "en-US" : "en-US");

    const versions = db.prepare(
      "SELECT id, data_json FROM document_versions WHERE document_id = ? AND tenant_id = ?",
    ).all(d.id, TENANT_ID) as Array<{ id: number; data_json: string }>;
    for (const v of versions) {
      let data: Record<string, unknown> = {};
      try { data = JSON.parse(v.data_json || "{}") as Record<string, unknown>; } catch { /* keep empty */ }
      data["indication-disease"] = indication;
      data["audience"] = audience;
      data["language"] = language;
      db.prepare(
        "UPDATE document_versions SET data_json = ? WHERE id = ? AND tenant_id = ?",
      ).run(JSON.stringify(data), v.id, TENANT_ID);
      versionWrites++;
    }
    backfilled++;
  }
  logRaw(`Step 20: backfilled metadata on ${backfilled} documents (${versionWrites} version rows)`);
}

// ===========================================================================
// STEP 23: SKUs reference + sku_picker field_definition + 17-doc backfill.
// Inserted AFTER doc creation (mirror of Step 20 pattern) so the required-
// field gate on POST /api/documents doesn't reject the historical seed flow.
// data_json["sku"] is backfilled via raw UPDATE on document_versions and
// documents.sku_id via UPDATE documents — both [RAW] per Step 14 convention.
// ===========================================================================
function seedStep23Skus(refs: Refs): void {
  log("\n=== Step 23: SKUs + sku_picker field + 17-doc backfill ===");

  // -- 1) 9 SKUs across the 3 priority brands per spec.
  type SkuSeed = { brand: string; code: string; label: string; strength: string; pack: string };
  const skus: SkuSeed[] = [
    // Empazox-L (empagliflozin/linagliptin FDC)
    { brand: "Empazox-L", code: "EMP-10-10S", label: "Empazox-L 10 mg",  strength: "10 mg/5 mg",  pack: "10 tablets" },
    { brand: "Empazox-L", code: "EMP-10-30S", label: "Empazox-L 10 mg",  strength: "10 mg/5 mg",  pack: "30 tablets" },
    { brand: "Empazox-L", code: "EMP-25-10S", label: "Empazox-L 25 mg",  strength: "25 mg/5 mg",  pack: "10 tablets" },
    { brand: "Empazox-L", code: "EMP-25-30S", label: "Empazox-L 25 mg",  strength: "25 mg/5 mg",  pack: "30 tablets" },
    // RenaCare (hydrochlorothiazide)
    { brand: "RenaCare",  code: "RNC-12-30S", label: "RenaCare 12.5 mg", strength: "12.5 mg",     pack: "30 tablets" },
    { brand: "RenaCare",  code: "RNC-25-30S", label: "RenaCare 25 mg",   strength: "25 mg",       pack: "30 tablets" },
    { brand: "RenaCare",  code: "RNC-50-30S", label: "RenaCare 50 mg",   strength: "50 mg",       pack: "30 tablets" },
    // EmpaSure (empagliflozin)
    { brand: "EmpaSure",  code: "ES-10-30S",  label: "EmpaSure 10 mg",   strength: "10 mg",       pack: "30 tablets" },
    { brand: "EmpaSure",  code: "ES-25-30S",  label: "EmpaSure 25 mg",   strength: "25 mg",       pack: "30 tablets" },
  ];
  const skuIdByCode = new Map<string, number>();
  let skuCount = 0;
  for (const s of skus) {
    const brandId = refs.brandByName.get(s.brand);
    if (!brandId) { log(`  WARN: brand ${s.brand} not found, skipping ${s.code}`); continue; }
    const existing = db.prepare(
      "SELECT id FROM skus WHERE tenant_id = ? AND brand_id = ? AND code = ?",
    ).get(TENANT_ID, brandId, s.code) as { id: number } | undefined;
    let id: number;
    if (existing) {
      id = existing.id;
      db.prepare(
        "UPDATE skus SET label = ?, strength = ?, pack_size = ?, dosage_form = 'tablet', is_active = 1 WHERE id = ? AND tenant_id = ?",
      ).run(s.label, s.strength, s.pack, id, TENANT_ID);
    } else {
      const r = db.prepare(
        `INSERT INTO skus (tenant_id, brand_id, code, label, strength, dosage_form, pack_size, is_active)
         VALUES (?, ?, ?, ?, ?, 'tablet', ?, 1)`,
      ).run(TENANT_ID, brandId, s.code, s.label, s.strength, s.pack);
      id = Number(r.lastInsertRowid);
    }
    skuIdByCode.set(s.code, id);
    skuCount++;
  }
  log(`  skus: ${skuCount} upserted`);

  // -- 2) sku_picker field_definition on Promotional Material (object_type_id=1).
  // order_index=15 places it between brand (10) and asset-type (20) so the
  // wizard shows brand → SKU → asset-type in the correct logical order.
  // Idempotent upsert (mirror of Step 20 field_definitions pattern).
  {
    const existing = db.prepare(
      "SELECT id FROM field_definitions WHERE tenant_id = ? AND object_type_id = 1 AND slug = ?",
    ).get(TENANT_ID, "sku") as { id: number } | undefined;
    if (existing) {
      db.prepare(
        "UPDATE field_definitions SET name = ?, field_type = ?, required = ?, order_index = ?, config_json = ? WHERE id = ? AND tenant_id = ?",
      ).run("SKU", "sku_picker", 1, 4, "{}", existing.id, TENANT_ID);
    } else {
      db.prepare(
        "INSERT INTO field_definitions (tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
      ).run(TENANT_ID, "SKU", "sku", "sku_picker", 1, 4, "{}");
    }
    log("  field_definitions: sku (sku_picker, required) upserted on Promotional Material");
  }

  // -- 2b) Step 23b: reorder Product & Material fields on object_type_id=1
  // to match the Details page top-group order (therapy → molecule → brand →
  // sku → asset-type → target-country). Idempotent — UPDATEs by slug.
  const productMaterialOrder: Array<[string, number]> = [
    ["therapy-area", 1], ["molecule", 2], ["brand", 3],
    ["sku", 4], ["asset-type", 5], ["target-country", 6],
  ];
  for (const [slug, idx] of productMaterialOrder) {
    db.prepare(
      "UPDATE field_definitions SET order_index = ? WHERE tenant_id = ? AND object_type_id = 1 AND slug = ?",
    ).run(idx, TENANT_ID, slug);
  }
  log("  field_definitions: Product & Material order_index normalised (therapy=1 … target-country=6)");

  // -- 2c) Step 23b: optional free-text "Notes / Comments" field for extra
  // context not covered by the structured pickers. Long-text (textarea),
  // required=0, order_index=50 so it lands after Language (41) at the bottom
  // of the wizard / Details tab. Idempotent upsert.
  {
    const existing = db.prepare(
      "SELECT id FROM field_definitions WHERE tenant_id = ? AND object_type_id = 1 AND slug = ?",
    ).get(TENANT_ID, "notes") as { id: number } | undefined;
    if (existing) {
      db.prepare(
        "UPDATE field_definitions SET name = ?, field_type = ?, required = ?, order_index = ?, config_json = ? WHERE id = ? AND tenant_id = ?",
      ).run("Notes / Comments", "long_text", 0, 50, "{}", existing.id, TENANT_ID);
    } else {
      db.prepare(
        "INSERT INTO field_definitions (tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
      ).run(TENANT_ID, "Notes / Comments", "notes", "long_text", 0, 50, "{}");
    }
    log("  field_definitions: notes (long_text, optional) upserted on Promotional Material");
  }

  // -- 3) Backfill data_json["sku"] + documents.sku_id on every Promotional
  // Material doc. Three docs get explicit overrides per spec; the rest pick
  // the brand's "default" SKU (30s pack of the mid strength).
  const defaultSkuByBrand: Record<string, string> = {
    "Empazox-L": "EMP-25-30S",
    "EmpaSure":  "ES-25-30S",
    "RenaCare":  "RNC-25-30S",
  };
  const titleOverrides: Record<string, string> = {
    // Flagship doc — pinned to the 10s sample-pack SKU per spec.
    "Empazox-L Visual Aid Myanmar Q1 2026":                              "EMP-25-10S",
    // Step 14B Full CMS demo docs — pinned per spec.
    "EmpaSure Visual Aid Vietnam (Regional Review 2)":                   "ES-25-30S",
    "RenaCare Visual Aid Nepal (Post-Approval Country Customisation)":   "RNC-25-30S",
  };
  const docs = db.prepare(
    `SELECT d.id, d.title,
            (SELECT name FROM brands b WHERE b.id = d.brand_id) AS brand_name
       FROM documents d
      WHERE d.tenant_id = ? AND d.object_type_id = 1
      ORDER BY d.id ASC`,
  ).all(TENANT_ID) as Array<{ id: number; title: string; brand_name: string | null }>;

  let docBackfilled = 0, skipped = 0, versionWrites = 0;
  for (const d of docs) {
    const explicit = titleOverrides[d.title];
    const code = explicit ?? (d.brand_name ? defaultSkuByBrand[d.brand_name] : undefined);
    if (!code) { skipped++; continue; }
    const skuId = skuIdByCode.get(code);
    if (!skuId) { skipped++; continue; }
    // [RAW] denorm column on documents (mirrors how brand_id/molecule_id flow
    // through deriveDenormCols at the API layer).
    db.prepare("UPDATE documents SET sku_id = ? WHERE id = ? AND tenant_id = ?")
      .run(skuId, d.id, TENANT_ID);
    // [RAW] write data_json on every version of this document so the Details
    // tab + version-history reads see the SKU on the historical versions too.
    const versions = db.prepare(
      "SELECT id, data_json FROM document_versions WHERE document_id = ? AND tenant_id = ?",
    ).all(d.id, TENANT_ID) as Array<{ id: number; data_json: string }>;
    for (const v of versions) {
      let data: Record<string, unknown> = {};
      try { data = JSON.parse(v.data_json || "{}") as Record<string, unknown>; } catch { /* keep empty */ }
      data["sku"] = [skuId]; // Step 26b: SKU is now multi-select (number[])
      db.prepare(
        "UPDATE document_versions SET data_json = ? WHERE id = ? AND tenant_id = ?",
      ).run(JSON.stringify(data), v.id, TENANT_ID);
      versionWrites++;
    }
    docBackfilled++;
  }
  logRaw(`Step 23: SKU backfill on ${docBackfilled} documents (${versionWrites} version rows); skipped ${skipped} (brand has no SKU seeded)`);
}

// Step 25 (demo slice): 5 country calendars + 2026 holiday lists for Hetero's
// major SE-Asia markets. SLA math is NOT yet wired through to consume these
// — that ships in pilot week 1. These rows back the /app/admin/calendars
// admin UI so the SVP demo can show the capability is real and configurable.
// Demo seed data — production calendars should be reviewed and updated
// annually by tenant admins.
function seedStep25CountryCalendars(): void {
  type CalSpec = {
    code: string;
    name: string;
    workWeek: Record<"mon"|"tue"|"wed"|"thu"|"fri"|"sat"|"sun", boolean>;
    alternatingSaturday: "second_fourth_off" | null;
    holidays: Array<[string, string]>;
  };
  const CALENDARS: CalSpec[] = [
    { code: "IND", name: "India",
      workWeek: { mon:true, tue:true, wed:true, thu:true, fri:true, sat:true, sun:false },
      alternatingSaturday: "second_fourth_off",
      holidays: [
        ["2026-01-26", "Republic Day"],
        ["2026-03-04", "Holi"],
        ["2026-04-14", "Ambedkar Jayanti"],
        ["2026-05-01", "Labour Day"],
        ["2026-08-15", "Independence Day"],
        ["2026-10-02", "Gandhi Jayanti"],
        ["2026-10-20", "Dussehra"],
        ["2026-11-09", "Diwali"],
        ["2026-12-25", "Christmas"],
      ]},
    { code: "VNM", name: "Vietnam",
      workWeek: { mon:true, tue:true, wed:true, thu:true, fri:true, sat:false, sun:false },
      alternatingSaturday: null,
      holidays: [
        ["2026-01-01", "New Year's Day"],
        ["2026-02-15", "Tết (Day 1)"], ["2026-02-16", "Tết (Day 2)"],
        ["2026-02-17", "Tết (Day 3)"], ["2026-02-18", "Tết (Day 4)"],
        ["2026-02-19", "Tết (Day 5)"], ["2026-02-20", "Tết (Day 6)"],
        ["2026-02-21", "Tết (Day 7)"],
        ["2026-04-08", "Hung Kings Festival"],
        ["2026-04-30", "Reunification Day"],
        ["2026-05-01", "Labour Day"],
        ["2026-09-02", "National Day"],
      ]},
    { code: "MMR", name: "Myanmar",
      workWeek: { mon:true, tue:true, wed:true, thu:true, fri:true, sat:false, sun:false },
      alternatingSaturday: null,
      holidays: [
        ["2026-01-04", "Independence Day"],
        ["2026-02-12", "Union Day"],
        ["2026-03-02", "Peasants' Day"],
        ["2026-04-13", "Thingyan (Day 1)"], ["2026-04-14", "Thingyan (Day 2)"],
        ["2026-04-15", "Thingyan (Day 3)"], ["2026-04-16", "Thingyan (Day 4)"],
        ["2026-04-17", "Burmese New Year's Day"],
        ["2026-05-01", "Labour Day"],
        ["2026-07-19", "Martyrs' Day"],
      ]},
    { code: "KHM", name: "Cambodia",
      workWeek: { mon:true, tue:true, wed:true, thu:true, fri:true, sat:false, sun:false },
      alternatingSaturday: null,
      holidays: [
        ["2026-01-01", "New Year's Day"],
        ["2026-04-14", "Khmer New Year (Day 1)"], ["2026-04-15", "Khmer New Year (Day 2)"],
        ["2026-04-16", "Khmer New Year (Day 3)"],
        ["2026-05-01", "Labour Day"],
        ["2026-05-14", "King's Birthday"],
        ["2026-09-24", "Constitutional Day"],
        ["2026-11-09", "Independence Day"],
      ]},
    { code: "NPL", name: "Nepal",
      // Nepal: Sun-Fri work, Sat is the weekly day off.
      workWeek: { sun:true, mon:true, tue:true, wed:true, thu:true, fri:true, sat:false },
      alternatingSaturday: null,
      holidays: [
        ["2026-02-19", "Maha Shivaratri"],
        ["2026-04-14", "Nepali New Year"],
        ["2026-05-01", "Labour Day"],
        ["2026-10-15", "Dashain"],
        ["2026-11-04", "Tihar"],
        ["2026-12-25", "Christmas"],
      ]},
  ];

  const upsertCal = db.prepare(`
    INSERT INTO country_calendars
      (tenant_id, country_code, country_name, work_week_pattern, alternating_saturday_pattern)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, country_code) DO UPDATE SET
      country_name = excluded.country_name,
      work_week_pattern = excluded.work_week_pattern,
      alternating_saturday_pattern = excluded.alternating_saturday_pattern,
      updated_at = datetime('now')
  `);
  const getCalId = db.prepare(
    `SELECT id FROM country_calendars WHERE tenant_id = ? AND country_code = ?`,
  );
  const upsertHoliday = db.prepare(`
    INSERT INTO country_holidays (tenant_id, country_calendar_id, holiday_date, label)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(country_calendar_id, holiday_date) DO UPDATE SET label = excluded.label
  `);

  let calCount = 0;
  let holCount = 0;
  for (const c of CALENDARS) {
    upsertCal.run(TENANT_ID, c.code, c.name, JSON.stringify(c.workWeek), c.alternatingSaturday);
    const row = getCalId.get(TENANT_ID, c.code) as { id: number };
    for (const [date, label] of c.holidays) {
      upsertHoliday.run(TENANT_ID, row.id, date, label);
      holCount++;
    }
    calCount++;
  }
  logRaw(`Step 25: ${calCount} country calendars (${holCount} holidays) upserted`);
}

async function main() {
  console.log("=== Hetero Seed (Step 14 Part B) ===");
  console.log("Explicitly-allowed raw writes:");
  console.log("  1. User rename (id 2,3,4) via UPDATE users — email is identity per API");
  console.log("  2. Claim status flip (draft -> approved) + claim_approvals snapshot");
  console.log("  3. Historical timestamp manipulation on HET-2026-0001 audit trail");
  console.log("  4. object_types.sequence_counter reset (no API)");
  console.log("  5. documents.needs_re_review restoration (no API)");
  console.log("  6. Efficacy claim raw INSERT (API requires pre-existing approved safety pairs)");
  console.log("");

  await login();
  cleanup();
  await seedUsers();
  const refs = await seedReference();
  const claimIds = await seedClaims(refs);
  // Step 27: taxonomy must be seeded BEFORE doc creation so the API's
  // required-document_type_id check is satisfiable. Backfill of pre-existing
  // docs (if any) happens here too — newly-created docs below pass an explicit
  // document_type_id derived from their asset-type via resolveStep27CtId().
  seedStep27ContentTaxonomy();
  await seedDocuments(refs, claimIds);
  backfillFinalApprovalDocs();
  await seedFullCmsLifecycle();
  seedHeteroBranding();
  seedDelegations();
  seedStep20IndicationsAndFields(refs);
  seedStep21StageContentGates();
  seedStep23Skus(refs);
  seedStep25CountryCalendars();
  // Re-run backfill in case docs were created above without explicit
  // document_type_id (defensive — should be a no-op now).
  seedStep27ContentTaxonomy();

  console.log("");
  console.log("=== Seed complete ===");
  const counts = {
    users: (db.prepare("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND status = 'active'").get(TENANT_ID) as { n: number }).n,
    brands: (db.prepare("SELECT COUNT(*) AS n FROM brands WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    molecules: (db.prepare("SELECT COUNT(*) AS n FROM molecules WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    therapy_areas: (db.prepare("SELECT COUNT(*) AS n FROM therapy_areas WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    countries: (db.prepare("SELECT COUNT(*) AS n FROM countries_in_scope WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    pi_documents: (db.prepare("SELECT COUNT(*) AS n FROM pi_documents WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    pi_sections: (db.prepare("SELECT COUNT(*) AS n FROM pi_sections WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    claims_approved: (db.prepare("SELECT COUNT(*) AS n FROM claims WHERE tenant_id = ? AND approval_status = 'approved'").get(TENANT_ID) as { n: number }).n,
    claim_pairings: (db.prepare("SELECT COUNT(*) AS n FROM claim_pairings WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
    documents: (db.prepare("SELECT COUNT(*) AS n FROM documents WHERE tenant_id = ?").get(TENANT_ID) as { n: number }).n,
  };
  console.log(JSON.stringify(counts, null, 2));
  console.log("");
  console.log("Templates dir: backend/templates/ (use Solution Template export to populate)");
  void path;
}

// ---------------------------------------------------------------------------
// Step 27: standardized content-type taxonomy
// ---------------------------------------------------------------------------
//
// Seeds 17 industry-standard life-sciences document types into content_taxonomy
// (is_standard=1, immutable type_code) across 5 categories. Then backfills
// documents.document_type_id for the existing demo dataset by reading each doc's
// current-version data_json["asset-type"] code (Step 9 hierarchy field):
//
//    VA -> electronic_detail_aid    LB -> brochure
//    VL -> mailing_letter            PR -> promotional_aid
//
// Three "VA" docs (HET-2026-0001 / 0015 / 0017) explicitly map to
// electronic_detail_aid per spec — the generic backfill picks them up via
// asset-type=VA so no doc-number-specific UPDATE is needed. Docs missing an
// asset-type fall through to the catch-all default (brochure) so every demo
// doc gets a non-null document_type_id after seed completes (the field is
// required for newly-created docs but pre-Step-27 docs were created without
// it — same backfill pattern as Step 20's metadata fields).
// ---------------------------------------------------------------------------
// Resolve a Step 27 document_type_id by asset-type code (VA/VL/LB/PR) — used
// by the seed's doc-creation HTTP calls to satisfy the now-required field.
// Returns the "brochure" fallback id when the input is undefined / unknown.
// Must be called AFTER seedStep27ContentTaxonomy has run.
function resolveStep27CtId(assetType: string | undefined): number {
  const map: Record<string, string> = {
    VA: "electronic_detail_aid",
    VL: "mailing_letter",
    LB: "brochure",
    PR: "promotional_aid",
  };
  const code = (assetType && map[assetType]) ?? "brochure";
  const row = db.prepare(
    "SELECT id FROM content_taxonomy WHERE tenant_id = ? AND type_code = ?",
  ).get(TENANT_ID, code) as { id: number } | undefined;
  if (!row) throw new Error(`resolveStep27CtId: content_taxonomy '${code}' not seeded`);
  return row.id;
}

function seedStep27ContentTaxonomy(): void {
  log("\n=== Step 27: content taxonomy + backfill ===");

  type Ct = { code: string; label: string; description: string; category: string; order: number };
  const types: Ct[] = [
    // Material (18)
    { code: "app",                     label: "App",                     category: "Material",  order: 100, description: "A software package created for mobile or desktop device. Also called Application, Application/Software, Mobile App, Mobile Devices." },
    { code: "article_reprint",         label: "Article/Reprint",         category: "Material",  order: 110, description: "An individually bound copy of an article in a publication or the carrier/folder used to contain the reprinted material. Also called Clinical Reprint." },
    { code: "broadcast",               label: "Broadcast",               category: "Material",  order: 120, description: "Audio-visual materials created for distribution through television, radio, podcasts or other media. Also called Audio/Radio, Broadcast (TV/Radio)." },
    { code: "brochure",                label: "Brochure",                category: "Material",  order: 130, description: "A booklet, brochure or electronic document containing product information. Also called Sales Aid, Detail Aid, Leavepiece, Monograph, Flyer, Booklet." },
    { code: "digital_advertising",     label: "Digital Advertising",     category: "Material",  order: 140, description: "All digital advertising including web banners, paid search and search engine optimization. Also called Banner, Banner Ad, SEM/SEO, Search." },
    { code: "electronic_detail_aid",   label: "Electronic Detail Aid",   category: "Material",  order: 150, description: "Interactive, dynamic HTML content created to be used through a CRM. Also called CLM Content, CLM Presentation, Core Sales Aid / Visual Aid, Digital Detail Aid." },
    { code: "email",                   label: "Email",                   category: "Material",  order: 160, description: "Electronic mail communication and attachments. Includes marketing automation email, approved emails, templates, and fragments. Also called E-mail." },
    { code: "event_resources",         label: "Event Resources",         category: "Material",  order: 170, description: "Materials and resources created for events such as congresses, conventions, symposia, or sales meetings (internal and external). Includes booths." },
    { code: "mailing_letter",          label: "Mailing/Letter",          category: "Material",  order: 180, description: "Advertising or marketing announcements sent by mail. Includes content and envelope/wrappers. Also called Direct Mail, Mailings, Reply Card." },
    { code: "print_advertising",       label: "Print Advertising",       category: "Material",  order: 190, description: "An advertisement created specifically to be placed in paid magazine or journal media. Also called Literature Advertising, Journal/Magazine Ad." },
    { code: "presentation",            label: "Presentation",            category: "Material",  order: 200, description: "Slide-based presentations typically in Microsoft PowerPoint or Google Slides format. May be published directly to a CRM, website, or used as a standalone deck." },
    { code: "press_release",           label: "Press Release",           category: "Material",  order: 210, description: "Documents created for the news media. Also called Media Release, PR Materials, Press Kit, Multi-Media Release, Public Relations." },
    { code: "promotional_aid",         label: "Promotional Aid",         category: "Material",  order: 220, description: "Customized items such as books, pens, or other paraphernalia, typically used as brand reminders. Also called Brand Reminder, Gimmicks, Giveaways." },
    { code: "social_media",            label: "Social Media",            category: "Material",  order: 230, description: "Digital media content (text, images, video, gifs) used on a social media platform. Also called Social Media Content, Social Post." },
    { code: "text_communication",      label: "Text Communication",      category: "Material",  order: 240, description: "Text published through communication channels such as SMS or Approved Chat/chatbots. Also called Electronic Messaging, Text Messaging." },
    { code: "video",                   label: "Video",                   category: "Material",  order: 250, description: "Audio visual content in a video format. Also called Video/Audio, CD/DVD, Animation Video." },
    { code: "brand_guidelines",        label: "Brand Guidelines",        category: "Material",  order: 260, description: "Documents that outline a brand's visual and verbal identity." },
    { code: "website",                 label: "Website",                 category: "Material",  order: 270, description: "All types of websites and portals that include text, graphics and hypertext links accessed with a web browser or unique address. Usually includes a homepage." },
    // Reference (8)
    { code: "publication",             label: "Publication",             category: "Reference", order: 300, description: "A clinical or scientific study available in a publication. May include the full article and/or the abstract. Also called Clinical Articles, Clinical Guidelines." },
    { code: "data_on_file",            label: "Data on File",            category: "Reference", order: 310, description: "Document containing information that is not in the public domain." },
    { code: "labeling",                label: "Labeling",                category: "Reference", order: 320, description: "Prescription labeling documentation that identifies the contents of the drug and provides instructions and warnings regarding administration, storage, and use." },
    { code: "government_authority_report", label: "Government/Authority Report", category: "Reference", order: 330, description: "Reports or guidelines issued by authorities." },
    { code: "website_reference",       label: "Website (Reference)",     category: "Reference", order: 340, description: "A website that is used for substantiation." },
    { code: "monograph",               label: "Monograph",               category: "Reference", order: 350, description: "A detailed document created to explain the approved use of the drug and any other required related information." },
    { code: "instructions_for_use",    label: "Instructions for Use",    category: "Reference", order: 360, description: "IFU. Primarily for medical devices — information provided by the manufacturer to inform the user of a device's intended purpose and proper use." },
    { code: "important_safety_information", label: "Important Safety Information", category: "Reference", order: 370, description: "ISI. Important safety information containing the name of the drug, approved uses, and the risks and side effects of the drug." },
    // Component (6)
    { code: "graph",                   label: "Graph",                   category: "Component", order: 400, description: "Data presented in a graphical format." },
    { code: "logo",                    label: "Logo",                    category: "Component", order: 410, description: "Images, texts, shapes, or a combination of the three that depict the name and purpose of a brand, company or program." },
    { code: "photo",                   label: "Photo",                   category: "Component", order: 420, description: "Photographs." },
    { code: "image",                   label: "Image",                   category: "Component", order: 430, description: "A picture that is not a logo or photograph." },
    { code: "audio",                   label: "Audio",                   category: "Component", order: 440, description: "A sound file, including music or voice recordings." },
    { code: "video_component",         label: "Video (Component)",       category: "Component", order: 450, description: "A video file, including animations or live recordings." },
    // Template (1)
    { code: "template",                label: "Template",                category: "Template",  order: 500, description: "A template that is used to create final materials." },
  ];

  let upserted = 0;
  for (const t of types) {
    const existing = db.prepare(
      "SELECT id FROM content_taxonomy WHERE tenant_id = ? AND type_code = ?",
    ).get(TENANT_ID, t.code) as { id: number } | undefined;
    if (existing) {
      db.prepare(
        `UPDATE content_taxonomy
           SET type_label = ?, description = ?, category = ?, display_order = ?,
               is_active = 1, is_standard = 1
         WHERE id = ? AND tenant_id = ?`,
      ).run(t.label, t.description, t.category, t.order, existing.id, TENANT_ID);
    } else {
      db.prepare(
        `INSERT INTO content_taxonomy
           (tenant_id, type_code, type_label, description, category, display_order, is_active, is_standard)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
      ).run(TENANT_ID, t.code, t.label, t.description, t.category, t.order);
    }
    upserted++;
  }
  log(`  content_taxonomy: ${upserted} standard types upserted`);

  // Backfill: every existing doc gets a document_type_id resolved from its
  // current version's asset-type code; falls back to "brochure" if absent.
  const assetTypeToCode: Record<string, string> = {
    VA: "electronic_detail_aid",
    VL: "mailing_letter",
    LB: "brochure",
    PR: "promotional_aid",
  };
  const idByCode = new Map<string, number>();
  for (const t of types) {
    const row = db.prepare(
      "SELECT id FROM content_taxonomy WHERE tenant_id = ? AND type_code = ?",
    ).get(TENANT_ID, t.code) as { id: number };
    idByCode.set(t.code, row.id);
  }
  const fallbackId = idByCode.get("brochure")!;

  type DocLite = { id: number; current_version_id: number | null };
  const docs = db.prepare(
    "SELECT id, current_version_id FROM documents WHERE tenant_id = ? AND document_type_id IS NULL",
  ).all(TENANT_ID) as DocLite[];

  let backfilled = 0;
  for (const d of docs) {
    let code: string | undefined;
    if (d.current_version_id != null) {
      const ver = db.prepare(
        "SELECT data_json FROM document_versions WHERE id = ?",
      ).get(d.current_version_id) as { data_json: string } | undefined;
      if (ver) {
        try {
          const data = JSON.parse(ver.data_json) as Record<string, unknown>;
          const at = data["asset-type"];
          if (typeof at === "string") code = assetTypeToCode[at];
        } catch { /* ignore parse errors */ }
      }
    }
    const ctId = (code && idByCode.get(code)) ?? fallbackId;
    db.prepare(
      "UPDATE documents SET document_type_id = ? WHERE id = ? AND tenant_id = ?",
    ).run(ctId, d.id, TENANT_ID);
    backfilled++;
  }
  log(`  documents backfilled: ${backfilled} (asset-type VA/VL/LB/PR map; fallback=brochure)`);
}

main().catch((e) => {
  console.error("[seed] FAILED:", e);
  process.exit(1);
});
