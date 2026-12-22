import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  BUILTIN_FIELDS,
  DEFAULT_APV_CONFIG,
  getApvConfig,
  listCustomFields,
  normalizeApvConfig,
} from "../../services/apvMetadata";
import {
  COMMON_BUILTINS,
  DEFAULT_COMMON_CONFIG,
  getCommonConfig,
  normalizeCommonConfig,
} from "../../services/commonFields";
import {
  CONFIRM_ABOVE_MB,
  DEFAULT_MAX_UPLOAD_MB,
  SANITY_MAX_MB,
} from "../../services/assetStorage";

const router: IRouter = Router();

interface TenantSettings {
  tenant_id: number;
  restrict_source_download: number;
  enforce_division_scope: number;
  max_upload_mb: number;
  support_request_email: string | null;
  // AI Feature 2 — opt-in automatic pre-review on entry to a review stage.
  ai_precheck_auto_trigger: number;
  // Migration 111 — US-FDA compliance packages / Form 2253 data sheets.
  compliance_package_enabled: boolean;
  // Migration 167 — may the uploader of a library asset approve it themselves?
  dam_allow_self_approval: number;
  updated_at: string;
}

const SETTINGS_COLS =
  "restrict_source_download, enforce_division_scope, max_upload_mb, support_request_email, " +
  "ai_precheck_auto_trigger, compliance_package_enabled, dam_allow_self_approval, updated_at";

// ---------------------------------------------------------------------------
// GET /api/admin/settings
// Returns the current tenant's feature settings.
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;

  let row = await tdb.get<TenantSettings>(
    `SELECT ${SETTINGS_COLS} FROM tenant_settings`,
    [],
  );

  // Auto-create with defaults if no row exists yet.
  if (!row) {
    await tdb.run(
      "INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING",
      [],
    );
    row = await tdb.get<TenantSettings>(
      `SELECT ${SETTINGS_COLS} FROM tenant_settings`,
      [],
    );
  }

  res.json({
    restrict_source_download: row?.restrict_source_download ?? 1,
    enforce_division_scope: row?.enforce_division_scope ?? 0,
    max_upload_mb: row?.max_upload_mb ?? DEFAULT_MAX_UPLOAD_MB,
    confirm_above_mb: CONFIRM_ABOVE_MB,
    sanity_max_mb: SANITY_MAX_MB,
    support_request_email: row?.support_request_email ?? null,
    ai_precheck_auto_trigger: row?.ai_precheck_auto_trigger ?? 0,
    compliance_package_enabled: row?.compliance_package_enabled === true,
    dam_allow_self_approval: row?.dam_allow_self_approval ?? 0,
    updated_at: row?.updated_at ?? null,
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/settings
// Updates tenant feature settings.
// Body (all optional, at least one required):
//   { restrict_source_download: boolean, support_request_email: string | null }
// ---------------------------------------------------------------------------
router.patch("/", async (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown>;

  const hasRestrict = body.restrict_source_download !== undefined;
  const hasDivisionScope = body.enforce_division_scope !== undefined;
  const hasMaxUpload = body.max_upload_mb !== undefined;
  const hasSupportEmail = body.support_request_email !== undefined;
  const hasAiPrecheck = body.ai_precheck_auto_trigger !== undefined;
  const hasCompliance = body.compliance_package_enabled !== undefined;
  const hasDamSelfApproval = body.dam_allow_self_approval !== undefined;
  if (!hasRestrict && !hasDivisionScope && !hasMaxUpload && !hasSupportEmail && !hasAiPrecheck && !hasCompliance && !hasDamSelfApproval) {
    res.status(400).json({ error: "no_fields" }); return;
  }

  // Upload limit: whole megabytes. No policy ceiling — a tenant admin may go as
  // high as they need (the UI confirms above CONFIRM_ABOVE_MB). SANITY_MAX_MB is
  // input validation only, since uploads are buffered in memory.
  let maxUploadMb = 0;
  if (hasMaxUpload) {
    maxUploadMb = Number(body.max_upload_mb);
    if (!Number.isInteger(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > SANITY_MAX_MB) {
      res.status(400).json({ error: "invalid_max_upload_mb", min: 1, max: SANITY_MAX_MB });
      return;
    }
  }

  let supportEmail: string | null = null;
  if (hasSupportEmail) {
    const raw = body.support_request_email;
    if (raw !== null && typeof raw !== "string") {
      res.status(400).json({ error: "invalid_support_request_email" }); return;
    }
    supportEmail = typeof raw === "string" ? raw.trim() : null;
    if (supportEmail === "") supportEmail = null;
    if (supportEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)) {
      res.status(400).json({ error: "invalid_support_request_email" }); return;
    }
  }

  const now = new Date().toISOString();
  const tdb = req.tenantDb!;

  await tdb.run(
    "INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING",
    [],
  );

  const sets: string[] = ["updated_at = ?"];
  const params: unknown[] = [now];
  if (hasRestrict) {
    sets.push("restrict_source_download = ?");
    params.push(body.restrict_source_download ? 1 : 0);
  }
  if (hasDivisionScope) {
    sets.push("enforce_division_scope = ?");
    params.push(body.enforce_division_scope ? 1 : 0);
  }
  if (hasMaxUpload) {
    sets.push("max_upload_mb = ?");
    params.push(maxUploadMb);
  }
  if (hasSupportEmail) {
    sets.push("support_request_email = ?");
    params.push(supportEmail);
  }
  if (hasAiPrecheck) {
    sets.push("ai_precheck_auto_trigger = ?");
    params.push(body.ai_precheck_auto_trigger ? 1 : 0);
  }
  if (hasCompliance) {
    sets.push("compliance_package_enabled = ?");
    params.push(body.compliance_package_enabled === true);
  }
  if (hasDamSelfApproval) {
    sets.push("dam_allow_self_approval = ?");
    params.push(body.dam_allow_self_approval ? 1 : 0);
  }
  const before = hasCompliance
    ? await tdb.get<{ compliance_package_enabled: boolean }>("SELECT compliance_package_enabled FROM tenant_settings")
    : undefined;
  await tdb.run(`UPDATE tenant_settings SET ${sets.join(", ")}`, params);
  if (hasCompliance && before?.compliance_package_enabled !== (body.compliance_package_enabled === true)) {
    await writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "settings.compliance_package_enabled_changed",
      targetType: "tenant_settings",
      targetId: req.tenantId!,
      before: { compliance_package_enabled: before?.compliance_package_enabled ?? false },
      after: { compliance_package_enabled: body.compliance_package_enabled === true },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
  }

  const row = await tdb.get<TenantSettings>(
    `SELECT ${SETTINGS_COLS} FROM tenant_settings`,
    [],
  );
  res.json({
    ok: true,
    restrict_source_download: row?.restrict_source_download ?? 1,
    enforce_division_scope: row?.enforce_division_scope ?? 0,
    max_upload_mb: row?.max_upload_mb ?? DEFAULT_MAX_UPLOAD_MB,
    support_request_email: row?.support_request_email ?? null,
    ai_precheck_auto_trigger: row?.ai_precheck_auto_trigger ?? 0,
    compliance_package_enabled: row?.compliance_package_enabled === true,
    dam_allow_self_approval: row?.dam_allow_self_approval ?? 0,
  });
});

// ---------------------------------------------------------------------------
// GET /api/admin/settings/apv-metadata
// Current Asset Page View metadata panel config + all available fields.
// ---------------------------------------------------------------------------
router.get("/apv-metadata", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const row = await tdb.get<{ apv_metadata_config: string | null }>(
    "SELECT apv_metadata_config FROM tenant_settings",
  );
  const custom = await listCustomFields(tdb);
  res.json({
    fields: await getApvConfig(tdb),
    is_default: !row?.apv_metadata_config,
    default_fields: DEFAULT_APV_CONFIG,
    available: {
      builtin: BUILTIN_FIELDS.map((f) => ({ key: `builtin:${f.key}`, label: f.label })),
      custom: custom.map((f) => ({ key: `field:${f.slug}`, label: f.label })),
    },
  });
});

// ---------------------------------------------------------------------------
// PUT /api/admin/settings/apv-metadata
// Body: { fields: string[] } — ordered list of "builtin:*" / "field:<slug>"
// keys — or { fields: null } to reset to the default set.
// ---------------------------------------------------------------------------
router.put("/apv-metadata", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const now = new Date().toISOString();

  await tdb.run("INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING", []);

  if (body.fields === null) {
    await tdb.run("UPDATE tenant_settings SET apv_metadata_config = NULL, updated_at = ?", [now]);
  } else {
    const norm = await normalizeApvConfig(tdb, body.fields);
    if (!norm) { res.status(400).json({ error: "invalid_fields" }); return; }
    if (norm.invalid.length > 0) {
      res.status(400).json({ error: "unknown_field_keys", keys: norm.invalid }); return;
    }
    if (norm.fields.length === 0) { res.status(400).json({ error: "invalid_fields" }); return; }
    await tdb.run(
      "UPDATE tenant_settings SET apv_metadata_config = ?, updated_at = ?",
      [JSON.stringify(norm.fields), now],
    );
  }

  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "settings.apv_metadata_updated",
    targetType: "tenant_settings",
    targetId: req.tenantId!,
    after: { tenant_id: req.tenantId, apv_metadata_config: body.fields ?? null },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  res.json({ ok: true, fields: await getApvConfig(tdb), is_default: body.fields === null });
});

// ---------------------------------------------------------------------------
// GET /api/admin/settings/common-fields
// Current common field list config + all available fields with their
// per-surface support flags (Documents list / Asset Page View).
// ---------------------------------------------------------------------------
router.get("/common-fields", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const { fields, is_default } = await getCommonConfig(tdb);
  const custom = await listCustomFields(tdb);
  res.json({
    fields,
    is_default,
    default_fields: DEFAULT_COMMON_CONFIG,
    available: {
      builtin: COMMON_BUILTINS.map((f) => ({
        key: `builtin:${f.key}`,
        label: f.label,
        list: f.list,
        apv: f.apvKey !== null,
      })),
      custom: custom.map((f) => ({ key: `field:${f.slug}`, label: f.label })),
    },
  });
});

// ---------------------------------------------------------------------------
// PUT /api/admin/settings/common-fields
// Body: { fields: string[] } or { fields: null } to reset to default.
// ---------------------------------------------------------------------------
router.put("/common-fields", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const now = new Date().toISOString();

  await tdb.run("INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING", []);

  if (body.fields === null) {
    await tdb.run("UPDATE tenant_settings SET common_field_config = NULL, updated_at = ?", [now]);
  } else {
    const norm = await normalizeCommonConfig(tdb, body.fields);
    if (!norm) { res.status(400).json({ error: "invalid_fields" }); return; }
    if (norm.invalid.length > 0) {
      res.status(400).json({ error: "unknown_field_keys", keys: norm.invalid }); return;
    }
    if (norm.fields.length === 0) { res.status(400).json({ error: "invalid_fields" }); return; }
    await tdb.run(
      "UPDATE tenant_settings SET common_field_config = ?, updated_at = ?",
      [JSON.stringify(norm.fields), now],
    );
  }

  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "settings.common_fields_updated",
    targetType: "tenant_settings",
    targetId: req.tenantId!,
    after: { tenant_id: req.tenantId, common_field_config: body.fields ?? null },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  const current = await getCommonConfig(tdb);
  res.json({ ok: true, fields: current.fields, is_default: current.is_default });
});

export default router;
