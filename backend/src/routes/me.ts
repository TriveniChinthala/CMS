import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { db } from "../db/pg/index";
import { requireUser } from "../middleware/auth";
import { sendNotification, getEmailTransportStatus } from "../services/notifications";
import { logger } from "../lib/logger";
import { getApvConfig, listCustomFields, BUILTIN_FIELDS } from "../services/apvMetadata";
import { COMMON_BUILTINS, getCommonConfig, builtinByKey } from "../services/commonFields";
import {
  USER_AVATAR_DIR,
  AVATAR_MAX_BYTES,
  AVATAR_ALLOWED_EXTS,
  AVATAR_EXT_TO_SNIFF,
  ALLOWED_LANDING,
} from "../services/userProfile";
import { isSupportedLanguage, normaliseLanguage } from "../services/uiLanguage";

const router: IRouter = Router();

router.use(requireUser);

/* ================================================================== */
/* Change password (Step 22b)                                         */
/* ================================================================== */

const BCRYPT_COST = 10;
const MIN_PASSWORD_LEN = 12;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

interface RateState {
  count: number;
  windowStart: number;
}
const rateState = new Map<number, RateState>();

function consumeRateLimit(userId: number, now: number): boolean {
  const s = rateState.get(userId);
  if (!s || now - s.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateState.set(userId, { count: 1, windowStart: now });
    return true;
  }
  if (s.count >= RATE_LIMIT_MAX) return false;
  s.count += 1;
  return true;
}

function validateStrength(pw: string): string[] {
  const fails: string[] = [];
  if (pw.length < MIN_PASSWORD_LEN) fails.push("min_length");
  if (!/[a-z]/.test(pw)) fails.push("missing_lower");
  if (!/[A-Z]/.test(pw)) fails.push("missing_upper");
  if (!/\d/.test(pw)) fails.push("missing_digit");
  if (!/[^A-Za-z0-9]/.test(pw)) fails.push("missing_special");
  return fails;
}

interface UserFullRow {
  id: number;
  tenant_id: number;
  email: string;
  name: string;
  display_name: string | null;
  avatar_path: string | null;
  timezone: string;
  default_landing: string;
  ui_language: string;
  email_notifications_enabled: number;
  notification_prefs_json: string | null;
  password_hash: string;
  password_changed_at: string | null;
}

const USER_FULL_COLS =
  "id, tenant_id, email, name, display_name, avatar_path, timezone, default_landing, ui_language, email_notifications_enabled, notification_prefs_json, password_hash, password_changed_at";

router.post("/change-password", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tenantId = req.session.tenantId!;

  const now = Date.now();
  if (!consumeRateLimit(userId, now)) {
    res.status(429).json({ ok: false, error: "rate_limited" });
    return;
  }

  const respondFail = (reason: string) => {
    req.log.warn({ userId, reason }, "change-password: validation failed");
    res.status(400).json({ ok: false, error: "password_change_failed" });
  };

  const body = (req.body ?? {}) as Record<string, unknown>;
  const currentPassword = typeof body.current_password === "string" ? body.current_password : "";
  const newPassword = typeof body.new_password === "string" ? body.new_password : "";
  const newPasswordConfirm =
    typeof body.new_password_confirm === "string" ? body.new_password_confirm : "";

  if (!currentPassword || !newPassword || !newPasswordConfirm) { respondFail("missing_fields"); return; }
  if (newPassword !== newPasswordConfirm) { respondFail("confirm_mismatch"); return; }
  if (newPassword === currentPassword) { respondFail("same_as_current"); return; }
  const fails = validateStrength(newPassword);
  if (fails.length > 0) { respondFail(`weak:${fails.join(",")}`); return; }

  const user = (await db.get(`SELECT ${USER_FULL_COLS} FROM users WHERE id = ?`, [userId])) as
    | UserFullRow
    | undefined;
  if (!user || user.tenant_id !== tenantId) { respondFail("user_not_found"); return; }

  let currentValid = false;
  try { currentValid = await bcrypt.compare(currentPassword, user.password_hash); }
  catch (e) { req.log.error({ err: (e as Error).message }, "bcrypt.compare error"); respondFail("compare_error"); return; }
  if (!currentValid) { respondFail("wrong_current"); return; }

  let newHash: string;
  try { newHash = await bcrypt.hash(newPassword, BCRYPT_COST); }
  catch (e) { req.log.error({ err: (e as Error).message }, "bcrypt.hash error"); respondFail("hash_error"); return; }

  const changedAtIso = new Date().toISOString();
  const updateResult = await db.run(
    "UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ? AND password_hash = ?",
    [newHash, changedAtIso, userId, user.password_hash],
  );
  if (updateResult.changes !== 1) { respondFail("concurrent_update"); return; }

  req.session.passwordChangedAt = changedAtIso;

  const ipRaw =
    (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim()
    ?? req.socket?.remoteAddress
    ?? "unknown";
  const userAgent =
    typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "unknown";
  const humanWhen = new Date(changedAtIso).toUTCString();

  setImmediate(() => {
    sendNotification({
      tenant_id: tenantId,
      event_type: "password_changed",
      document_id: null,
      recipient_user_ids: [userId],
      context: { changed_at: humanWhen, ip_address: ipRaw, user_agent: userAgent },
    }).catch((err: unknown) => {
      logger.error(
        { err: (err as Error).message, userId, event: "password_changed" },
        "change-password: notification dispatch failed",
      );
    });
  });

  rateState.delete(userId);
  res.status(204).end();
});

/* ================================================================== */
/* GET /me — full profile (current user)                              */
/* ================================================================== */

interface ProfileResponse {
  id: number;
  email: string;
  name: string;
  display_name: string | null;
  effective_display_name: string;
  avatar_path: string | null;
  timezone: string;
  default_landing: string;
  /** Roadmap #68 — BCP-47 code of the language the UI is drawn in. */
  ui_language: string;
  email_notifications_enabled: boolean;
  notification_prefs_json: string | null;
  roles: string[];
}

async function loadProfile(userId: number): Promise<ProfileResponse | null> {
  const u = (await db.get(`SELECT ${USER_FULL_COLS} FROM users WHERE id = ?`, [userId])) as
    | UserFullRow
    | undefined;
  if (!u) return null;
  const roles = (await db.all(
    `SELECT r.slug FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = ? AND ur.tenant_id = ?
       ORDER BY r.slug`,
    [u.id, u.tenant_id],
  )) as Array<{ slug: string }>;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    display_name: u.display_name,
    effective_display_name: u.display_name?.trim() || u.name,
    avatar_path: u.avatar_path,
    timezone: u.timezone,
    default_landing: u.default_landing,
    // Fail soft on read: a stored code with no catalogue must not stop this
    // user loading the app. See services/uiLanguage.ts.
    ui_language: normaliseLanguage(u.ui_language),
    email_notifications_enabled: u.email_notifications_enabled === 1,
    notification_prefs_json: u.notification_prefs_json,
    roles: roles.map((r) => r.slug),
  };
}

router.get("/", async (req: Request, res: Response) => {
  const p = await loadProfile(req.session.userId!);
  if (!p) { res.status(404).json({ error: "not_found" }); return; }
  res.json(p);
});

/* ================================================================== */
/* PATCH /me — update display_name / timezone / default_landing /     */
/*             ui_language / email_notifications_enabled              */
/* ================================================================== */

router.patch("/", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const updates: Array<[string, unknown]> = [];

  if ("display_name" in body) {
    const v = body.display_name;
    if (v === null || v === "") {
      updates.push(["display_name", null]);
    } else if (typeof v === "string") {
      const s = v.trim().slice(0, 80);
      if (s.length === 0) { updates.push(["display_name", null]); }
      else { updates.push(["display_name", s]); }
    } else {
      res.status(400).json({ error: "invalid_display_name" }); return;
    }
  }

  if ("timezone" in body) {
    if (typeof body.timezone !== "string" || body.timezone.length > 64) {
      res.status(400).json({ error: "invalid_timezone" }); return;
    }
    // Best-effort IANA validation via Intl — guards against junk like "totally fake".
    try { new Intl.DateTimeFormat("en", { timeZone: body.timezone }); }
    catch { res.status(400).json({ error: "invalid_timezone" }); return; }
    updates.push(["timezone", body.timezone]);
  }

  if ("default_landing" in body) {
    if (typeof body.default_landing !== "string" || !ALLOWED_LANDING.has(body.default_landing as "tasks")) {
      res.status(400).json({ error: "invalid_default_landing" }); return;
    }
    updates.push(["default_landing", body.default_landing]);
  }

  // Roadmap #68. Writes fail loud, unlike the read above: an unknown code here
  // is a client bug, and silently storing English instead would hide it.
  if ("ui_language" in body) {
    if (!isSupportedLanguage(body.ui_language)) {
      res.status(400).json({ error: "invalid_ui_language" }); return;
    }
    updates.push(["ui_language", body.ui_language]);
  }

  if ("email_notifications_enabled" in body) {
    if (typeof body.email_notifications_enabled !== "boolean") {
      res.status(400).json({ error: "invalid_email_notifications_enabled" }); return;
    }
    updates.push(["email_notifications_enabled", body.email_notifications_enabled ? 1 : 0]);
  }

  if ("notification_prefs_json" in body) {
    const v = body.notification_prefs_json;
    if (v === null) {
      updates.push(["notification_prefs_json", null]);
    } else if (typeof v === "object" && !Array.isArray(v)) {
      // Validate: all values must be booleans, keys from the allowed set.
      const ALLOWED_PREF_KEYS = new Set([
        "workflow", "download_requests", "document_expiry", "sla_breach", "delegation", "bulk_jobs", "binders",
      ]);
      const prefs = v as Record<string, unknown>;
      for (const [k, val] of Object.entries(prefs)) {
        if (!ALLOWED_PREF_KEYS.has(k) || typeof val !== "boolean") {
          res.status(400).json({ error: "invalid_notification_prefs_json" }); return;
        }
      }
      updates.push(["notification_prefs_json", JSON.stringify(prefs)]);
    } else {
      res.status(400).json({ error: "invalid_notification_prefs_json" }); return;
    }
  }

  if (updates.length === 0) {
    const p = await loadProfile(userId);
    res.json(p); return;
  }

  const setClause = updates.map(([k]) => `${k} = ?`).join(", ");
  const params = updates.map(([, v]) => v as string | number | null);
  await db.run(`UPDATE users SET ${setClause} WHERE id = ?`, [...params, userId]);

  res.json(await loadProfile(userId));
});

/* ================================================================== */
/* POST /me/avatar — multipart upload                                 */
/* ================================================================== */

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
});

router.post("/avatar", avatarUpload.single("avatar"), async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  if (!req.file) { res.status(400).json({ error: "no_file" }); return; }

  const buf = req.file.buffer;
  const sniffed = await fileTypeFromBuffer(buf);
  const sniffExt = sniffed?.ext ?? null;
  const declaredExtRaw = (path.extname(req.file.originalname || "").slice(1) || "").toLowerCase();
  const ext = declaredExtRaw === "jpeg" ? "jpg" : declaredExtRaw;
  if (!AVATAR_ALLOWED_EXTS.has(ext)) {
    res.status(415).json({ error: "unsupported_avatar_format" }); return;
  }
  const allowedSniffs = AVATAR_EXT_TO_SNIFF[ext] ?? new Set<string>();
  if (!sniffExt || !allowedSniffs.has(sniffExt)) {
    res.status(415).json({ error: "avatar_magic_byte_mismatch", declared: ext, detected: sniffExt });
    return;
  }

  fs.mkdirSync(USER_AVATAR_DIR, { recursive: true });
  // Reap any prior avatars for this user so we don't leave orphans
  // across uploads of differing extensions.
  for (const f of fs.readdirSync(USER_AVATAR_DIR)) {
    if (f.startsWith(`${userId}-`)) {
      try { fs.unlinkSync(path.join(USER_AVATAR_DIR, f)); } catch { /* ignore */ }
    }
  }
  // Timestamped filename = cache-busting URL (the public route sets a
  // 1h Cache-Control, so without the timestamp browsers would serve a
  // stale image for up to an hour after upload).
  const filename = `${userId}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(USER_AVATAR_DIR, filename), buf);

  await db.run("UPDATE users SET avatar_path = ? WHERE id = ?", [filename, userId]);
  res.json(await loadProfile(userId));
});

router.delete("/avatar", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const row = (await db.get("SELECT avatar_path FROM users WHERE id = ?", [userId])) as
    { avatar_path: string | null } | undefined;
  if (row?.avatar_path) {
    const abs = path.join(USER_AVATAR_DIR, path.basename(row.avatar_path));
    try { fs.unlinkSync(abs); } catch { /* ignore */ }
  }
  await db.run("UPDATE users SET avatar_path = NULL WHERE id = ?", [userId]);
  res.json(await loadProfile(userId));
});

// Surface multer 413 cleanly.
router.use((err: Error & { code?: string }, _req: Request, res: Response, next: () => void) => {
  if (err?.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: "avatar_too_large", max_bytes: AVATAR_MAX_BYTES }); return;
  }
  next();
});

/* ================================================================== */
/* GET /me/activity — last 20 transitions performed by current user   */
/* ================================================================== */

interface ActivityRow {
  transition_id: number;
  performed_at: string;
  action: string | null;
  document_id: number;
  document_number: string | null;
  document_title: string;
  from_stage_name: string | null;
  to_stage_name: string | null;
  delegation_id: number | null;
  delegator_name: string | null;
}

router.get("/activity", async (req: Request, res: Response) => {
  // tenantDb scope enforces the same tenant_id injection that gates
  // every other listing — no cross-tenant leak possible even though
  // performed_by is the only user filter.
  const userId = req.session.userId!;
  const rows = await req.tenantDb!.all<ActivityRow>(
    `SELECT
        dt.id              AS transition_id,
        dt.performed_at    AS performed_at,
        t.action_label     AS action,
        dt.document_id     AS document_id,
        d.document_number  AS document_number,
        d.title            AS document_title,
        fs.name            AS from_stage_name,
        ts.name            AS to_stage_name,
        dt.performed_via_delegation_id AS delegation_id,
        du.name            AS delegator_name
       FROM document_transitions dt
       JOIN documents d         ON d.id  = dt.document_id
       LEFT JOIN transitions t  ON t.id  = dt.transition_id
       LEFT JOIN stages fs      ON fs.id = dt.from_stage_id
       LEFT JOIN stages ts      ON ts.id = dt.to_stage_id
       LEFT JOIN delegations dg ON dg.id = dt.performed_via_delegation_id
       LEFT JOIN users du       ON du.id = dg.delegator_user_id
      WHERE dt.performed_by = ?
      ORDER BY dt.performed_at DESC
      LIMIT 20`,
    [userId],
  );
  res.json(rows);
});

/* ================================================================== */
/* Test email — fires a real notification at the current user.        */
/* Useful for smoke-testing the Gmail SMTP transport without          */
/* mutating any document state.                                       */
/* ================================================================== */

router.post("/test-email", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tenantId = req.session.tenantId!;
  const status = await getEmailTransportStatus(req.tenantDb!);

  try {
    await sendNotification({
      tenant_id: tenantId,
      event_type: "password_changed",
      recipient_user_ids: [userId],
      context: {
        changed_at: new Date().toISOString(),
        ip_address: req.ip ?? "unknown",
        user_agent: req.get("user-agent") ?? "unknown",
      },
    });
    res.json({ ok: true, transport: status });
  } catch (e) {
    logger.error({ err: (e as Error).message }, "test-email failed");
    res.status(500).json({ ok: false, error: (e as Error).message, transport: status });
  }
});

/* ================================================================== */
/* Document list views — per-user saved column/width/sort configs.    */
/* GET/POST /me/document-views, PUT/DELETE /:id, PUT /:id/default     */
/* ================================================================== */

interface ViewRow {
  id: number;
  name: string;
  config_json: string;
  is_default: number;
  created_at: string;
}

const VIEW_NAME_MAX = 60;
const VIEW_MAX_PER_USER = 25;

/** Must stay in sync with COLUMN_REGISTRY in web/src/components/documents/list-views.tsx */
const VIEW_ALLOWED_COLUMNS = new Set([
  "document_number", "title", "content_type", "document_type_label", "brand_name",
  "molecule_name", "therapy_area_name", "sku_code", "target_country",
  "division_name", "methods_of_delivery", "metadata", "current_stage_name",
  "sla", "created_by_name", "created_at", "expires_in",
]);
const VIEW_SORTABLE_COLUMNS = new Set([
  "document_number", "title", "content_type", "document_type_label", "brand_name",
  "molecule_name", "therapy_area_name", "sku_code", "target_country",
  "division_name", "current_stage_name", "sla", "created_by_name", "created_at",
]);
// Custom common-field columns ("field:<slug>") are tenant-config-driven; the
// client sanitizes stale slugs against the live registry, so here we only
// validate the shape. Unknown slugs render as empty columns, never break.
const CUSTOM_COLUMN_RE = /^field:[a-z][a-z0-9_-]{0,63}$/;
function isAllowedViewColumn(key: string): boolean {
  return VIEW_ALLOWED_COLUMNS.has(key) || CUSTOM_COLUMN_RE.test(key);
}

/** Validate + normalize a view config. Returns the JSON string, or null if invalid. */
export function normalizeViewConfig(raw: unknown): string | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cfg = raw as Record<string, unknown>;

  const columns = cfg.columns;
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > 50) return null;
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const c of columns) {
    if (typeof c !== "string" || !isAllowedViewColumn(c)) return null;
    if (seen.has(c)) return null;
    seen.add(c);
    cols.push(c);
  }

  const widths: Record<string, number> = {};
  if (cfg.widths != null) {
    if (typeof cfg.widths !== "object" || Array.isArray(cfg.widths)) return null;
    for (const [k, v] of Object.entries(cfg.widths as Record<string, unknown>)) {
      if (!isAllowedViewColumn(k)) return null;
      const n = Number(v);
      if (!Number.isFinite(n)) return null;
      widths[k] = Math.min(1200, Math.max(40, Math.round(n)));
    }
  }

  let sort: { key: string; dir: "asc" | "desc" } | null = null;
  if (cfg.sort != null) {
    const s = cfg.sort as Record<string, unknown>;
    if (typeof s !== "object" || Array.isArray(s)) return null;
    if (typeof s.key !== "string" || !VIEW_SORTABLE_COLUMNS.has(s.key)) return null;
    if (s.dir !== "asc" && s.dir !== "desc") return null;
    sort = { key: s.key, dir: s.dir };
  }

  return JSON.stringify({ columns: cols, widths, sort });
}

function viewToJson(r: ViewRow) {
  let config: unknown = null;
  try {
    config = JSON.parse(r.config_json) as unknown;
  } catch {
    config = { columns: [...VIEW_ALLOWED_COLUMNS], widths: {}, sort: null };
  }
  return {
    id: r.id,
    name: r.name,
    config,
    is_default: r.is_default === 1,
    created_at: r.created_at,
  };
}

router.get("/document-views", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<ViewRow>(
    `SELECT id, name, config_json, is_default, created_at
       FROM document_list_views
      WHERE user_id = ?
      ORDER BY lower(name)`,
    [req.session.userId!],
  );
  res.json(rows.map(viewToJson));
});

router.post("/document-views", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim().slice(0, VIEW_NAME_MAX) : "";
  if (!name) { res.status(400).json({ error: "name_required" }); return; }
  const configJson = normalizeViewConfig(body.config);
  if (!configJson) { res.status(400).json({ error: "invalid_config" }); return; }

  const count = await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_list_views WHERE user_id = ?", [userId],
  );
  if ((count?.n ?? 0) >= VIEW_MAX_PER_USER) {
    res.status(400).json({ error: "too_many_views", max: VIEW_MAX_PER_USER }); return;
  }

  try {
    const info = await req.tenantDb!.run(
      "INSERT INTO document_list_views (user_id, name, config_json, is_default) VALUES (?, ?, ?, 0)",
      [userId, name, configJson],
    );
    const row = await req.tenantDb!.get<ViewRow>(
      "SELECT id, name, config_json, is_default, created_at FROM document_list_views WHERE id = ? AND user_id = ?",
      [info.lastInsertRowid as number, userId],
    );
    res.status(201).json(viewToJson(row!));
  } catch (e) {
    if ((e as { code?: string } | null)?.code === "23505") {
      res.status(409).json({ error: "name_taken" }); return;
    }
    throw e;
  }
});

router.put("/document-views/:id", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ViewRow>(
    "SELECT id, name, config_json, is_default, created_at FROM document_list_views WHERE id = ? AND user_id = ?",
    [id, userId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  let name = existing.name;
  if ("name" in body) {
    const n = typeof body.name === "string" ? body.name.trim().slice(0, VIEW_NAME_MAX) : "";
    if (!n) { res.status(400).json({ error: "name_required" }); return; }
    name = n;
  }
  let configJson = existing.config_json;
  if ("config" in body) {
    const cj = normalizeViewConfig(body.config);
    if (!cj) { res.status(400).json({ error: "invalid_config" }); return; }
    configJson = cj;
  }

  try {
    await req.tenantDb!.run(
      "UPDATE document_list_views SET name = ?, config_json = ? WHERE id = ? AND user_id = ?",
      [name, configJson, id, userId],
    );
  } catch (e) {
    if ((e as { code?: string } | null)?.code === "23505") {
      res.status(409).json({ error: "name_taken" }); return;
    }
    throw e;
  }
  const row = await req.tenantDb!.get<ViewRow>(
    "SELECT id, name, config_json, is_default, created_at FROM document_list_views WHERE id = ? AND user_id = ?",
    [id, userId],
  );
  res.json(viewToJson(row!));
});

router.put("/document-views/:id/default", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ViewRow>(
    "SELECT id, name, config_json, is_default, created_at FROM document_list_views WHERE id = ? AND user_id = ?",
    [id, userId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const makeDefault = body.is_default !== false; // default true

  await req.tenantDb!.run(
    "UPDATE document_list_views SET is_default = 0 WHERE user_id = ?", [userId],
  );
  if (makeDefault) {
    await req.tenantDb!.run(
      "UPDATE document_list_views SET is_default = 1 WHERE id = ? AND user_id = ?",
      [id, userId],
    );
  }
  const row = await req.tenantDb!.get<ViewRow>(
    "SELECT id, name, config_json, is_default, created_at FROM document_list_views WHERE id = ? AND user_id = ?",
    [id, userId],
  );
  res.json(viewToJson(row!));
});

// ---------------------------------------------------------------------------
// GET /api/me/apv-metadata-config — normalized Asset Page View metadata panel
// config for the current tenant, plus rendering metadata for custom fields.
// Readable by any authenticated user (the viewer needs it to render).
// ---------------------------------------------------------------------------
router.get("/apv-metadata-config", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const fields = await getApvConfig(tdb);
  const custom = await listCustomFields(tdb);
  const customBySlug = new Map(custom.map((c) => [c.slug, c]));
  res.json({
    fields: fields.map((key) => {
      if (key.startsWith("builtin:")) {
        const k = key.slice(8);
        return { key, kind: "builtin", label: BUILTIN_FIELDS.find((b) => b.key === k)?.label ?? k };
      }
      const slug = key.slice(6);
      const meta = customBySlug.get(slug);
      return {
        key, kind: "field",
        label: meta?.label ?? slug,
        field_type: meta?.field_type ?? "text",
        options: meta?.options ?? {},
      };
    }),
  });
});

// ---------------------------------------------------------------------------
// GET /api/me/common-field-config — the tenant's common field list, resolved
// for the Documents list (each entry carries its list-column surface info).
// Readable by any authenticated user.
// ---------------------------------------------------------------------------
router.get("/common-field-config", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const { fields, is_default } = await getCommonConfig(tdb);
  const custom = await listCustomFields(tdb);
  const customBySlug = new Map(custom.map((c) => [c.slug, c]));

  interface CommonFieldOut {
    key: string;
    kind: "builtin" | "field";
    label: string;
    list: { columnKey: string; defaultWidth: number; sortable: boolean } | null;
    apv: boolean;
    field_type?: string;
    options?: Record<string, unknown>;
  }

  const out: CommonFieldOut[] = fields.map((key) => {
    if (key.startsWith("builtin:")) {
      const def = builtinByKey(key.slice(8));
      return {
        key,
        kind: "builtin",
        label: def?.label ?? key.slice(8),
        list: def?.list ?? null,
        apv: def?.apvKey !== null,
      };
    }
    const slug = key.slice(6);
    const meta = customBySlug.get(slug);
    return {
      key,
      kind: "field",
      label: meta?.label ?? slug,
      list: { columnKey: `field_${slug}`, defaultWidth: 140, sortable: false },
      apv: true,
      field_type: (meta as { field_type?: string } | undefined)?.field_type ?? "text",
      options: (meta as { options?: Record<string, unknown> } | undefined)?.options ?? {},
    };
  });

  res.json({ fields: out, is_default, available_list_columns: COMMON_BUILTINS.filter((b) => b.list !== null).length });
});

router.delete("/document-views/:id", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const info = await req.tenantDb!.run(
    "DELETE FROM document_list_views WHERE id = ? AND user_id = ?", [id, userId],
  );
  if (info.changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  res.status(204).end();
});

export default router;
