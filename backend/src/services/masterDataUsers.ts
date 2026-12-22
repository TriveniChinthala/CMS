/**
 * Master-Data Uploader — custom USERS entity.
 *
 * Users don't fit the generic table-driven engine: the sheet mixes user
 * columns with relational assignments (Roles, Divisions, Manager, Brand
 * Scope) and NEW users need a generated temp password (bcrypt) returned in
 * the import result. Reuses the shared parse/workbook helpers from
 * masterData.ts and the provisioning helpers shared with routes/admin/users.
 *
 * Rules (per spec):
 *  - Natural key = email. Existing users NEVER get their password reset.
 *  - Roles / Divisions are ADDITIVE only — nothing is ever removed here.
 *  - Manager is resolved in a second pass (managers may appear in the same
 *    file); self-manager and manager cycles are rejected.
 *  - Import is all-or-nothing; a system_audit_log entry records the bulk
 *    identity change.
 */
import { type Db, withTransaction } from "../db/pg/index.js";
import bcrypt from "bcryptjs";
import {
  type ColumnSpec,
  type ParsedRow,
  type ValidationReport,
  type RowReport,
  BlockingErrors,
  parseWithSpecs,
  buildWorkbookFromSpecs,
  type TemplateList,
} from "./masterData";
import { BCRYPT_COST, genTempPassword, isEmail } from "./userProvisioning";
import { writeAudit } from "./audit";

export const USERS_ENTITY = {
  slug: "users",
  label: "Users",
  uiNote:
    "New users get a generated temp password returned after import — download and distribute it " +
    "(for SSO users it is a placeholder). Existing users (matched by email) never have their " +
    "password reset. Roles and Divisions are ADDITIVE: roles not listed are NOT removed — " +
    "removing access stays a deliberate action on the Users admin page.",
} as const;

// Sheet columns. `column` keys are internal names, not raw table columns.
const USER_SPECS: ColumnSpec[] = [
  {
    column: "email",
    header: "Email",
    type: "TEXT",
    required: true,
    isNaturalKey: true,
    jsonArray: false,
    help: "Natural key. An existing email updates that user; a new email creates one. Passwords are never exported or imported.",
  },
  {
    column: "name",
    header: "Name",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    help: "Display name. Blank keeps the current name on an existing user.",
  },
  {
    column: "status",
    header: "Status",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    allowedValues: ["active", "inactive"],
    help: "active or inactive. Inactive users cannot log in.",
  },
  {
    column: "designer_type",
    header: "Designer Type",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    allowedValues: ["internal", "external"],
    help: "internal, external, or blank.",
  },
  {
    column: "manager_email",
    header: "Manager",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    listKey: "user_emails",
    help: "Another user's email. Managers may appear later in the same file. Self-manager and cycles are rejected.",
  },
  {
    column: "roles",
    header: "Roles",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    help: "Semicolon-separated role slugs or names. Listed roles are ADDED; roles not listed are never removed. See Reference Lists.",
  },
  {
    column: "divisions",
    header: "Divisions",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    help: "Required for new users — semicolon-separated division names (use \"Common\" for cross-division). Listed divisions are ADDED, never removed.",
  },
  {
    column: "brand_scope",
    header: "Brand Scope",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    help: "Optional semicolon-separated brand names. When set, roles assigned by this row are scoped to those brands. See Reference Lists.",
  },
  {
    column: "timezone",
    header: "Timezone",
    type: "TEXT",
    required: false,
    isNaturalKey: false,
    jsonArray: false,
    help: "IANA timezone, e.g. Asia/Kolkata. Blank keeps the current value.",
  },
];

const USERS_TEMPLATE_NOTES: readonly string[] = [
  "Email is the natural key: an existing user with the same email is UPDATED; otherwise a new user is created.",
  "Do NOT include a password column. New users get a generated temp password returned in the import result (placeholder for SSO users). Existing users never have their password reset.",
  "Status: active or inactive (inactive users cannot log in).",
  "Manager: another user's email. Managers may appear in the same file (any row). Self-manager and manager cycles are rejected.",
  "Roles: semicolon-separated role slugs OR names (e.g. \"medical-reviewer; Brand Manager\"). Listed roles are ADDED if missing; roles not listed are never removed by this upload.",
  "Divisions: REQUIRED for new users — semicolon-separated division names (use \"Common\" for cross-division users). Optional for existing users; listed divisions are ADDED, never removed.",
  "Brand Scope: optional semicolon-separated brand names. When set, the roles assigned by this row are scoped to those brands.",
  "Roles and Divisions must already exist — import those entities first.",
];

const USERS_BLANK_NOTES: readonly string[] = [
  ...USERS_TEMPLATE_NOTES,
  "The data sheet shows one example row — replace it. Reference Lists still list current users, roles, divisions and brands for the dropdowns.",
];

const USERS_DATA_NOTES: readonly string[] = [
  ...USERS_TEMPLATE_NOTES,
  "The data sheet is filled with this tenant's current users. Passwords are never exported. Use the column-header filter to keep only the rows you want.",
];

export async function buildUsersTemplate(
  db: Db,
  tenantId: number,
  opts?: { includeData?: boolean },
): Promise<Buffer> {
  const includeData = opts?.includeData === true;
  const lists: TemplateList[] = [
    {
      key: "user_emails",
      title: "User emails",
      values: ((await db.all(
        "SELECT email AS v FROM users WHERE tenant_id = ? AND email IS NOT NULL AND email <> '' ORDER BY email",
        [tenantId],
      )) as { v: string }[]).map((r) => String(r.v)),
    },
    {
      key: "roles",
      title: "Roles",
      values: ((await db.all(
        "SELECT slug AS v FROM roles WHERE tenant_id = ? ORDER BY slug",
        [tenantId],
      )) as { v: string }[]).map((r) => String(r.v)),
    },
    {
      key: "divisions",
      title: "Divisions",
      values: ((await db.all(
        "SELECT name AS v FROM divisions WHERE tenant_id = ? ORDER BY name",
        [tenantId],
      )) as { v: string }[]).map((r) => String(r.v)),
    },
    {
      key: "brands",
      title: "Brands",
      values: ((await db.all(
        "SELECT name AS v FROM brands WHERE tenant_id = ? ORDER BY name",
        [tenantId],
      )) as { v: string }[]).map((r) => String(r.v)),
    },
  ];
  return buildWorkbookFromSpecs(
    USER_SPECS,
    USERS_ENTITY.label,
    {
      email: "asha.rao@example.com",
      name: "Asha Rao",
      status: "active",
      designer_type: "",
      manager_email: "manager@example.com",
      roles: "medical-reviewer; brand-manager",
      divisions: "Oncology",
      brand_scope: "",
      timezone: "Asia/Kolkata",
    },
    includeData ? USERS_DATA_NOTES : USERS_BLANK_NOTES,
    includeData ? await exportUserRows(db, tenantId) : [],
    lists,
    USERS_ENTITY.uiNote,
    includeData,
  );
}

function parseScopeBrandIds(raw: unknown): number[] {
  if (raw == null || raw === "" || raw === "{}") return [];
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return []; }
  }
  if (obj && typeof obj === "object" && Array.isArray((obj as { brand_ids?: unknown }).brand_ids)) {
    return (obj as { brand_ids: unknown[] }).brand_ids
      .map((v) => Number(v))
      .filter((n) => Number.isFinite(n));
  }
  return [];
}

async function exportUserRows(
  db: Db,
  tenantId: number,
): Promise<Array<Record<string, string | number>>> {
  const users = (await db.all(
    `SELECT u.id, u.email, u.name, u.status, u.designer_type, u.timezone,
            m.email AS manager_email
       FROM users u
       LEFT JOIN users m ON m.id = u.manager_user_id AND m.tenant_id = u.tenant_id
      WHERE u.tenant_id = ?
      ORDER BY u.id`,
    [tenantId],
  )) as Array<{
    id: number;
    email: string;
    name: string | null;
    status: string | null;
    designer_type: string | null;
    timezone: string | null;
    manager_email: string | null;
  }>;
  if (users.length === 0) return [];

  const roleRows = (await db.all(
    `SELECT ur.user_id, r.slug, ur.scope_json
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.tenant_id = ?
      ORDER BY r.slug`,
    [tenantId],
  )) as Array<{ user_id: number; slug: string; scope_json: unknown }>;

  const divisionRows = (await db.all(
    `SELECT ud.user_id, d.name
       FROM user_divisions ud
       JOIN divisions d ON d.id = ud.division_id
      WHERE ud.tenant_id = ?
      ORDER BY d.name`,
    [tenantId],
  )) as Array<{ user_id: number; name: string }>;

  const brands = (await db.all(
    "SELECT id, name FROM brands WHERE tenant_id = ?",
    [tenantId],
  )) as Array<{ id: number; name: string }>;
  const brandName = new Map(brands.map((b) => [b.id, b.name]));

  const rolesByUser = new Map<number, string[]>();
  const brandIdsByUser = new Map<number, Set<number>>();
  for (const row of roleRows) {
    const list = rolesByUser.get(row.user_id) ?? [];
    list.push(row.slug);
    rolesByUser.set(row.user_id, list);
    const ids = brandIdsByUser.get(row.user_id) ?? new Set<number>();
    for (const id of parseScopeBrandIds(row.scope_json)) ids.add(id);
    brandIdsByUser.set(row.user_id, ids);
  }

  const divisionsByUser = new Map<number, string[]>();
  for (const row of divisionRows) {
    const list = divisionsByUser.get(row.user_id) ?? [];
    list.push(row.name);
    divisionsByUser.set(row.user_id, list);
  }

  return users.map((u) => ({
    email: u.email,
    name: u.name ?? "",
    status: u.status === "active" ? "active" : "inactive",
    designer_type: u.designer_type ?? "",
    manager_email: u.manager_email ?? "",
    roles: (rolesByUser.get(u.id) ?? []).join("; "),
    divisions: (divisionsByUser.get(u.id) ?? []).join("; "),
    brand_scope: [...(brandIdsByUser.get(u.id) ?? [])]
      .map((id) => brandName.get(id))
      .filter((n): n is string => !!n)
      .join("; "),
    timezone: u.timezone ?? "",
  }));
}

export function getUserColumnSpecs(): ColumnSpec[] {
  return USER_SPECS;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

interface ResolvedUserRow extends ParsedRow {
  action: "insert" | "update" | "error";
  email: string;
  existingId: number | null;
  roleIds: number[];
  divisionIds: number[];
  brandIds: number[];
  managerEmail: string | null;
  /** "inactive" in the sheet maps to the app's "disabled" status. */
  dbStatus: string | null;
}

function splitList(v: unknown): string[] {
  if (v == null) return [];
  return String(v)
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const ROLE_LOOKUP_SQL = "SELECT id FROM roles WHERE tenant_id = ? AND (slug = ? OR name = ?)";
const DIVISION_LOOKUP_SQL = "SELECT id FROM divisions WHERE tenant_id = ? AND name = ?";
const BRAND_LOOKUP_SQL = "SELECT id FROM brands WHERE tenant_id = ? AND name = ?";
const USER_LOOKUP_SQL = "SELECT id, manager_user_id FROM users WHERE tenant_id = ? AND LOWER(email) = ?";
const DB_MANAGER_EMAIL_SQL =
  `SELECT LOWER(m.email) AS email FROM users u
      JOIN users m ON m.id = u.manager_user_id AND m.tenant_id = u.tenant_id
     WHERE u.tenant_id = ? AND LOWER(u.email) = ?`;

async function resolveUserRows(db: Db, tenantId: number, parsed: ParsedRow[]): Promise<ResolvedUserRow[]> {
  const seenEmails = new Map<string, number>(); // email → first rowNumber
  const rows: ResolvedUserRow[] = [];
  for (const p of parsed) {
    const errors = [...p.errors];
    const rawEmail = p.values.email == null ? "" : String(p.values.email).trim();
    let email = "";
    if (rawEmail && !isEmail(rawEmail)) {
      errors.push(`"Email": "${rawEmail}" is not a valid email address.`);
    } else {
      email = rawEmail.toLowerCase();
    }
    if (email) {
      const dup = seenEmails.get(email);
      if (dup != null) {
        errors.push(`Duplicate of row ${dup}: email "${email}" appears more than once in the file.`);
      } else {
        seenEmails.set(email, p.rowNumber);
      }
    }

    const roleIds: number[] = [];
    for (const token of splitList(p.values.roles)) {
      const role = (await db.get(ROLE_LOOKUP_SQL, [tenantId, token, token])) as { id: number } | undefined;
      if (!role) errors.push(`"Roles": no role with slug or name "${token}" exists. Import Roles first.`);
      else roleIds.push(role.id);
    }

    const divisionIds: number[] = [];
    for (const token of splitList(p.values.divisions)) {
      const div = (await db.get(DIVISION_LOOKUP_SQL, [tenantId, token])) as { id: number } | undefined;
      if (!div) errors.push(`"Divisions": no division named "${token}" exists.`);
      else divisionIds.push(div.id);
    }

    const brandIds: number[] = [];
    for (const token of splitList(p.values.brand_scope)) {
      const brand = (await db.get(BRAND_LOOKUP_SQL, [tenantId, token])) as { id: number } | undefined;
      if (!brand) errors.push(`"Brand Scope": no brand named "${token}" exists.`);
      else brandIds.push(brand.id);
    }
    if (brandIds.length > 0 && roleIds.length === 0) {
      errors.push(`"Brand Scope" requires at least one role in "Roles" to attach the scope to.`);
    }

    let managerEmail: string | null = null;
    const rawManager = p.values.manager_email == null ? "" : String(p.values.manager_email).trim();
    if (rawManager) {
      if (!isEmail(rawManager)) {
        errors.push(`"Manager": "${rawManager}" is not a valid email address.`);
      } else {
        managerEmail = rawManager.toLowerCase();
        if (managerEmail === email) {
          errors.push(`"Manager": a user cannot be their own manager.`);
        }
      }
    }

    const existing = email
      ? ((await db.get(USER_LOOKUP_SQL, [tenantId, email])) as { id: number; manager_user_id: number | null } | undefined)
      : undefined;

    // Division is mandatory for NEW users (existing users keep their current
    // division assignments when the column is blank — divisions are additive).
    if (!existing && divisionIds.length === 0) {
      errors.push(`"Divisions": at least one division is required for a new user (use "Common" for cross-division users).`);
    }

    const dbStatus =
      p.values.status == null
        ? null
        : String(p.values.status) === "inactive"
          ? "disabled"
          : "active";

    rows.push({
      ...p,
      errors,
      email,
      existingId: existing?.id ?? null,
      roleIds,
      divisionIds,
      brandIds,
      managerEmail,
      dbStatus,
      action: "insert", // finalized below
    });
  }

  // Manager existence: must be a user in the DB or an email in this file.
  const fileEmails = new Set(rows.filter((r) => r.email).map((r) => r.email));
  for (const r of rows) {
    if (!r.managerEmail) continue;
    if (fileEmails.has(r.managerEmail)) continue;
    const mgr = (await db.get(USER_LOOKUP_SQL, [tenantId, r.managerEmail])) as { id: number } | undefined;
    if (!mgr) {
      r.errors.push(
        `"Manager": no user with email "${r.managerEmail}" exists (and it does not appear in this file).`,
      );
    }
  }

  // Manager cycle detection across file edges + existing DB manager chains.
  // Edge map: email → manager email (file rows override DB for users in file).
  const fileEdge = new Map<string, string | null>();
  for (const r of rows) {
    if (!r.email) continue;
    // Manager column omitted/blank on an existing user leaves the DB value.
    fileEdge.set(r.email, r.managerEmail ?? null);
  }
  const nextManager = async (email: string): Promise<string | null> => {
    if (fileEdge.has(email)) {
      const m = fileEdge.get(email)!;
      if (m != null) return m;
      // Blank in file: existing users keep their DB manager.
      const dbm = (await db.get(DB_MANAGER_EMAIL_SQL, [tenantId, email])) as { email: string } | undefined;
      return dbm?.email ?? null;
    }
    const dbm = (await db.get(DB_MANAGER_EMAIL_SQL, [tenantId, email])) as { email: string } | undefined;
    return dbm?.email ?? null;
  };
  for (const r of rows) {
    if (!r.email || !r.managerEmail || r.errors.length > 0) continue;
    const visited = new Set<string>([r.email]);
    let cur: string | null = r.managerEmail;
    let hops = 0;
    while (cur && hops < 200) {
      if (visited.has(cur)) {
        r.errors.push(`"Manager": assigning "${r.managerEmail}" creates a manager cycle.`);
        break;
      }
      visited.add(cur);
      cur = await nextManager(cur);
      hops++;
    }
  }

  for (const r of rows) {
    r.action = r.errors.length > 0 ? "error" : r.existingId != null ? "update" : "insert";
  }
  return rows;
}

function toReport(rows: ResolvedUserRow[]): ValidationReport {
  const reportRows: RowReport[] = rows.map((r) => ({
    rowNumber: r.rowNumber,
    action: r.action,
    key: r.email || "(missing email)",
    errors: r.errors,
  }));
  return {
    entity: USERS_ENTITY.slug,
    totalRows: rows.length,
    inserts: rows.filter((r) => r.action === "insert").length,
    updates: rows.filter((r) => r.action === "update").length,
    errorRows: rows.filter((r) => r.action === "error").length,
    rows: reportRows,
  };
}

export async function validateUsersUpload(db: Db, tenantId: number, fileBuffer: Buffer): Promise<ValidationReport> {
  return toReport(await resolveUserRows(db, tenantId, parseWithSpecs(USER_SPECS, fileBuffer)));
}

// ---------------------------------------------------------------------------
// Import (all-or-nothing)
// ---------------------------------------------------------------------------

export interface UsersImportResult {
  entity: "users";
  inserted: number;
  updated: number;
  total: number;
  /** Temp passwords for NEW users only — shown once, downloadable in the UI. */
  tempPasswords: Array<{ email: string; tempPassword: string }>;
}

export async function importUsersUpload(
  db: Db,
  tenantId: number,
  fileBuffer: Buffer,
  ctx: { actorId: number | null },
): Promise<UsersImportResult | { report: ValidationReport }> {
  let inserted = 0;
  let updated = 0;
  const tempPasswords: Array<{ email: string; tempPassword: string }> = [];

  try {
    await withTransaction(async (tx) => {
    // Re-resolve INSIDE the transaction for a consistent snapshot.
    const rows = await resolveUserRows(tx, tenantId, parseWithSpecs(USER_SPECS, fileBuffer));
    if (rows.some((r) => r.action === "error")) {
      throw new BlockingErrors(toReport(rows));
    }

    // CMS-101: same per-tenant user cap as the single-user route (null =
    // unlimited). Seats are held by enabled users only, and a sheet can create,
    // disable and re-enable users at once, so the cap is checked on the result:
    // count before, apply, count again, and roll the whole batch back if it
    // ends past the cap having added seats.
    const tenantRow = (await tx.get("SELECT max_users FROM tenants WHERE id = ?", [tenantId])) as
      | { max_users: number | null }
      | undefined;
    const countEnabled = async (): Promise<number> =>
      ((await tx.get("SELECT COUNT(*) AS c FROM users WHERE tenant_id = ? AND status = 'active'", [tenantId])) as
        | { c: number }
        | undefined)?.c ?? 0;
    const enabledBefore = tenantRow?.max_users != null ? await countEnabled() : 0;

    const now = new Date().toISOString();
    const userIdByEmail = new Map<string, number>();

    // Pass 1 — insert/update users (no manager yet), roles, divisions, scope.
    for (const r of rows) {
      let userId: number;
      if (r.existingId != null) {
        // Existing user: update only provided fields. NEVER touch the password.
        const sets: string[] = [];
        const params: unknown[] = [];
        if (r.values.name != null) { sets.push("name = ?"); params.push(String(r.values.name)); }
        if (r.dbStatus != null) { sets.push("status = ?"); params.push(r.dbStatus); }
        if (r.values.designer_type != null) { sets.push("designer_type = ?"); params.push(String(r.values.designer_type)); }
        if (r.values.timezone != null) { sets.push("timezone = ?"); params.push(String(r.values.timezone)); }
        if (sets.length > 0) {
          params.push(tenantId, r.existingId);
          await tx.run(`UPDATE users SET ${sets.join(", ")} WHERE tenant_id = ? AND id = ?`, params);
        }
        userId = r.existingId;
        updated++;
      } else {
        // New user: generated temp password, bcrypt, password_changed_at set.
        const tempPw = genTempPassword();
        const hash = bcrypt.hashSync(tempPw, BCRYPT_COST);
        const result = await tx.run(
          `INSERT INTO users
             (tenant_id, email, name, password_hash, password_changed_at, status, designer_type, timezone)
           VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'Asia/Kolkata'))`,
          [
            tenantId,
            r.email,
            r.values.name == null ? null : String(r.values.name),
            hash,
            now,
            r.dbStatus ?? "active",
            r.values.designer_type == null ? null : String(r.values.designer_type),
            r.values.timezone == null ? null : String(r.values.timezone),
          ],
        );
        userId = Number(result.lastInsertRowid);
        tempPasswords.push({ email: r.email, tempPassword: tempPw });
        inserted++;
      }
      userIdByEmail.set(r.email, userId);

      // Roles — additive only.
      const scopeStr = r.brandIds.length > 0 ? JSON.stringify({ brand_ids: r.brandIds }) : null;
      for (const roleId of r.roleIds) {
        const existingAssign = (await tx.get(
          "SELECT id FROM user_roles WHERE tenant_id = ? AND user_id = ? AND role_id = ?",
          [tenantId, userId, roleId],
        )) as { id: number } | undefined;
        if (!existingAssign) {
          await tx.run(
            "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, ?)",
            [tenantId, userId, roleId, scopeStr ?? "{}"],
          );
        } else if (scopeStr != null) {
          // Brand Scope provided: set it on this row's role assignments.
          await tx.run(
            "UPDATE user_roles SET scope_json = ? WHERE tenant_id = ? AND id = ?",
            [scopeStr, tenantId, existingAssign.id],
          );
        }
      }

      // Divisions — additive only.
      for (const divisionId of r.divisionIds) {
        await tx.run(
          "INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
          [tenantId, userId, divisionId],
        );
      }
    }

    if (tenantRow?.max_users != null) {
      const enabledAfter = await countEnabled();
      if (enabledAfter > tenantRow.max_users && enabledAfter > enabledBefore) {
        throw new Error(`tenant_user_limit_reached: max ${tenantRow.max_users}`);
      }
    }

    // Pass 2 — managers (may reference users inserted above).
    for (const r of rows) {
      if (!r.managerEmail) continue;
      const managerId =
        userIdByEmail.get(r.managerEmail) ??
        ((await tx.get(
          "SELECT id FROM users WHERE tenant_id = ? AND LOWER(email) = ?",
          [tenantId, r.managerEmail],
        )) as { id: number } | undefined)?.id;
      if (managerId == null) {
        throw new Error(`Row ${r.rowNumber}: manager "${r.managerEmail}" could not be resolved.`);
      }
      const userId = userIdByEmail.get(r.email)!;
      if (managerId === userId) {
        throw new Error(`Row ${r.rowNumber}: a user cannot be their own manager.`);
      }
      await tx.run(
        "UPDATE users SET manager_user_id = ? WHERE tenant_id = ? AND id = ?",
        [managerId, tenantId, userId],
      );
    }

    // Post-write cycle check over the final DB state (defense in depth —
    // validation already rejects cycles, this guards concurrent edits).
    for (const userId of userIdByEmail.values()) {
      const visited = new Set<number>();
      let cur: number | null = userId;
      while (cur != null) {
        if (visited.has(cur)) {
          throw new Error("Import would create a manager cycle — no changes were applied.");
        }
        visited.add(cur);
        const next = (await tx.get(
          "SELECT manager_user_id FROM users WHERE tenant_id = ? AND id = ?",
          [tenantId, cur],
        )) as { manager_user_id: number | null } | undefined;
        cur = next?.manager_user_id ?? null;
      }
    }

    // Bulk identity change → system audit log (participates in this tx).
    await writeAudit(tx, {
      actorId: ctx.actorId,
      actorType: "user",
      action: "master_data.users_import",
      targetType: "tenant",
      targetId: tenantId,
      after: { tenant_id: tenantId, inserted, updated, total: inserted + updated },
    });
    });
  } catch (err) {
    if (err instanceof BlockingErrors) return { report: err.report };
    throw err;
  }
  return { entity: "users", inserted, updated, total: inserted + updated, tempPasswords };
}
