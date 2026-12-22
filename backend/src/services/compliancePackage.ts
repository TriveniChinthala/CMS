/**
 * Compliance package binders and the generated Form FDA 2253 data sheet
 * (schema: pg-migrations/111_compliance_packages.sql) — PromoMats
 * "Generating Form 2253" / "Form 2253 Field Mapping" parity, adapted to what
 * this system actually holds.
 *
 * NO FABRICATION. This system has no application, applicant, responsible
 * official or package-insert label records. Every such value is USER-ENTERED on
 * the package; nothing is defaulted, derived or invented. A blank stays blank:
 * required fields print as NOT PROVIDED and are listed in the pre-generation
 * checklist. The output is a DATA SHEET, never presented as the official FDA
 * form: every PDF page carries a footer saying so, and the title says
 * "Sciagen-generated data sheet".
 *
 * FIELD SOURCES
 *   1   Date submitted            package.submission_date (user)
 *   2   NDA/ANDA/BLA number       package.application_number (user)
 *   3   Proprietary name          brands.name of the package's primary product
 *   4   Established name          molecules.inn_name of that brand's molecule
 *   5   PI date and ID            package.package_insert_date / _label (user)
 *   6   Manufacturer / applicant  package.applicant_json.name (user)
 *   7a  Professional / consumer   package.professional_or_consumer (user)
 *   7b  Material type             the document's document type label
 *   7c  Dissemination date        earliest publication_records.published_at,
 *                                 else BLANK
 *   7d  Material ID               documents.material_id
 *   7e  Material description      documents.title
 *       Comments                  package.comments (user)
 *   8   Applicant return address  package.applicant_json (user)
 *   9   Official phone/fax/email  package.official_json (user)
 *   10  Official name and title   package.official_json (user)
 *
 * PIECES. The documents filed anywhere in the package binder's subtree, each
 * once. Documents whose product is neither the package's primary product nor
 * one of its secondary products are IGNORED and reported. With
 * enforce_steady_state (default) every remaining piece must be approved
 * (steady-state version; not archived, expired or withdrawn) or generation is
 * refused with the list; the version transmitted is the member's bound version,
 * else the latest steady-state version. Pieces are ordered by material ID —
 * numeric IDs numerically first, then the rest alphabetically.
 *
 * OUTPUT. Every generation is a new immutable compliance_package_forms row
 * (version_no increments) with the exact inputs recorded; a PDF (pdf-lib) and
 * an XML data file are written through the tenant's storage driver. The XML is
 * always produced and is the fallback when PDF rendering fails. Pages: the main
 * sheet (first 8 pieces), continuation pages for the rest, and a supplementary
 * sheet listing secondary products.
 *
 * ACCESS. The feature is off unless tenant_settings.compliance_package_enabled.
 * Generating and downloading require a tenant admin or the binder's creator,
 * who must also be able to read every included document. Downloads are
 * audited.
 */

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { canRead, isTenantAdmin, type DocumentRow } from "./document.js";
import { resolveEffectiveRoles } from "./delegation.js";
import {
  BinderValidationError,
  addDocumentToBinder,
  auditBinderMembership,
  binderSubtreeIds,
  createBinder,
  getBinder,
  type BinderAuditActor,
} from "./documentBinder.js";
import { getStorageDriver } from "./storageConfig.js";
import { BulkJobRejectedError, registerBulkExecutor } from "./bulkJobs.js";
import { notifyBinderMembershipChange } from "./binderNotifications.js";

export const PDF_TITLE = "FDA Form 2253 — Transmittal of Advertisements and Promotional Labeling (Sciagen-generated data sheet)";
export const PDF_DISCLAIMER =
  "Generated data sheet — not the official FDA Form 2253 (XFA). Verify and transcribe into the official form before submission.";
export const NOT_PROVIDED = "NOT PROVIDED";
export const MAIN_SHEET_PIECES = 8;
const CONTINUATION_ROWS = 20;

export class ComplianceError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400, public readonly details?: unknown) {
    super(message);
    this.name = "ComplianceError";
  }
}

// ---------------------------------------------------------------------------
// Feature flag + access
// ---------------------------------------------------------------------------

export async function isComplianceEnabled(tdb: TenantDb): Promise<boolean> {
  const row = await tdb.get<{ compliance_package_enabled: boolean | null }>(
    "SELECT compliance_package_enabled FROM tenant_settings",
  );
  return row?.compliance_package_enabled === true;
}

export async function assertComplianceEnabled(tdb: TenantDb): Promise<void> {
  if (!(await isComplianceEnabled(tdb))) {
    throw new ComplianceError("compliance_package_disabled", "Compliance packages are not enabled for this organisation.", 403);
  }
}

/** Tenant admin, or the creator of the package's binder. */
export async function canManagePackage(tdb: TenantDb, userId: number, roleIds: number[], binderCreatedBy: number): Promise<boolean> {
  return binderCreatedBy === userId || (await isTenantAdmin(tdb, roleIds));
}

// ---------------------------------------------------------------------------
// Package fields
// ---------------------------------------------------------------------------

export interface ApplicantInfo { name?: string; address1?: string; address2?: string; city?: string; state?: string; country?: string; zip?: string }
export interface OfficialInfo { name?: string; title?: string; phone?: string; fax?: string; email?: string }

export interface PackageRow {
  id: number;
  binder_id: number;
  brand_id: number | null;
  country_code: string;
  submission_date: string | null;
  application_number: string | null;
  package_kind: "post_marketing" | "pre_clearance" | "standard";
  professional_or_consumer: "professional" | "consumer" | null;
  secondary_brand_ids: number[];
  package_insert_label: string | null;
  package_insert_date: string | null;
  applicant_json: ApplicantInfo;
  official_json: OfficialInfo;
  comments: string | null;
  enforce_steady_state: boolean;
  created_by: number;
  created_at: string;
  updated_at: string;
}

const PACKAGE_COLUMNS =
  "id, binder_id, brand_id, country_code, to_char(submission_date, 'YYYY-MM-DD') AS submission_date, application_number, "
  + "package_kind, professional_or_consumer, secondary_brand_ids, package_insert_label, "
  + "to_char(package_insert_date, 'YYYY-MM-DD') AS package_insert_date, applicant_json, official_json, comments, "
  + "enforce_steady_state, created_by, created_at, updated_at";

const APPLICANT_KEYS = ["name", "address1", "address2", "city", "state", "country", "zip"] as const;
const OFFICIAL_KEYS = ["name", "title", "phone", "fax", "email"] as const;

function text(raw: unknown, max: number, field: string): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new ComplianceError("invalid_field", `${field} must be text.`, 400, { field });
  const s = raw.trim();
  if (!s) return null;
  if (s.length > max) throw new ComplianceError("invalid_field", `${field} may be at most ${max} characters.`, 400, { field });
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) throw new ComplianceError("invalid_field", `${field} contains control characters.`, 400, { field });
  return s;
}

function isoDate(raw: unknown, field: string): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
    throw new ComplianceError("invalid_field", `${field} must be a date (YYYY-MM-DD).`, 400, { field });
  }
  return s;
}

function objectOf<K extends string>(raw: unknown, keys: readonly K[], field: string, max = 200): Partial<Record<K, string>> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ComplianceError("invalid_field", `${field} must be an object.`, 400, { field });
  const out: Partial<Record<K, string>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(keys as readonly string[]).includes(k)) throw new ComplianceError("invalid_field", `${field}.${k} is not a known field.`, 400, { field: `${field}.${k}` });
    const t = text(v, max, `${field}.${k}`);
    if (t !== null) out[k as K] = t;
  }
  return out;
}

async function brandExists(tdb: TenantDb, id: number): Promise<boolean> {
  return !!(await tdb.get("SELECT id FROM brands WHERE id = ?", [id]));
}

/** Validate a (partial) package body. Only keys present are returned. */
export async function validatePackageFields(tdb: TenantDb, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if ("country_code" in body && String(body.country_code ?? "").trim().toUpperCase() !== "US") {
    throw new ComplianceError("country_must_be_us", "Form 2253 applies to the United States only: country must be US.");
  }
  if ("brand_id" in body) {
    const id = body.brand_id === null || body.brand_id === "" ? null : Number(body.brand_id);
    if (id !== null && (!Number.isInteger(id) || !(await brandExists(tdb, id)))) {
      throw new ComplianceError("invalid_field", "That product does not exist.", 400, { field: "brand_id" });
    }
    out.brand_id = id;
  }
  if ("submission_date" in body) out.submission_date = isoDate(body.submission_date, "Date submitted");
  if ("application_number" in body) {
    const a = text(body.application_number, 40, "Application number");
    if (a !== null && !/^[A-Za-z0-9 ./-]+$/.test(a)) {
      throw new ComplianceError("invalid_field", "Application number may contain letters, digits, spaces, '.', '/' and '-' only.", 400, { field: "application_number" });
    }
    out.application_number = a;
  }
  if ("package_kind" in body) {
    const k = String(body.package_kind ?? "standard");
    if (!["post_marketing", "pre_clearance", "standard"].includes(k)) throw new ComplianceError("invalid_field", "Unknown package type.", 400, { field: "package_kind" });
    out.package_kind = k;
  }
  if ("professional_or_consumer" in body) {
    const v = body.professional_or_consumer === null || body.professional_or_consumer === "" ? null : String(body.professional_or_consumer);
    if (v !== null && !["professional", "consumer"].includes(v)) throw new ComplianceError("invalid_field", "Choose professional or consumer.", 400, { field: "professional_or_consumer" });
    out.professional_or_consumer = v;
  }
  if ("secondary_brand_ids" in body) {
    const raw = body.secondary_brand_ids;
    if (!Array.isArray(raw)) throw new ComplianceError("invalid_field", "secondary_brand_ids must be a list.", 400, { field: "secondary_brand_ids" });
    const ids = Array.from(new Set(raw.map(Number)));
    for (const id of ids) {
      if (!Number.isInteger(id) || !(await brandExists(tdb, id))) {
        throw new ComplianceError("invalid_field", "A secondary product does not exist.", 400, { field: "secondary_brand_ids" });
      }
    }
    out.secondary_brand_ids = ids;
  }
  if ("package_insert_label" in body) out.package_insert_label = text(body.package_insert_label, 100, "Package insert ID");
  if ("package_insert_date" in body) out.package_insert_date = isoDate(body.package_insert_date, "Package insert date");
  if ("applicant" in body) out.applicant_json = objectOf(body.applicant, APPLICANT_KEYS, "applicant");
  if ("official" in body) {
    const o = objectOf(body.official, OFFICIAL_KEYS, "official");
    if (o.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) {
      throw new ComplianceError("invalid_field", "Responsible official email is not a valid address.", 400, { field: "official.email" });
    }
    out.official_json = o;
  }
  if ("comments" in body) out.comments = text(body.comments, 2000, "Comments");
  if ("enforce_steady_state" in body) out.enforce_steady_state = body.enforce_steady_state !== false;
  if (out.secondary_brand_ids && out.brand_id !== undefined && (out.secondary_brand_ids as number[]).includes(out.brand_id as number)) {
    throw new ComplianceError("invalid_field", "The primary product cannot also be a secondary product.", 400, { field: "secondary_brand_ids" });
  }
  return out;
}

export async function getPackage(tdb: TenantDb, id: number): Promise<PackageRow | null> {
  return (await tdb.get<PackageRow>(`SELECT ${PACKAGE_COLUMNS} FROM compliance_packages WHERE id = ?`, [id])) ?? null;
}

export async function getPackageByBinder(tdb: TenantDb, binderId: number): Promise<PackageRow | null> {
  return (await tdb.get<PackageRow>(`SELECT ${PACKAGE_COLUMNS} FROM compliance_packages WHERE binder_id = ?`, [binderId])) ?? null;
}

const COLUMN_OF: Record<string, string> = {
  brand_id: "brand_id", submission_date: "submission_date", application_number: "application_number",
  package_kind: "package_kind", professional_or_consumer: "professional_or_consumer",
  secondary_brand_ids: "secondary_brand_ids", package_insert_label: "package_insert_label",
  package_insert_date: "package_insert_date", applicant_json: "applicant_json", official_json: "official_json",
  comments: "comments", enforce_steady_state: "enforce_steady_state",
};
const JSON_COLUMNS = new Set(["secondary_brand_ids", "applicant_json", "official_json"]);

export async function createPackage(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor & { actorId: number }, binderId: number, body: Record<string, unknown>,
): Promise<PackageRow> {
  await assertComplianceEnabled(tdb);
  const binder = await getBinder(tdb, binderId);
  if (!binder) throw new ComplianceError("binder_not_found", "That binder does not exist.", 404);
  if (await getPackageByBinder(tdb, binderId)) throw new ComplianceError("package_exists", "This binder is already a compliance package.", 409);
  const fields = await validatePackageFields(tdb, body);
  const cols = ["binder_id", "created_by", ...Object.keys(fields).map((k) => COLUMN_OF[k]!)];
  const vals: unknown[] = [binderId, actor.actorId, ...Object.entries(fields).map(([k, v]) => (JSON_COLUMNS.has(k) ? JSON.stringify(v) : v))];
  const res = await tdb.run(
    `INSERT INTO compliance_packages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    vals,
  );
  const row = (await getPackage(tdb, Number(res.lastInsertRowid)))!;
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "compliance_package.create", targetType: "compliance_package", targetId: row.id,
    after: { binder_id: binderId, ...fields }, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return row;
}

export async function updatePackage(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor & { actorId: number }, id: number, body: Record<string, unknown>,
): Promise<PackageRow> {
  await assertComplianceEnabled(tdb);
  const before = await getPackage(tdb, id);
  if (!before) throw new ComplianceError("package_not_found", "That compliance package does not exist.", 404);
  const fields = await validatePackageFields(tdb, body);
  const primary = (fields.brand_id !== undefined ? fields.brand_id : before.brand_id) as number | null;
  const secondary = (fields.secondary_brand_ids ?? before.secondary_brand_ids ?? []) as number[];
  if (primary !== null && secondary.includes(primary)) {
    throw new ComplianceError("invalid_field", "The primary product cannot also be a secondary product.", 400, { field: "secondary_brand_ids" });
  }
  const entries = Object.entries(fields);
  if (entries.length === 0) return before;
  await tdb.run(
    `UPDATE compliance_packages SET ${entries.map(([k]) => `${COLUMN_OF[k]} = ?`).join(", ")}, updated_by = ?, updated_at = now() WHERE id = ?`,
    [...entries.map(([k, v]) => (JSON_COLUMNS.has(k) ? JSON.stringify(v) : v)), actor.actorId, id],
  );
  const after = (await getPackage(tdb, id))!;
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "compliance_package.update", targetType: "compliance_package", targetId: id,
    before: Object.fromEntries(entries.map(([k]) => [k, (before as unknown as Record<string, unknown>)[COLUMN_OF[k]!]])),
    after: fields, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return after;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

export interface Piece {
  document_id: number;
  document_number: string;
  material_id: string | null;
  title: string;
  brand_id: number | null;
  material_type: string | null;
  dissemination_date: string | null;
  version_id: number | null;
  version_label: string | null;
  bound: boolean;
  approved: boolean;
  created_by: number;
}

export interface ExcludedPiece { document_id: number; document_number: string; title: string; reason: string }

/** Natural order: purely numeric IDs numerically first, then the rest alphabetically. */
export function compareMaterialIds(a: string | null, b: string | null): number {
  const ka = a ?? "";
  const kb = b ?? "";
  const na = /^\d+$/.test(ka);
  const nb = /^\d+$/.test(kb);
  if (na && nb) return Number(ka) - Number(kb) || ka.localeCompare(kb);
  if (na !== nb) return na ? -1 : 1;
  return ka.localeCompare(kb, "en", { numeric: true, sensitivity: "base" });
}

interface RawPiece {
  document_id: number;
  document_number: string;
  material_id: string | null;
  title: string;
  brand_id: number | null;
  is_disabled: number;
  is_expired: number;
  expires_at: string | null;
  state_slug: string | null;
  material_type: string | null;
  bound_version_id: number | null;
  created_by: number;
}

/**
 * Every document filed in the package binder's subtree (once), classified:
 * included pieces (sorted by material ID), ignored (product mismatch) and
 * blocking (not approved while steady-state enforcement is on).
 */
export async function collectPieces(
  tdb: TenantDb,
  pkg: PackageRow,
): Promise<{ included: Piece[]; ignored: ExcludedPiece[]; blocking: ExcludedPiece[] }> {
  const scope = await binderSubtreeIds(tdb, pkg.binder_id);
  const rows = await tdb.all<RawPiece>(
    `SELECT d.id AS document_id, d.document_number, d.material_id, d.title, d.brand_id, d.is_disabled, d.is_expired,
            d.expires_at, ds.slug AS state_slug, ct.type_label AS material_type, m.bound_version_id, d.created_by
       FROM document_binder_members m
       JOIN documents d ON d.id = m.document_id
       LEFT JOIN stages st ON st.id = d.current_stage_id
       LEFT JOIN document_states ds ON ds.id = st.document_state_id
       LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE m.binder_id IN (${scope.map(() => "?").join(",")})
      ORDER BY m.binder_id, m.position, m.id`,
    scope,
  );
  const products = new Set<number>([...(pkg.brand_id !== null ? [pkg.brand_id] : []), ...(pkg.secondary_brand_ids ?? []).map(Number)]);
  const seen = new Set<number>();
  const included: Piece[] = [];
  const ignored: ExcludedPiece[] = [];
  const blocking: ExcludedPiece[] = [];
  const now = Date.now();
  for (const r of rows) {
    const id = Number(r.document_id);
    if (seen.has(id)) continue;
    seen.add(id);
    const ref = { document_id: id, document_number: r.document_number, title: r.title };
    if (r.brand_id === null || !products.has(Number(r.brand_id))) {
      ignored.push({ ...ref, reason: r.brand_id === null ? "no_product" : "product_mismatch" });
      continue;
    }
    // Version transmitted: the member's binding, else the latest steady-state.
    let version: { id: number; major_version: number | null; minor_version: number | null; version_status: string } | undefined;
    if (r.bound_version_id !== null) {
      version = await tdb.get("SELECT id, major_version, minor_version, version_status FROM document_versions WHERE id = ?", [r.bound_version_id]);
    } else {
      version = await tdb.get(
        `SELECT id, major_version, minor_version, version_status FROM document_versions
          WHERE document_id = ? AND version_status = 'steady_state' ORDER BY version_number DESC LIMIT 1`, [id],
      );
      if (!version && !pkg.enforce_steady_state) {
        version = await tdb.get(
          `SELECT dv.id, dv.major_version, dv.minor_version, dv.version_status FROM document_versions dv
            JOIN documents d ON d.current_version_id = dv.id WHERE d.id = ?`, [id],
        );
      }
    }
    const expired = Number(r.is_expired) === 1 || (r.expires_at !== null && new Date(r.expires_at).getTime() < now);
    const approved = !!version && version.version_status === "steady_state"
      && Number(r.is_disabled) === 0 && !expired && r.state_slug !== "withdrawn";
    if (pkg.enforce_steady_state && !approved) {
      const reason = Number(r.is_disabled) === 1 ? "archived"
        : expired ? "expired"
          : r.state_slug === "withdrawn" ? "withdrawn"
            : "not_approved";
      blocking.push({ ...ref, reason });
      continue;
    }
    const pub = await tdb.get<{ d: string | null }>(
      "SELECT to_char(MIN(published_at), 'YYYY-MM-DD') AS d FROM publication_records WHERE document_id = ? AND published_at IS NOT NULL",
      [id],
    );
    included.push({
      document_id: id,
      document_number: r.document_number,
      material_id: r.material_id,
      title: r.title,
      brand_id: r.brand_id === null ? null : Number(r.brand_id),
      material_type: r.material_type,
      dissemination_date: pub?.d ?? null,
      version_id: version ? Number(version.id) : null,
      version_label: version ? `${version.major_version ?? 0}.${version.minor_version ?? 0}` : null,
      bound: r.bound_version_id !== null,
      approved,
      created_by: Number(r.created_by),
    });
  }
  included.sort((a, b) => compareMaterialIds(a.material_id ?? a.document_number, b.material_id ?? b.document_number) || a.document_id - b.document_id);
  return { included, ignored, blocking };
}

// ---------------------------------------------------------------------------
// Field values + checklist
// ---------------------------------------------------------------------------

export interface FormField { no: string; label: string; value: string | null; required: boolean }

export async function formFields(tdb: TenantDb, pkg: PackageRow): Promise<{ fields: FormField[]; secondary: Array<{ brand: string; established_name: string | null }> }> {
  const brand = pkg.brand_id === null ? null : await tdb.get<{ name: string; molecule: string | null }>(
    "SELECT b.name, m.inn_name AS molecule FROM brands b LEFT JOIN molecules m ON m.id = b.molecule_id WHERE b.id = ?", [pkg.brand_id],
  );
  const a = pkg.applicant_json ?? {};
  const o = pkg.official_json ?? {};
  const pi = [pkg.package_insert_label, pkg.package_insert_date].filter(Boolean).join(" — ") || null;
  const fields: FormField[] = [
    { no: "1", label: "Date submitted", value: pkg.submission_date, required: true },
    { no: "2", label: "NDA / ANDA / BLA number", value: pkg.application_number, required: true },
    { no: "3", label: "Proprietary name (product)", value: brand?.name ?? null, required: true },
    { no: "4", label: "Established name", value: brand?.molecule ?? null, required: true },
    { no: "5", label: "Package insert date and ID", value: pi, required: true },
    { no: "6", label: "Manufacturer / applicant name", value: a.name ?? null, required: true },
    { no: "7a", label: "Professional or consumer", value: pkg.professional_or_consumer === "professional" ? "Professional" : pkg.professional_or_consumer === "consumer" ? "Consumer" : null, required: true },
    { no: "C", label: "Comments", value: pkg.comments, required: false },
    { no: "8", label: "Applicant address line 1", value: a.address1 ?? null, required: true },
    { no: "8", label: "Applicant address line 2", value: a.address2 ?? null, required: false },
    { no: "8", label: "City", value: a.city ?? null, required: true },
    { no: "8", label: "State", value: a.state ?? null, required: true },
    { no: "8", label: "Country", value: a.country ?? null, required: true },
    { no: "8", label: "ZIP code", value: a.zip ?? null, required: true },
    { no: "9a", label: "Responsible official telephone", value: o.phone ?? null, required: true },
    { no: "9b", label: "Responsible official fax", value: o.fax ?? null, required: false },
    { no: "9c", label: "Responsible official email", value: o.email ?? null, required: true },
    { no: "10", label: "Responsible official typed name", value: o.name ?? null, required: true },
    { no: "10", label: "Responsible official title", value: o.title ?? null, required: true },
  ];
  const secondary: Array<{ brand: string; established_name: string | null }> = [];
  for (const id of pkg.secondary_brand_ids ?? []) {
    const b = await tdb.get<{ name: string; molecule: string | null }>(
      "SELECT b.name, m.inn_name AS molecule FROM brands b LEFT JOIN molecules m ON m.id = b.molecule_id WHERE b.id = ?", [Number(id)],
    );
    if (b) secondary.push({ brand: b.name, established_name: b.molecule });
  }
  return { fields, secondary };
}

export async function checklist(tdb: TenantDb, pkg: PackageRow) {
  const { fields } = await formFields(tdb, pkg);
  const pieces = await collectPieces(tdb, pkg);
  const missing = fields.filter((f) => f.required && !f.value).map((f) => ({ no: f.no, label: f.label }));
  const missingPieceFields = pieces.included.flatMap((p) => [
    ...(p.material_id ? [] : [{ document_id: p.document_id, document_number: p.document_number, field: "7d Material ID" }]),
    ...(p.material_type ? [] : [{ document_id: p.document_id, document_number: p.document_number, field: "7b Material type" }]),
  ]);
  const blockers: string[] = [];
  if (pkg.country_code !== "US") blockers.push("Country must be United States.");
  if (pkg.brand_id === null) blockers.push("Choose the package's primary product.");
  if (pieces.blocking.length > 0) blockers.push(`${pieces.blocking.length} document(s) in the binder are not approved — remove them or turn off approved-only enforcement.`);
  if (pieces.included.length === 0) blockers.push("No documents of this product are filed in the binder.");
  return {
    can_generate: blockers.length === 0,
    blockers,
    missing_fields: missing,
    missing_piece_fields: missingPieceFields,
    pieces: pieces.included,
    ignored: pieces.ignored,
    blocking: pieces.blocking,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface FormInputs {
  package_id: number;
  binder_id: number;
  binder_name: string;
  version_no: number;
  generated_at: string;
  generated_by_name: string | null;
  package_kind: string;
  country_code: string;
  fields: FormField[];
  secondary_products: Array<{ brand: string; established_name: string | null }>;
  pieces: Piece[];
  ignored: ExcludedPiece[];
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Every field value, provided or not — always produced; the fallback when the PDF fails. */
export function renderXml(inp: FormInputs): string {
  const field = (f: FormField) =>
    `    <Field number="${xmlEscape(f.no)}" label="${xmlEscape(f.label)}" required="${f.required}" status="${f.value ? "provided" : "not_provided"}">${f.value ? xmlEscape(f.value) : ""}</Field>`;
  const piece = (p: Piece, i: number) => [
    `    <Piece sequence="${i + 1}" documentId="${p.document_id}" documentNumber="${xmlEscape(p.document_number)}" version="${xmlEscape(p.version_label ?? "")}" bound="${p.bound}" approved="${p.approved}">`,
    `      <ProfessionalOrConsumer>${xmlEscape(inp.fields.find((f) => f.no === "7a")?.value ?? "")}</ProfessionalOrConsumer>`,
    `      <MaterialType status="${p.material_type ? "provided" : "not_provided"}">${xmlEscape(p.material_type ?? "")}</MaterialType>`,
    `      <DisseminationDate>${xmlEscape(p.dissemination_date ?? "")}</DisseminationDate>`,
    `      <MaterialId status="${p.material_id ? "provided" : "not_provided"}">${xmlEscape(p.material_id ?? "")}</MaterialId>`,
    `      <Description>${xmlEscape(p.title)}</Description>`,
    "    </Piece>",
  ].join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- ${xmlEscape(PDF_DISCLAIMER)} -->`,
    `<Form2253DataSheet packageId="${inp.package_id}" binderId="${inp.binder_id}" version="${inp.version_no}" generatedAt="${xmlEscape(inp.generated_at)}" country="${xmlEscape(inp.country_code)}" packageKind="${xmlEscape(inp.package_kind)}">`,
    `  <Title>${xmlEscape(PDF_TITLE)}</Title>`,
    `  <Disclaimer>${xmlEscape(PDF_DISCLAIMER)}</Disclaimer>`,
    `  <Binder>${xmlEscape(inp.binder_name)}</Binder>`,
    "  <Fields>",
    ...inp.fields.map(field),
    "  </Fields>",
    `  <Pieces count="${inp.pieces.length}">`,
    ...inp.pieces.map(piece),
    "  </Pieces>",
    "  <SecondaryProducts>",
    ...inp.secondary_products.map((s) => `    <Product establishedName="${xmlEscape(s.established_name ?? "")}">${xmlEscape(s.brand)}</Product>`),
    "  </SecondaryProducts>",
    "  <IgnoredDocuments>",
    ...inp.ignored.map((x) => `    <Document documentId="${x.document_id}" documentNumber="${xmlEscape(x.document_number)}" reason="${xmlEscape(x.reason)}" />`),
    "  </IgnoredDocuments>",
    "</Form2253DataSheet>",
    "",
  ].join("\n");
}

/** Replace characters the standard (WinAnsi) PDF fonts cannot encode. */
function winAnsiSafe(font: PDFFont, s: string, cache: Map<string, string>): string {
  let out = "";
  for (const ch of s.replace(/[\r\n\t]+/g, " ")) {
    let mapped = cache.get(ch);
    if (mapped === undefined) {
      try { font.widthOfTextAtSize(ch, 10); mapped = ch; } catch { mapped = "?"; }
      cache.set(ch, mapped);
    }
    out += mapped;
  }
  return out;
}

function wrap(font: PDFFont, s: string, size: number, width: number): string[] {
  const words = s.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) <= width) { cur = next; continue; }
    if (cur) lines.push(cur);
    // A single over-long word is hard-cut.
    let word = w;
    while (font.widthOfTextAtSize(word, size) > width && word.length > 1) {
      let cut = word.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > width) cut--;
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    cur = word;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

/** The data sheet as a PDF (pdf-lib). Throws on any rendering problem. */
export async function renderPdf(inp: FormInputs): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(PDF_TITLE);
  pdf.setSubject(PDF_DISCLAIMER);
  pdf.setProducer("Sciagen CMS");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const cache = new Map<string, string>();
  const safe = (s: string) => winAnsiSafe(font, s, cache);
  const W = 612; const H = 792; const M = 40;
  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;
  const newPage = (heading: string) => {
    page = pdf.addPage([W, H]);
    pages.push(page);
    y = H - M;
    for (const line of wrap(bold, safe(PDF_TITLE), 11, W - 2 * M)) {
      page.drawText(line, { x: M, y: y - 11, size: 11, font: bold });
      y -= 14;
    }
    page.drawText(safe(heading), { x: M, y: y - 12, size: 10, font: bold, color: rgb(0.2, 0.2, 0.2) });
    y -= 18;
    page.drawText(safe(`Package: ${inp.binder_name} · Data sheet version ${inp.version_no} · Generated ${inp.generated_at}${inp.generated_by_name ? ` by ${inp.generated_by_name}` : ""}`), {
      x: M, y: y - 9, size: 8, font, color: rgb(0.35, 0.35, 0.35),
    });
    y -= 18;
  };
  const line = (label: string, value: string | null, required: boolean) => {
    const v = value ? value : required ? NOT_PROVIDED : "";
    const labelLines = wrap(bold, safe(label), 9, 200);
    const valueLines = wrap(font, safe(v), 9, W - 2 * M - 210);
    const rows = Math.max(labelLines.length, valueLines.length);
    labelLines.forEach((l, i) => page.drawText(l, { x: M, y: y - 9 - i * 11, size: 9, font: bold }));
    valueLines.forEach((l, i) => page.drawText(l, {
      x: M + 210, y: y - 9 - i * 11, size: 9, font: !value && required ? bold : font,
      color: !value && required ? rgb(0.75, 0.1, 0.1) : rgb(0, 0, 0),
    }));
    y -= rows * 11 + 5;
  };
  const cols = [
    { title: "7a Prof./Consumer", w: 72 },
    { title: "7b Material type", w: 96 },
    { title: "7c Dissemination", w: 70 },
    { title: "7d Material ID", w: 90 },
    { title: "7e Description", w: W - 2 * M - 72 - 96 - 70 - 90 },
  ];
  const tableHeader = () => {
    let x = M;
    page.drawRectangle({ x: M, y: y - 14, width: W - 2 * M, height: 14, color: rgb(0.92, 0.92, 0.92) });
    for (const c of cols) { page.drawText(safe(c.title), { x: x + 2, y: y - 10, size: 7.5, font: bold }); x += c.w; }
    y -= 16;
  };
  const audience = inp.fields.find((f) => f.no === "7a")?.value ?? null;
  const pieceRow = (p: Piece) => {
    const cells: Array<{ text: string; missing: boolean }> = [
      { text: audience ?? NOT_PROVIDED, missing: !audience },
      { text: p.material_type ?? NOT_PROVIDED, missing: !p.material_type },
      { text: p.dissemination_date ?? "", missing: false },
      { text: p.material_id ?? NOT_PROVIDED, missing: !p.material_id },
      { text: `${p.title} (${p.document_number}${p.version_label ? ` v${p.version_label}` : ""})`, missing: false },
    ];
    const wrapped = cells.map((c, i) => wrap(c.missing ? bold : font, safe(c.text), 7.5, cols[i]!.w - 4));
    const rows = Math.max(...wrapped.map((w) => w.length));
    let x = M;
    wrapped.forEach((lines, i) => {
      lines.forEach((l, j) => page.drawText(l, {
        x: x + 2, y: y - 8 - j * 9, size: 7.5, font: cells[i]!.missing ? bold : font,
        color: cells[i]!.missing ? rgb(0.75, 0.1, 0.1) : rgb(0, 0, 0),
      }));
      x += cols[i]!.w;
    });
    y -= rows * 9 + 4;
    page.drawLine({ start: { x: M, y: y + 1 }, end: { x: W - M, y: y + 1 }, thickness: 0.3, color: rgb(0.8, 0.8, 0.8) });
  };

  // ---- main sheet --------------------------------------------------------------
  newPage("Main sheet");
  for (const f of inp.fields.filter((x) => ["1", "2", "3", "4", "5", "6"].includes(x.no))) line(`${f.no}. ${f.label}`, f.value, f.required);
  line("Submission type (informational)", inp.package_kind.replace(/_/g, " "), false);
  y -= 4;
  page.drawText(safe(`7. Materials being submitted (${inp.pieces.length} piece${inp.pieces.length === 1 ? "" : "s"}; first ${Math.min(MAIN_SHEET_PIECES, inp.pieces.length)} shown here)`), { x: M, y: y - 10, size: 9.5, font: bold });
  y -= 16;
  tableHeader();
  for (const p of inp.pieces.slice(0, MAIN_SHEET_PIECES)) pieceRow(p);
  if (inp.pieces.length > MAIN_SHEET_PIECES) {
    page.drawText(safe(`Continued on the continuation page(s): pieces ${MAIN_SHEET_PIECES + 1}–${inp.pieces.length}.`), { x: M, y: y - 9, size: 8, font });
    y -= 14;
  }
  y -= 4;
  const comments = inp.fields.find((f) => f.no === "C");
  line("Comments", comments?.value ?? null, false);
  for (const f of inp.fields.filter((x) => ["8", "9a", "9b", "9c", "10"].includes(x.no))) line(`${f.no}. ${f.label}`, f.value, f.required);

  // ---- continuation pages -------------------------------------------------------
  const rest = inp.pieces.slice(MAIN_SHEET_PIECES);
  for (let i = 0; i < rest.length; i += CONTINUATION_ROWS) {
    const chunk = rest.slice(i, i + CONTINUATION_ROWS);
    newPage(`Continuation sheet — materials ${MAIN_SHEET_PIECES + i + 1}–${MAIN_SHEET_PIECES + i + chunk.length}`);
    tableHeader();
    for (const p of chunk) {
      if (y < M + 60) { newPage("Continuation sheet (continued)"); tableHeader(); }
      pieceRow(p);
    }
  }

  // ---- supplementary sheet: additional products ---------------------------------
  if (inp.secondary_products.length > 0) {
    newPage("Supplementary sheet — additional products in this submission");
    for (const s of inp.secondary_products) line(`Proprietary name: ${s.brand}`, s.established_name ? `Established name: ${s.established_name}` : `Established name: ${NOT_PROVIDED}`, false);
  }

  // ---- footer on EVERY page -----------------------------------------------------
  pages.forEach((p, i) => {
    const lines = wrap(bold, safe(PDF_DISCLAIMER), 8, W - 2 * M - 60);
    lines.forEach((l, j) => p.drawText(l, { x: M, y: 22 + (lines.length - 1 - j) * 10, size: 8, font: bold, color: rgb(0.7, 0.1, 0.1) }));
    p.drawText(`Page ${i + 1} of ${pages.length}`, { x: W - M - 50, y: 22, size: 8, font });
  });
  return Buffer.from(await pdf.save());
}

// ---------------------------------------------------------------------------
// Generate
// ---------------------------------------------------------------------------

export interface FormRow {
  id: number;
  package_id: number;
  version_no: number;
  generated_by: number;
  generated_by_name?: string | null;
  generated_at: string;
  document_count: number;
  pdf_path: string | null;
  xml_path: string;
  storage_provider: string;
  status: "generated" | "xml_only";
  error_message: string | null;
}

export async function listForms(tdb: TenantDb, packageId: number): Promise<FormRow[]> {
  return tdb.all<FormRow>(
    `SELECT f.id, f.package_id, f.version_no, f.generated_by, u.name AS generated_by_name, f.generated_at, f.document_count,
            f.pdf_path, f.xml_path, f.storage_provider, f.status, f.error_message
       FROM compliance_package_forms f LEFT JOIN users u ON u.id = f.generated_by
      WHERE f.package_id = ? ORDER BY f.version_no DESC`,
    [packageId],
  );
}

async function assertCanUsePackage(tdb: TenantDb, userId: number, pkg: PackageRow): Promise<number[]> {
  const binder = await getBinder(tdb, pkg.binder_id);
  if (!binder) throw new ComplianceError("binder_not_found", "The package binder no longer exists.", 404);
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canManagePackage(tdb, userId, effectiveRoleIds, binder.created_by))) {
    throw new ComplianceError("forbidden", "Only a tenant admin or the binder's creator can generate or download this package's Form 2253 data sheet.", 403);
  }
  return effectiveRoleIds;
}

async function assertReadsAll(tdb: TenantDb, userId: number, roleIds: number[], ids: number[]): Promise<void> {
  let unreadable = 0;
  for (const id of ids) {
    const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
    if (!doc || !(await canRead(tdb, roleIds, doc, userId))) unreadable++;
  }
  if (unreadable > 0) {
    throw new ComplianceError("forbidden", `You cannot view ${unreadable} of the documents in this package, so you cannot generate or download its data sheet.`, 403);
  }
}

export async function generateForm(
  rawDb: Db,
  tenantId: number,
  userId: number,
  packageId: number,
  opts: { pdfRenderer?: (inp: FormInputs) => Promise<Buffer>; ipAddress?: string | null; userAgent?: string | null } = {},
): Promise<{ form: FormRow; included: Piece[]; ignored: ExcludedPiece[] }> {
  const tdb = getTenantDb(rawDb, tenantId);
  await assertComplianceEnabled(tdb);
  const pkg = await getPackage(tdb, packageId);
  if (!pkg) throw new ComplianceError("package_not_found", "That compliance package does not exist.", 404);
  const roleIds = await assertCanUsePackage(tdb, userId, pkg);
  if (pkg.country_code !== "US") throw new ComplianceError("country_must_be_us", "Country must be United States.", 409);
  if (pkg.brand_id === null) throw new ComplianceError("product_required", "Choose the package's primary product first.", 409);
  const { included, ignored, blocking } = await collectPieces(tdb, pkg);
  if (blocking.length > 0) {
    throw new ComplianceError(
      "unapproved_pieces",
      "Only approved (steady-state) documents can be transmitted. Remove these from the binder, or turn off approved-only enforcement for this package.",
      409,
      { documents: blocking },
    );
  }
  if (included.length === 0) throw new ComplianceError("no_pieces", "No documents of this package's product are filed in the binder.", 409);
  await assertReadsAll(tdb, userId, roleIds, included.map((p) => p.document_id));

  const binder = (await getBinder(tdb, pkg.binder_id))!;
  const { fields, secondary } = await formFields(tdb, pkg);
  const userName = (await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [userId]))?.name ?? null;
  const next = Number((await tdb.get<{ n: number | null }>(
    "SELECT MAX(version_no) AS n FROM compliance_package_forms WHERE package_id = ?", [packageId],
  ))?.n ?? 0) + 1;
  const inputs: FormInputs = {
    package_id: pkg.id, binder_id: binder.id, binder_name: binder.name, version_no: next,
    generated_at: new Date().toISOString(), generated_by_name: userName,
    package_kind: pkg.package_kind, country_code: pkg.country_code,
    fields, secondary_products: secondary, pieces: included, ignored,
  };
  const xml = renderXml(inputs);
  let pdf: Buffer | null = null;
  let error: string | null = null;
  try {
    pdf = await (opts.pdfRenderer ?? renderPdf)(inputs);
  } catch (e) {
    error = `PDF rendering failed; the XML data file was produced instead. (${(e as Error).message})`.slice(0, 1000);
  }
  const driver = await getStorageDriver(tenantId, tdb);
  const base = `compliance/${tenantId}/${packageId}/form2253-v${next}`;
  await driver.write(`${base}.xml`, Buffer.from(xml, "utf8"));
  if (pdf) await driver.write(`${base}.pdf`, pdf);
  const res = await tdb.run(
    `INSERT INTO compliance_package_forms
       (package_id, version_no, generated_by, document_count, inputs_snapshot, pdf_path, xml_path, storage_provider, status, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [packageId, next, userId, included.length, JSON.stringify(inputs), pdf ? `${base}.pdf` : null, `${base}.xml`,
      driver.provider, pdf ? "generated" : "xml_only", error],
  );
  const form = (await tdb.get<FormRow>("SELECT * FROM compliance_package_forms WHERE id = ?", [Number(res.lastInsertRowid)]))!;
  await writeAudit(rawDb, {
    actorId: userId, actorType: "user", tenantId, module: "documents",
    action: "compliance_package.form_generated", targetType: "compliance_package", targetId: packageId,
    after: {
      form_id: form.id, version_no: next, status: form.status, documents: included.map((p) => ({ id: p.document_id, version: p.version_label })),
      ignored: ignored.length, missing_fields: fields.filter((f) => f.required && !f.value).map((f) => `${f.no} ${f.label}`),
    },
    ipAddress: opts.ipAddress ?? null, userAgent: opts.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return { form, included, ignored };
}

/** Read one generated file (audited). Same access rule as generation. */
export async function readFormFile(
  rawDb: Db, tenantId: number, userId: number, packageId: number, formId: number, kind: "pdf" | "xml",
  ctx: { ipAddress?: string | null; userAgent?: string | null } = {},
): Promise<{ buffer: Buffer; fileName: string; mime: string }> {
  const tdb = getTenantDb(rawDb, tenantId);
  await assertComplianceEnabled(tdb);
  const pkg = await getPackage(tdb, packageId);
  if (!pkg) throw new ComplianceError("package_not_found", "That compliance package does not exist.", 404);
  const roleIds = await assertCanUsePackage(tdb, userId, pkg);
  const form = await tdb.get<FormRow & { inputs_snapshot: FormInputs }>(
    "SELECT * FROM compliance_package_forms WHERE id = ? AND package_id = ?", [formId, packageId],
  );
  if (!form) throw new ComplianceError("form_not_found", "That data sheet does not exist.", 404);
  await assertReadsAll(tdb, userId, roleIds, (form.inputs_snapshot?.pieces ?? []).map((p) => p.document_id));
  const path = kind === "pdf" ? form.pdf_path : form.xml_path;
  if (!path) throw new ComplianceError("form_file_missing", "No PDF was produced for this version (see the XML data file).", 404);
  const driver = await getStorageDriver(tenantId, tdb);
  const buffer = await driver.read(path);
  await writeAudit(rawDb, {
    actorId: userId, actorType: "user", tenantId, module: "documents",
    action: "compliance_package.form_downloaded", targetType: "compliance_package", targetId: packageId,
    after: { form_id: formId, version_no: form.version_no, kind }, ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return {
    buffer,
    fileName: `form2253-data-sheet-package${packageId}-v${form.version_no}.${kind}`,
    mime: kind === "pdf" ? "application/pdf" : "application/xml",
  };
}

// ---------------------------------------------------------------------------
// Bulk jobs: create a package binder from a selection; generate a data sheet
// ---------------------------------------------------------------------------

interface CreatePrepared { binderId: number; packageId: number; brandIds: Set<number>; enforce: boolean; generate: boolean }

registerBulkExecutor<CreatePrepared>("compliance_package_create", {
  prepare: async (ctx, params) => {
    try {
      await assertComplianceEnabled(ctx.tdb);
      const fields = await validatePackageFields(ctx.tdb, (params.package ?? {}) as Record<string, unknown>);
      if (typeof fields.brand_id !== "number") throw new ComplianceError("product_required", "Choose the primary product.");
      const actor = { actorId: ctx.userId, tenantId: ctx.tenantId, ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api" as const };
      const binder = await createBinder(ctx.tdb, {
        name: String(params.binder_name ?? ""), parentBinderId: null, createdBy: ctx.userId,
        defaults: { brandId: fields.brand_id as number, targetCountry: "US" },
      });
      await writeAudit(ctx.rawDb, {
        ...actor, actorType: "user", module: "documents", action: "document.binder.create",
        targetType: "document_binders", targetId: binder.id, after: { name: binder.name, compliance_package: true },
      }).catch(() => undefined);
      const pkg = await createPackage(ctx.tdb, ctx.rawDb, actor, binder.id, { ...(params.package as Record<string, unknown>), country_code: "US" });
      return {
        binderId: binder.id, packageId: pkg.id, enforce: pkg.enforce_steady_state, generate: params.generate === true,
        brandIds: new Set([pkg.brand_id!, ...(pkg.secondary_brand_ids ?? []).map(Number)]),
      };
    } catch (e) {
      if (e instanceof ComplianceError) throw new BulkJobRejectedError(e.code, e.message, e.status);
      if (e instanceof BinderValidationError) throw new BulkJobRejectedError(e.code, e.message, 400);
      throw e;
    }
  },
  step: async (ctx, documentId, p) => {
    const doc = await ctx.tdb.get<DocumentRow & { material_id: string | null }>("SELECT * FROM documents WHERE id = ?", [documentId]);
    if (!doc) return { document_id: documentId, ok: false, error: "not_found", status: 404 };
    if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) return { document_id: documentId, ok: false, error: "forbidden", status: 403 };
    if (doc.brand_id === null) {
      return { document_id: documentId, ok: false, error: "no_product", status: 400, message: "It has no product — ignored." };
    }
    if (!p.brandIds.has(Number(doc.brand_id))) {
      return { document_id: documentId, ok: false, error: "product_mismatch", status: 400, message: "Its product is not one of this package's products — ignored." };
    }
    if (p.enforce) {
      const v = await ctx.tdb.get("SELECT id FROM document_versions WHERE document_id = ? AND version_status = 'steady_state' LIMIT 1", [documentId]);
      const expired = Number(doc.is_expired) === 1 || (doc.expires_at != null && new Date(doc.expires_at).getTime() < Date.now());
      const state = await ctx.tdb.get<{ slug: string | null }>(
        "SELECT ds.slug FROM stages st LEFT JOIN document_states ds ON ds.id = st.document_state_id WHERE st.id = ?", [doc.current_stage_id]);
      const reason = !v ? "not_approved" : doc.is_disabled === 1 ? "archived" : expired ? "expired" : state?.slug === "withdrawn" ? "withdrawn" : null;
      if (reason) {
        return { document_id: documentId, ok: false, error: reason, status: 409, message: `Not added: ${reason.replace("_", " ")} — only approved (steady-state) documents go into a package that enforces it.` };
      }
    }
    const created = await addDocumentToBinder(ctx.tdb, { binderId: p.binderId, documentId, addedBy: ctx.userId, userRoleIds: ctx.effectiveRoleIds });
    if (created) {
      await auditBinderMembership(ctx.rawDb, { actorId: ctx.userId, tenantId: ctx.tenantId, ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api" }, {
        action: "document.binder.add_document", binderId: p.binderId, documentId, after: { via: "compliance_package_create" },
      });
      await notifyBinderMembershipChange(ctx.rawDb, ctx.tenantId, {
        change: "filed", documentId, actorId: ctx.userId, binderId: p.binderId,
      });
    }
    return { document_id: documentId, ok: true, note: "added" };
  },
  finalize: async (ctx, _job, p, totals) => {
    let generated: { version_no: number; status: string } | null = null;
    let generateError: string | null = null;
    if (p.generate && totals.succeeded > 0) {
      try {
        const out = await generateForm(ctx.rawDb, ctx.tenantId, ctx.userId, p.packageId, { ipAddress: ctx.ipAddress, userAgent: ctx.userAgent });
        generated = { version_no: out.form.version_no, status: out.form.status };
      } catch (e) {
        generateError = (e as Error).message;
      }
    }
    return {
      binder_id: p.binderId,
      package_id: p.packageId,
      generated,
      generate_error: generateError,
      link_url: `/app/binders/${p.binderId}`,
      notification_message: `Compliance package binder created: ${totals.succeeded} document(s) added, ${totals.failed} not added.`
        + (generated ? ` Form 2253 data sheet version ${generated.version_no} generated.` : "")
        + (generateError ? ` Data sheet not generated: ${generateError}` : ""),
    };
  },
});

registerBulkExecutor<number>("compliance_package_generate", {
  prepare: async (ctx, params) => {
    const id = Number(params.package_id);
    if (!Number.isInteger(id) || id <= 0) throw new BulkJobRejectedError("invalid_params", "package_id is required");
    try {
      await assertComplianceEnabled(ctx.tdb);
    } catch (e) {
      throw new BulkJobRejectedError((e as ComplianceError).code, (e as Error).message, 403);
    }
    return id;
  },
  runAll: async (ctx, packageId, _params, record) => {
    const pkg = await getPackage(ctx.tdb, packageId);
    try {
      const out = await generateForm(ctx.rawDb, ctx.tenantId, ctx.userId, packageId, { ipAddress: ctx.ipAddress, userAgent: ctx.userAgent });
      for (const p of out.included) await record({ document_id: p.document_id, ok: true, note: `included v${p.version_label ?? "?"}`, document_number: p.document_number });
      for (const x of out.ignored) await record({ document_id: x.document_id, ok: false, error: x.reason, message: "Ignored: its product is not one of this package's products.", document_number: x.document_number });
      return {
        package_id: packageId, form_id: out.form.id, version_no: out.form.version_no, status: out.form.status,
        link_url: pkg ? `/app/binders/${pkg.binder_id}` : undefined,
        notification_message: `Form 2253 data sheet version ${out.form.version_no} generated with ${out.included.length} piece(s)`
          + (out.form.status === "xml_only" ? " — PDF rendering failed, the XML data file was produced." : "."),
      };
    } catch (e) {
      if (e instanceof ComplianceError) {
        const details = e.details as { documents?: ExcludedPiece[] } | undefined;
        for (const d of details?.documents ?? []) await record({ document_id: d.document_id, ok: false, error: d.reason, message: `Blocks generation: ${d.reason.replace("_", " ")}.`, document_number: d.document_number });
        return {
          package_id: packageId, error: e.code, link_url: pkg ? `/app/binders/${pkg.binder_id}` : undefined,
          notification_message: `Form 2253 data sheet not generated: ${e.message}`,
        };
      }
      throw e;
    }
  },
});
