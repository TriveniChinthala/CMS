// Step 28: Super Admin — Platform Tenant Management.
// Mounted at /api/platform, gated router-wide by requireSuperAdmin.
// Every query here uses the RAW `db` handle (NOT the TenantDb wrapper) because
// the super-admin operates ACROSS tenants — there is no single tenant scope.
//
//   GET   /platform/stats                 — dashboard metrics
//   GET   /platform/tenants               — list every tenant (+ admin + counts)
//   POST  /platform/tenants               — create tenant + tenant-admin user
//   GET   /platform/tenants/:id           — single tenant detail (+ admin)
//   PUT   /platform/tenants/:id           — update name/display/colors/tagline
//   PATCH /platform/tenants/:id/status    — activate / deactivate
//   POST  /platform/tenants/:id/logo      — multipart logo upload
//   GET   /platform/app-version           — current + platform history + combined timeline
//   PUT   /platform/app-version           — set version (manual)
//   GET   /platform/app-version/tenants   — tenants + assigned versions
//   GET   /platform/app-version/tenants/:id/history — one tenant's isolated history
//   PUT   /platform/app-version/tenants/:id — assign tenant version
//   DELETE /platform/app-version/tenants/:id — clear tenant assignment (use platform)

import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import { fileTypeFromBuffer } from "file-type";
import { db, withTransaction } from "../db/pg/index";
import { writeAudit } from "../services/audit.js";
import { requireSuperAdmin } from "../middleware/auth";
import { BRANDING_UPLOAD_DIR } from "../services/branding";
import { getTenantDb } from "../db/pg/tenantDb";
import { getS3ObjectList, getS3UsageBreakdown, getS3Settings, isS3ConfigComplete, getAdoptionStorageSummary } from "../services/storageConfig";
import { computeAdoptionReport } from "../services/adoptionReport";
import { buildAdoptionReportPdf } from "../services/adoptionPdf";
import {
  getCurrentVersion,
  listHistory,
  setVersion,
  normalizeVersionInput,
  isValidAppVersion,
  listTenantVersions,
  listTenantVersionHistory,
  listCombinedVersionHistory,
  assignTenantVersion,
  clearTenantVersion,
  getTenantVersion,
  getEffectiveVersionForTenant,
} from "../services/appVersion.js";
import { getTenantAnthropicSettings, isTenantAnthropicConfigured } from "../services/tenantAnthropic.js";

const router: IRouter = Router();
router.use(requireSuperAdmin);

const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
});

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
// A menu path, or a `doc:` key for a document-page feature (lib/tenantMenu.ts).
const MENU_PATH_RE = /^(?:\/app\/[a-z0-9/-]+|doc:[a-z0-9-]+)$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_EXTS = new Set(["png", "jpg", "jpeg", "svg"]);
const EXT_TO_SNIFF: Record<string, Set<string | null>> = {
  png: new Set(["png"]),
  jpg: new Set(["jpg"]),
  jpeg: new Set(["jpg"]),
  svg: new Set([null, "xml"]),
};

function sanitizeText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

interface TenantRow {
  id: number;
  name: string;
  display_name: string | null;
  slug: string;
  logo_path: string | null;
  logo_display_name: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  tagline: string | null;
  status: string;
  created_at: string;
  updated_at: string | null;
  // CMS-101: NULL = unlimited.
  max_users: number | null;
  // CMS-173: generic replacement for the hardcoded tenant?.slug === "wockhardt"
  // nav check — promotes PI Documents + Claims Library to top-level nav.
  promote_pi_claims_nav: boolean;
  // CMS-234: whether this tenant's own tenant-admins can see the Adoption &
  // Usage Report tab. Off by default — super-admins can always see every
  // tenant's report regardless of this flag (see the new /adoption routes
  // below); this only gates the tenant-scoped /api/insights/adoption routes.
  adoption_report_enabled: boolean;
  // CMS-264: newer menu items switched on for this tenant; prod's items always
  // show. The catalogue is frontend/src/lib/tenantMenu.ts.
  enabled_menu_items: string[];
  // AI-assisted claim harvesting is a paid, tenant-by-tenant rollout.
  harvest_claims_enabled: boolean;
}

const TENANT_COLS = `id, name, display_name, slug, logo_path, logo_display_name,
  primary_color, secondary_color, tagline, status, created_at, updated_at, max_users,
  promote_pi_claims_nav, adoption_report_enabled, enabled_menu_items, harvest_claims_enabled`;

// Resolve the tenant-admin user for a tenant (role slug 'tenant-admin').
async function getTenantAdmin(tenantId: number): Promise<{ id: number; name: string | null; email: string } | null> {
  const row = (await db.get(
    `SELECT u.id, u.name, u.email
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id AND ur.tenant_id = u.tenant_id
       JOIN roles r ON r.id = ur.role_id
      WHERE u.tenant_id = ? AND r.slug = 'tenant-admin'
      ORDER BY u.id ASC
      LIMIT 1`,
    [tenantId],
  )) as { id: number; name: string | null; email: string } | undefined;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// GET /platform/stats
// ---------------------------------------------------------------------------
router.get("/stats", async (_req: Request, res: Response) => {
  const tenants = (await db.get(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
       SUM(CASE WHEN status != 'active' THEN 1 ELSE 0 END) AS inactive
     FROM tenants`,
  )) as { total: number; active: number | null; inactive: number | null };

  const users = (await db.get("SELECT COUNT(*) AS c FROM users WHERE status = 'active'")) as { c: number };
  const documents = (await db.get("SELECT COUNT(*) AS c FROM documents")) as { c: number };

  res.json({
    total_tenants: tenants.total,
    active_tenants: tenants.active ?? 0,
    inactive_tenants: tenants.inactive ?? 0,
    total_users: users.c,
    total_documents: documents.c,
  });
});

// ---------------------------------------------------------------------------
// GET /platform/tenants — list with per-tenant user/document counts + admin
// ---------------------------------------------------------------------------
router.get("/tenants", async (_req: Request, res: Response) => {
  const rows = (await db.all(
    `SELECT ${TENANT_COLS},
       (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.status = 'active') AS user_count,
       (SELECT COUNT(*) FROM documents d WHERE d.tenant_id = t.id) AS document_count
     FROM tenants t
     ORDER BY t.created_at DESC, t.id DESC`,
  )) as Array<TenantRow & { user_count: number; document_count: number }>;

  // Bulk-load the tenant-admin (role slug 'tenant-admin') for every tenant in a
  // single query, then pick the lowest user id per tenant in JS — avoids the
  // previous N+1 (one getTenantAdmin() call per row).
  const adminRows = (await db.all(
    `SELECT u.tenant_id, u.id, u.name, u.email
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id AND ur.tenant_id = u.tenant_id
       JOIN roles r ON r.id = ur.role_id
      WHERE r.slug = 'tenant-admin'
      ORDER BY u.tenant_id ASC, u.id ASC`,
  )) as Array<{ tenant_id: number; id: number; name: string | null; email: string }>;

  const adminByTenant = new Map<number, { name: string | null; email: string }>();
  for (const a of adminRows) {
    if (!adminByTenant.has(a.tenant_id)) {
      adminByTenant.set(a.tenant_id, { name: a.name, email: a.email });
    }
  }

  const tenants = rows.map((t) => {
    const admin = adminByTenant.get(t.id);
    return { ...t, admin_name: admin?.name ?? null, admin_email: admin?.email ?? null };
  });

  res.json({ tenants });
});

// ---------------------------------------------------------------------------
// GET /platform/tenants/:id — detail + admin info
// ---------------------------------------------------------------------------
router.get("/tenants/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return;
  }
  const tenant = (await db.get(`SELECT ${TENANT_COLS} FROM tenants WHERE id = ?`, [id])) as TenantRow | undefined;
  if (!tenant) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }
  const userCount = ((await db.get("SELECT COUNT(*) AS c FROM users WHERE tenant_id = ? AND status = 'active'", [id])) as { c: number }).c;
  const documentCount = ((await db.get("SELECT COUNT(*) AS c FROM documents WHERE tenant_id = ?", [id])) as { c: number }).c;
  const admin = await getTenantAdmin(id);
  const assigned = await getTenantVersion(id);
  const effective = await getEffectiveVersionForTenant(id);

  res.json({
    tenant: { ...tenant, user_count: userCount, document_count: documentCount },
    admin: admin ? { name: admin.name, email: admin.email } : null,
    app_version: {
      assigned: assigned
        ? {
            version: assigned.version,
            display_label: assigned.display_label,
            assignment_mode: assigned.assignment_mode,
            notes: assigned.notes,
            updated_at: assigned.updated_at,
          }
        : null,
      effective: effective
        ? {
            version: effective.version,
            display_label: effective.display_label,
            scope: effective.scope,
            source: effective.source,
          }
        : null,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /platform/tenants — create tenant + bootstrap tenant-admin
// ---------------------------------------------------------------------------
router.post("/tenants", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;

  const name = sanitizeText(body.name, 120);
  const displayName = sanitizeText(body.display_name, 120) ?? name;
  const slugRaw = sanitizeText(body.slug, 60);
  const primary = sanitizeText(body.primary_color, 7);
  const secondary = sanitizeText(body.secondary_color, 7);
  const tagline = sanitizeText(body.tagline, 160);
  const adminName = sanitizeText(body.admin_name, 120);
  const adminEmailRaw = sanitizeText(body.admin_email, 160);
  const adminPassword = typeof body.admin_password === "string" ? body.admin_password : "";

  if (!name) {
    res.status(400).json({ error: "name_required" });
    return;
  }
  if (!slugRaw) {
    res.status(400).json({ error: "slug_required" });
    return;
  }
  const slug = slugRaw.toLowerCase();
  if (!SLUG_RE.test(slug)) {
    res.status(400).json({ error: "invalid_slug" });
    return;
  }
  if (primary && !HEX_RE.test(primary)) {
    res.status(400).json({ error: "invalid_primary_color" });
    return;
  }
  if (secondary && !HEX_RE.test(secondary)) {
    res.status(400).json({ error: "invalid_secondary_color" });
    return;
  }
  if (!adminName) {
    res.status(400).json({ error: "admin_name_required" });
    return;
  }
  const adminEmail = adminEmailRaw?.toLowerCase() ?? null;
  if (!adminEmail || !EMAIL_RE.test(adminEmail)) {
    res.status(400).json({ error: "invalid_admin_email" });
    return;
  }
  // Match the app's hardened password posture (Step 22b): ≥12 chars + lower +
  // upper + digit + special. The client's generateTempPassword() satisfies this.
  if (
    adminPassword.length < 12 ||
    !/[a-z]/.test(adminPassword) ||
    !/[A-Z]/.test(adminPassword) ||
    !/[0-9]/.test(adminPassword) ||
    !/[^A-Za-z0-9]/.test(adminPassword)
  ) {
    res.status(400).json({ error: "weak_admin_password" });
    return;
  }

  const slugTaken = await db.get("SELECT id FROM tenants WHERE slug = ?", [slug]);
  if (slugTaken) {
    res.status(409).json({ error: "slug_taken" });
    return;
  }

  const passwordHash = await bcrypt.hash(adminPassword, 10);
  const now = new Date().toISOString();

  try {
    const newTenantId = await withTransaction(async (tx) => {
      const tenantInsert = await tx.run(
        `INSERT INTO tenants (name, display_name, slug, primary_color, secondary_color, tagline, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        [name, displayName, slug, primary ?? "#030460", secondary ?? null, tagline ?? null, now, now],
      );
      const tenantId = Number(tenantInsert.lastInsertRowid);

      // A brand-new tenant has no roles yet. Bootstrap the tenant-admin role
      // so the created user is recognised as a tenant administrator. Full
      // workflow bootstrap (lifecycles/stages/object-types) is intentionally
      // out of scope for this module.
      // Every tenant gets the shared "Common" division — the default bucket
      // for division-based content visibility (idempotent boot ensure covers
      // pre-existing tenants; this covers new ones immediately).
      await tx.run(
        `INSERT INTO business_units (tenant_id, name, slug, status)
         VALUES (?, 'General', 'general', 'active')
         ON CONFLICT DO NOTHING`,
        [tenantId],
      );
      await tx.run(
        `INSERT INTO divisions (tenant_id, name, slug, status, business_unit_id)
         VALUES (?, 'Common', 'common', 'active',
                 (SELECT id FROM business_units WHERE tenant_id = ? AND slug = 'general'))
         ON CONFLICT DO NOTHING`,
        [tenantId, tenantId],
      );

      const roleInsert = await tx.run(
        `INSERT INTO roles (tenant_id, name, slug, description, is_system, created_at)
         VALUES (?, 'Tenant Admin', 'tenant-admin', 'Tenant administrator', 1, ?)`,
        [tenantId, now],
      );
      const roleId = Number(roleInsert.lastInsertRowid);

      const userInsert = await tx.run(
        `INSERT INTO users (tenant_id, email, password_hash, name, status, created_at, password_changed_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        [tenantId, adminEmail, passwordHash, adminName, now, now],
      );
      const userId = Number(userInsert.lastInsertRowid);

      await tx.run(
        `INSERT INTO user_roles (tenant_id, user_id, role_id, created_at) VALUES (?, ?, ?, ?)`,
        [tenantId, userId, roleId, now],
      );

      return tenantId;
    });

    const tenant = (await db.get(`SELECT ${TENANT_COLS} FROM tenants WHERE id = ?`, [newTenantId])) as TenantRow;
    res.status(201).json({ tenant, admin: { name: adminName, email: adminEmail } });
  } catch (err) {
    req.log.error({ err }, "create tenant failed");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// PUT /platform/tenants/:id — update editable fields (NOT slug; slug is identity)
// ---------------------------------------------------------------------------
router.put("/tenants/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return;
  }
  const tenant = (await db.get("SELECT id FROM tenants WHERE id = ?", [id])) as { id: number } | undefined;
  if (!tenant) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = sanitizeText(body.name, 120);
  const displayName = sanitizeText(body.display_name, 120);
  const primary = sanitizeText(body.primary_color, 7);
  const secondary = sanitizeText(body.secondary_color, 7);
  const tagline = sanitizeText(body.tagline, 160);

  if (!name) {
    res.status(400).json({ error: "name_required" });
    return;
  }
  if (primary && !HEX_RE.test(primary)) {
    res.status(400).json({ error: "invalid_primary_color" });
    return;
  }
  if (secondary && !HEX_RE.test(secondary)) {
    res.status(400).json({ error: "invalid_secondary_color" });
    return;
  }

  // CMS-101: max_users is optional -- null/absent/empty means unlimited.
  // Deliberately not checked against the tenant's current user count: setting
  // a cap below today's headcount doesn't remove anyone, it just blocks new
  // additions until the tenant is back under it.
  let maxUsers: number | null = null;
  if (body.max_users !== null && body.max_users !== undefined && body.max_users !== "") {
    const n = Number(body.max_users);
    if (!Number.isInteger(n) || n < 1) {
      res.status(400).json({ error: "invalid_max_users" });
      return;
    }
    maxUsers = n;
  }

  const promotePiClaimsNav = Boolean(body.promote_pi_claims_nav);
  const adoptionReportEnabled = Boolean(body.adoption_report_enabled);
  const harvestClaimsEnabled = Boolean(body.harvest_claims_enabled);
  if (harvestClaimsEnabled && !isTenantAnthropicConfigured(await getTenantAnthropicSettings(id))) {
    res.status(400).json({ error: "anthropic_not_configured" });
    return;
  }

  // CMS-264: absent leaves the tenant's menu as it is. Paths only — what each
  // one is, and which exist, is the frontend's catalogue.
  let enabledMenuItems: string[] | null = null;
  if (body.enabled_menu_items !== undefined) {
    const raw = body.enabled_menu_items;
    if (!Array.isArray(raw) || raw.length > 200 || !raw.every((p) => typeof p === "string" && MENU_PATH_RE.test(p))) {
      res.status(400).json({ error: "invalid_enabled_menu_items" });
      return;
    }
    enabledMenuItems = [...new Set(raw as string[])];
  }

  await db.run(
    `UPDATE tenants
        SET name = ?, display_name = ?, primary_color = ?, secondary_color = ?, tagline = ?, max_users = ?,
            promote_pi_claims_nav = ?, adoption_report_enabled = ?, harvest_claims_enabled = ?,
            enabled_menu_items = COALESCE(?::jsonb, enabled_menu_items), updated_at = ?
      WHERE id = ?`,
    [
      name,
      displayName ?? name,
      primary ?? null,
      secondary ?? null,
      tagline ?? null,
      maxUsers,
      promotePiClaimsNav,
      adoptionReportEnabled,
      harvestClaimsEnabled,
      enabledMenuItems === null ? null : JSON.stringify(enabledMenuItems),
      new Date().toISOString(),
      id,
    ],
  );

  const updated = (await db.get(`SELECT ${TENANT_COLS} FROM tenants WHERE id = ?`, [id])) as TenantRow;
  res.json({ tenant: updated });
});

// ---------------------------------------------------------------------------
// PATCH /platform/tenants/:id/status — activate / deactivate
// ---------------------------------------------------------------------------
router.patch("/tenants/:id/status", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const status = body.status;
  if (status !== "active" && status !== "inactive") {
    res.status(400).json({ error: "invalid_status" });
    return;
  }
  const tenant = (await db.get("SELECT id FROM tenants WHERE id = ?", [id])) as { id: number } | undefined;
  if (!tenant) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }
  await db.run("UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?", [
    status,
    new Date().toISOString(),
    id,
  ]);
  const updated = (await db.get(`SELECT ${TENANT_COLS} FROM tenants WHERE id = ?`, [id])) as TenantRow;
  res.json({ tenant: updated });
});

// ---------------------------------------------------------------------------
// POST /platform/tenants/:id/logo — multipart logo upload
// ---------------------------------------------------------------------------
router.post("/tenants/:id/logo", upload.single("logo"), async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return;
  }
  const tenant = (await db.get("SELECT id FROM tenants WHERE id = ?", [id])) as { id: number } | undefined;
  if (!tenant) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }
  if (!req.file) {
    res.status(400).json({ error: "logo_required" });
    return;
  }

  const buf = req.file.buffer;
  const sniffed = await fileTypeFromBuffer(buf);
  const sniffExt = sniffed?.ext ?? null;
  const declaredExt = (path.extname(req.file.originalname || "").slice(1) || "").toLowerCase();
  const ext = declaredExt === "jpeg" ? "jpg" : declaredExt;
  if (!ALLOWED_EXTS.has(ext)) {
    res.status(415).json({ error: "unsupported_logo_format" });
    return;
  }
  const allowed = EXT_TO_SNIFF[ext] ?? new Set();
  if (!allowed.has(sniffExt)) {
    res.status(415).json({ error: "logo_magic_byte_mismatch", declared: ext, detected: sniffExt });
    return;
  }

  fs.mkdirSync(BRANDING_UPLOAD_DIR, { recursive: true });
  for (const f of fs.readdirSync(BRANDING_UPLOAD_DIR)) {
    if (f.startsWith(`${id}-logo`)) {
      try { fs.unlinkSync(path.join(BRANDING_UPLOAD_DIR, f)); } catch { /* ignore */ }
    }
  }
  const filename = `${id}-logo-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(BRANDING_UPLOAD_DIR, filename), buf);

  const displayName = sanitizeText(req.body?.logo_display_name, 120) ?? req.file.originalname?.slice(0, 120) ?? null;
  await db.run("UPDATE tenants SET logo_path = ?, logo_display_name = ?, updated_at = ? WHERE id = ?", [
    filename,
    displayName,
    new Date().toISOString(),
    id,
  ]);

  const updated = (await db.get(`SELECT ${TENANT_COLS} FROM tenants WHERE id = ?`, [id])) as TenantRow;
  res.json({ tenant: updated });
});

// ---------------------------------------------------------------------------
// Impersonation ("Log in as"): let the super-admin enter a tenant as one of
// its users. The current admin session is REPLACED by a tenant-user session
// (with a fresh session id) that carries impersonatorAdminId, which is what
// authorises POST /api/auth/impersonation/exit to restore the admin session.
// ---------------------------------------------------------------------------

// GET /platform/tenants/:id/users — pick-list for "Log in as".
router.get("/tenants/:id/users", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const tenant = (await db.get("SELECT id, status FROM tenants WHERE id = ?", [id])) as
    | { id: number; status: string }
    | undefined;
  if (!tenant) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const users = (await db.all(
    `SELECT u.id, u.email, u.name, u.status,
            (SELECT string_agg(r.name, ', ')
               FROM user_roles ur JOIN roles r ON r.id = ur.role_id
              WHERE ur.user_id = u.id AND ur.tenant_id = u.tenant_id) AS roles
       FROM users u
      WHERE u.tenant_id = ?
      ORDER BY u.status = 'active' DESC, lower(u.name)`,
    [id],
  )) as Array<{ id: number; email: string; name: string; status: string; roles: string | null }>;
  res.json({ users });
});

// POST /platform/tenants/:id/impersonate { user_id } — become that user.
router.post("/tenants/:id/impersonate", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const userId = Number((req.body as { user_id?: unknown } | null)?.user_id);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(userId) || userId <= 0) {
    res.status(400).json({ error: "invalid_input" });
    return;
  }
  const adminId = req.session.adminId!;
  const tenant = (await db.get("SELECT id, slug, status FROM tenants WHERE id = ?", [id])) as
    | { id: number; slug: string; status: string }
    | undefined;
  if (!tenant) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (tenant.status !== "active") {
    res.status(409).json({ error: "tenant_inactive" });
    return;
  }
  const user = (await db.get(
    "SELECT id, email, status, password_changed_at FROM users WHERE id = ? AND tenant_id = ?",
    [userId, id],
  )) as
    | { id: number; email: string; status: string; password_changed_at: string | null }
    | undefined;
  if (!user) {
    res.status(404).json({ error: "user_not_found" });
    return;
  }
  if (user.status !== "active") {
    res.status(409).json({ error: "user_disabled" });
    return;
  }

  try {
    // Fresh session id at the auth boundary (same fixation hardening as the
    // password/SSO login paths).
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((e) => (e ? reject(e) : resolve())),
    );
    req.session.userId = user.id;
    req.session.tenantId = tenant.id;
    req.session.userType = "user";
    req.session.passwordChangedAt = user.password_changed_at ?? undefined;
    req.session.impersonatorAdminId = adminId;
    // Fix 5: audit the impersonation start (attributed to the super-admin).
    await writeAudit(db, {
      actorId: adminId,
      actorType: "admin",
      action: "impersonation.start",
      targetType: "user",
      targetId: user.id,
      after: { tenant_id: tenant.id, tenant_slug: tenant.slug, target_email: user.email },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    req.log.info(
      { adminId, tenantId: tenant.id, tenantSlug: tenant.slug, targetUserId: user.id, targetEmail: user.email },
      "super-admin impersonation started",
    );
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "impersonation start error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// Application version (platform-scoped, Super Admin only for write/history)
// ---------------------------------------------------------------------------

// GET /platform/app-version — current + platform-only history (for Fetch dropdown)
// + combined timeline (platform + all tenant events with tenant markers)
router.get("/app-version", async (req: Request, res: Response) => {
  try {
    const [current, history, combined_history] = await Promise.all([
      getCurrentVersion(),
      listHistory(50),
      listCombinedVersionHistory(100),
    ]);
    if (!current) {
      res.status(404).json({ error: "version_not_configured" });
      return;
    }
    res.json({ current, history, combined_history });
  } catch (err) {
    req.log.error({ err }, "platform app-version get error");
    res.status(500).json({ error: "server_error" });
  }
});

// PUT /platform/app-version { version, notes? }
router.put("/app-version", async (req: Request, res: Response) => {
  try {
    const versionRaw = typeof req.body?.version === "string" ? req.body.version : "";
    const version = normalizeVersionInput(versionRaw);
    if (!isValidAppVersion(version)) {
      res.status(400).json({
        error: "invalid_version_format",
        detail: "Expected YYRQ.N (e.g. 26R3.1)",
      });
      return;
    }
    const notes =
      typeof req.body?.notes === "string" ? req.body.notes : null;

    const current = await setVersion({
      version,
      notes,
      source: "manual",
      actorId: req.session.adminId!,
      ipAddress: req.ip ?? null,
      userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    });
    const [history, combined_history] = await Promise.all([
      listHistory(50),
      listCombinedVersionHistory(100),
    ]);
    res.json({ current, history, combined_history });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "invalid_version_format") {
      res.status(400).json({
        error: "invalid_version_format",
        detail: "Expected YYRQ.N (e.g. 26R3.1)",
      });
      return;
    }
    req.log.error({ err }, "platform app-version put error");
    res.status(500).json({ error: "server_error" });
  }
});

// GET /platform/app-version/tenants — all tenants with assigned version
router.get("/app-version/tenants", async (req: Request, res: Response) => {
  try {
    const tenants = await listTenantVersions();
    res.json({ tenants });
  } catch (err) {
    req.log.error({ err }, "platform app-version tenants list error");
    res.status(500).json({ error: "server_error" });
  }
});

// GET /platform/app-version/tenants/:id/history — isolated history for one tenant
router.get("/app-version/tenants/:id/history", async (req: Request, res: Response) => {
  try {
    const tenantId = Number(req.params.id);
    if (!Number.isFinite(tenantId) || tenantId <= 0) {
      res.status(400).json({ error: "invalid_tenant_id" });
      return;
    }
    const tenant = (await db.get(
      "SELECT id, name, slug FROM tenants WHERE id = ?",
      [tenantId],
    )) as { id: number; name: string; slug: string } | undefined;
    if (!tenant) {
      res.status(404).json({ error: "tenant_not_found" });
      return;
    }
    const [assignment, history, platform] = await Promise.all([
      getTenantVersion(tenantId),
      listTenantVersionHistory(tenantId, 50),
      getCurrentVersion(),
    ]);
    res.json({
      tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
      assignment: assignment ?? null,
      platform_version: platform
        ? { version: platform.version, display_label: platform.display_label }
        : null,
      history,
    });
  } catch (err) {
    req.log.error({ err }, "platform app-version tenant history error");
    res.status(500).json({ error: "server_error" });
  }
});

// PUT /platform/app-version/tenants/:id
// Body: { mode: 'manual'|'system', version?, system_history_id?, notes? }
function sendTenantVersionAssignError(err: unknown, req: Request, res: Response): void {
  const code = (err as { code?: string }).code;
  if (
    code === "tenant_not_found" ||
    code === "invalid_version_format" ||
    code === "system_history_required" ||
    code === "system_version_not_found" ||
    code === "invalid_assignment_mode"
  ) {
    let detail: string | undefined;
    if (code === "invalid_version_format") detail = "Expected YYRQ.N (e.g. 26R3.1)";
    else if (code === "system_history_required") detail = "Pick a system version from the platform history list";
    res.status(code === "tenant_not_found" || code === "system_version_not_found" ? 404 : 400).json({
      error: code,
      detail,
    });
    return;
  }
  req.log.error({ err }, "platform app-version tenant put error");
  res.status(500).json({ error: "server_error" });
}

router.put("/app-version/tenants/:id", async (req: Request, res: Response) => {
  try {
    const tenantId = Number(req.params.id);
    if (!Number.isFinite(tenantId) || tenantId <= 0) {
      res.status(400).json({ error: "invalid_tenant_id" });
      return;
    }
    let mode: "system" | "manual" | null = null;
    if (req.body?.mode === "system") mode = "system";
    else if (req.body?.mode === "manual") mode = "manual";
    if (!mode) {
      res.status(400).json({
        error: "invalid_assignment_mode",
        detail: "mode must be 'manual' or 'system'",
      });
      return;
    }
    const notes = typeof req.body?.notes === "string" ? req.body.notes : null;
    const assigned = await assignTenantVersion({
      tenantId,
      mode,
      version: typeof req.body?.version === "string" ? req.body.version : undefined,
      systemHistoryId:
        req.body?.system_history_id != null
          ? Number(req.body.system_history_id)
          : undefined,
      notes,
      actorId: req.session.adminId!,
      ipAddress: req.ip ?? null,
      userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    });
    res.json({ assignment: assigned });
  } catch (err) {
    sendTenantVersionAssignError(err, req, res);
  }
});

// DELETE /platform/app-version/tenants/:id — fall back to platform version
router.delete("/app-version/tenants/:id", async (req: Request, res: Response) => {
  try {
    const tenantId = Number(req.params.id);
    if (!Number.isFinite(tenantId) || tenantId <= 0) {
      res.status(400).json({ error: "invalid_tenant_id" });
      return;
    }
    const existing = await getTenantVersion(tenantId);
    if (!existing) {
      res.status(404).json({ error: "assignment_not_found" });
      return;
    }
    await clearTenantVersion(tenantId, req.session.adminId!, {
      ipAddress: req.ip ?? null,
      userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    });
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "platform app-version tenant delete error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// CMS-234 — Super-admin, cross-tenant Adoption & Usage Report access.
// Unlike /api/insights/adoption (tenant-scoped, gated by
// tenants.adoption_report_enabled), these routes are ALWAYS available to a
// super-admin for ANY tenant. Computed live, per request, over the
// requested period (?start=&end=, ISO dates; defaults to the last 30
// days) — see services/adoptionReport.ts's doc comment for why that's safe.
// ---------------------------------------------------------------------------
const MAX_PERIOD_DAYS = 366;

function parseAdoptionPeriod(req: Request, res: Response): { start: Date; end: Date } | null {
  const now = new Date();
  const rawStart = typeof req.query.start === "string" ? req.query.start : null;
  const rawEnd = typeof req.query.end === "string" ? req.query.end : null;
  const end = rawEnd ? new Date(rawEnd) : now;
  // -29, not -30: computeAdoptionReport's login_trend is inclusive of both
  // endpoints, so a "default 30 days" fallback needs to span one day short
  // of 30 to actually produce 30 calendar-day bars (see the frontend's
  // matching adoption-period-filter.tsx comment for the full reasoning).
  const start = rawStart ? new Date(rawStart) : new Date(end.getTime() - 29 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    res.status(400).json({ error: "invalid_period" });
    return null;
  }
  const days = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
  if (days > MAX_PERIOD_DAYS) {
    res.status(400).json({ error: "period_too_long" });
    return null;
  }
  return { start, end };
}

async function requireValidTenantParam(req: Request, res: Response): Promise<number | null> {
  const tenantId = Number(req.params.tenantId);
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return null;
  }
  const tenant = await db.get("SELECT id FROM tenants WHERE id = ?", [tenantId]);
  if (!tenant) {
    res.status(404).json({ error: "tenant_not_found" });
    return null;
  }
  return tenantId;
}

router.get("/tenants/:tenantId/adoption", async (req: Request, res: Response) => {
  const tenantId = await requireValidTenantParam(req, res);
  if (tenantId == null) return;
  const period = parseAdoptionPeriod(req, res);
  if (!period) return;
  const tenantDb = getTenantDb(db, tenantId);
  const report = await computeAdoptionReport(tenantDb, tenantId, period);
  res.json(report);
});

router.get("/tenants/:tenantId/adoption/pdf", async (req: Request, res: Response) => {
  const tenantId = await requireValidTenantParam(req, res);
  if (tenantId == null) return;
  const period = parseAdoptionPeriod(req, res);
  if (!period) return;
  const tenantDb = getTenantDb(db, tenantId);
  const [report, storage] = await Promise.all([
    computeAdoptionReport(tenantDb, tenantId, period),
    getAdoptionStorageSummary(tenantDb),
  ]);
  const tenant = (await db.get("SELECT name, slug FROM tenants WHERE id = ?", [tenantId])) as
    | { name: string; slug: string }
    | undefined;
  const pdfBytes = await buildAdoptionReportPdf(tenant?.name ?? "Tenant", {
    ...report,
    storage: storage.configured && storage.usage ? storage.usage : null,
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="adoption-report-${tenant?.slug ?? tenantId}.pdf"`);
  res.send(Buffer.from(pdfBytes));
});

// GET /platform/tenants/:tenantId/storage — return tenant S3 settings
// (public fields only) and a usage breakdown under the configured prefix.
router.get("/tenants/:tenantId/storage", async (req: Request, res: Response) => {
  const tenantId = await requireValidTenantParam(req, res);
  if (tenantId == null) return;
  const tenantDb = getTenantDb(db, tenantId);
  try {
    const s3 = await getS3Settings(tenantDb);
    const publicS3 = s3
      ? {
          bucket_name: s3.bucket_name ?? "",
          region: s3.region ?? "",
          access_key_id: s3.access_key_id ?? "",
          path_prefix: s3.path_prefix ?? "",
          enabled: s3.enabled === 1,
          has_secret_access_key: Boolean(s3.secret_access_key_enc),
          updated_at: s3.updated_at ?? null,
        }
      : null;

    const configured = isS3ConfigComplete(s3);
    if (!configured) {
      res.json({
        configured: false,
        s3: publicS3,
        usage: null,
        objects: [],
      });
      return;
    }

    const summaryOnly = req.query.summary === "1" || req.query.summary === "true";
    const usage = await getS3UsageBreakdown(tenantDb);
    if (summaryOnly) {
      res.json({
        configured: true,
        s3: publicS3,
        usage: usage.ok ? { total_bytes: usage.totalBytes, total_objects: usage.totalObjects, groups: usage.groups } : null,
        objects: [],
        usage_error: usage.ok ? undefined : usage.error,
      });
      return;
    }

    const objects = await getS3ObjectList(tenantDb);

    if (!usage.ok) {
      res.json({
        configured: true,
        s3: publicS3,
        usage: null,
        objects: objects.ok ? objects.objects : [],
        usage_error: usage.error,
        objects_error: objects.ok ? undefined : objects.error,
      });
      return;
    }

    res.json({
      configured: true,
      s3: publicS3,
      usage: { total_bytes: usage.totalBytes, total_objects: usage.totalObjects, groups: usage.groups },
      objects: objects.ok ? objects.objects : [],
      objects_error: objects.ok ? undefined : objects.error,
    });
  } catch (e) {
    req.log.error({ err: e }, "platform tenant storage error");
    res.status(500).json({ error: "server_error" });
  }
});

// multer error surfacing (size/format).
router.use((err: Error & { code?: string }, _req: Request, res: Response, _next: () => void) => {
  if (err?.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: "logo_too_large", max_bytes: MAX_LOGO_BYTES });
    return;
  }
  res.status(500).json({ error: "server_error", message: err.message });
});

export default router;
