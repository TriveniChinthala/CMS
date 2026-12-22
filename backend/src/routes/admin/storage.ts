// Tenant-admin storage configuration (mounted at /api/admin/storage with
// requireTenantAdmin). The S3 secret access key is WRITE-ONLY: GET returns
// only whether one is stored, never the value.

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  AWS_REGIONS,
  decryptS3Secret,
  encryptS3Secret,
  countLocalAssets,
  getS3Settings,
  getTenantStorageProvider,
  invalidateStorageDriverCache,
  isS3ConfigComplete,
  isValidAwsRegion,
  migrateLocalAssetsToS3,
  testS3Connection,
  type S3SettingsRow,
} from "../../services/storageConfig";

const router: IRouter = Router();

function toPublicS3(row: S3SettingsRow | null) {
  if (!row) return null;
  return {
    bucket_name: row.bucket_name ?? "",
    region: row.region ?? "",
    access_key_id: row.access_key_id ?? "",
    path_prefix: row.path_prefix ?? "",
    enabled: row.enabled === 1,
    has_secret_access_key: Boolean(row.secret_access_key_enc),
    updated_at: row.updated_at ?? null,
  };
}

// GET /api/admin/storage
router.get("/", async (req: Request, res: Response) => {
  res.json({
    storage_provider: await getTenantStorageProvider(req.tenantDb!),
    s3: toPublicS3(await getS3Settings(req.tenantDb!)),
    regions: AWS_REGIONS,
    local_asset_count: await countLocalAssets(req.tenantDb!),
  });
});

// PUT /api/admin/storage — switch the tenant-wide provider.
router.put("/", async (req: Request, res: Response) => {
  const provider = (req.body as Record<string, unknown>)?.storage_provider;
  if (provider !== "local" && provider !== "s3") {
    res.status(400).json({ error: "invalid_storage_provider" });
    return;
  }
  if (provider === "s3" && !isS3ConfigComplete(await getS3Settings(req.tenantDb!))) {
    res.status(400).json({ error: "s3_not_configured" });
    return;
  }
  // Ensure the settings row exists (same INSERT OR IGNORE as settings.ts).
  await req.tenantDb!.run(
    "INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING",
    [],
  );
  await req.tenantDb!.run(
    "UPDATE tenant_settings SET storage_provider = ?, updated_at = ?",
    [provider, new Date().toISOString()],
  );
  invalidateStorageDriverCache(req.tenantId!);
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "storage.provider_changed",
    targetType: "tenant_settings",
    targetId: req.tenantId!,
    after: { tenant_id: req.tenantId, storage_provider: provider },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({ storage_provider: provider });
});

// PUT /api/admin/storage/s3 — upsert S3 credentials. secret_access_key is
// optional on update (omit to keep the existing encrypted value).
router.put("/s3", async (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown>;
  const bucketName = typeof body.bucket_name === "string" ? body.bucket_name.trim() : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const accessKeyId = typeof body.access_key_id === "string" ? body.access_key_id.trim() : "";
  const secret =
    typeof body.secret_access_key === "string" && body.secret_access_key.length > 0
      ? body.secret_access_key
      : undefined;
  const pathPrefix = typeof body.path_prefix === "string" ? body.path_prefix.trim() : "";
  const enabled = body.enabled ? 1 : 0;

  if (region !== "" && !isValidAwsRegion(region)) {
    res.status(400).json({ error: "invalid_region" });
    return;
  }
  if (pathPrefix.includes("..") || pathPrefix.startsWith("/")) {
    res.status(400).json({ error: "invalid_path_prefix" });
    return;
  }

  const existing = await getS3Settings(req.tenantDb!);
  const secretEnc = secret
    ? encryptS3Secret(secret)
    : existing?.secret_access_key_enc ?? null;

  if (enabled === 1 && !(bucketName && region && accessKeyId && secretEnc)) {
    res.status(400).json({ error: "incomplete_config" });
    return;
  }

  const now = new Date().toISOString();
  if (existing) {
    await req.tenantDb!.run(
      `UPDATE tenant_s3_settings
          SET bucket_name = ?, region = ?, access_key_id = ?,
              secret_access_key_enc = ?, path_prefix = ?, enabled = ?, updated_at = ?`,
      [bucketName, region, accessKeyId, secretEnc, pathPrefix, enabled, now],
    );
  } else {
    await req.tenantDb!.run(
      `INSERT INTO tenant_s3_settings
         (bucket_name, region, access_key_id, secret_access_key_enc, path_prefix, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [bucketName, region, accessKeyId, secretEnc, pathPrefix, enabled, now],
    );
  }

  // If S3 config was disabled/emptied while the tenant provider is still
  // 's3', flip the provider back to local so new uploads have a working
  // target (resolver would fall back anyway, but keep the setting honest).
  const updated = await getS3Settings(req.tenantDb!);
  if (!isS3ConfigComplete(updated) && (await getTenantStorageProvider(req.tenantDb!)) === "s3") {
    await req.tenantDb!.run(
      "UPDATE tenant_settings SET storage_provider = 'local', updated_at = ?",
      [now],
    );
  }

  invalidateStorageDriverCache(req.tenantId!);
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "storage.s3_settings_updated",
    targetType: "tenant_s3_settings",
    targetId: req.tenantId!,
    after: {
      tenant_id: req.tenantId,
      bucket_name: bucketName,
      region,
      access_key_id: accessKeyId,
      path_prefix: pathPrefix,
      enabled,
      secret_rotated: Boolean(secret),
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({
    storage_provider: await getTenantStorageProvider(req.tenantDb!),
    s3: toPublicS3(updated),
  });
});

// POST /api/admin/storage/s3/test — HeadBucket with the given (or stored)
// credentials. Never persists anything.
router.post("/s3/test", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const existing = await getS3Settings(req.tenantDb!);

  const bucket =
    typeof body.bucket_name === "string" && body.bucket_name.trim() !== ""
      ? body.bucket_name.trim()
      : existing?.bucket_name ?? "";
  const region =
    typeof body.region === "string" && body.region.trim() !== ""
      ? body.region.trim()
      : existing?.region ?? "";
  const accessKeyId =
    typeof body.access_key_id === "string" && body.access_key_id.trim() !== ""
      ? body.access_key_id.trim()
      : existing?.access_key_id ?? "";
  let secretAccessKey =
    typeof body.secret_access_key === "string" && body.secret_access_key.length > 0
      ? body.secret_access_key
      : "";
  if (!secretAccessKey && existing?.secret_access_key_enc) {
    try {
      secretAccessKey = decryptS3Secret(existing.secret_access_key_enc);
    } catch {
      /* fall through to incomplete_config */
    }
  }

  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    res.status(400).json({ ok: false, error: "incomplete_config" });
    return;
  }
  if (!isValidAwsRegion(region)) {
    res.status(400).json({ ok: false, error: "invalid_region" });
    return;
  }

  const result = await testS3Connection({ bucket, region, accessKeyId, secretAccessKey });
  if (result.ok) res.json(result);
  else res.status(502).json(result);
});

// POST /api/admin/storage/s3/migrate — copy local-disk assets into S3 and
// restamp them. Requires the tenant provider to already be S3.
router.post("/s3/migrate", async (req: Request, res: Response) => {
  try {
    const result = await migrateLocalAssetsToS3(req.tenantId!, req.tenantDb!);
    await writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "storage.local_assets_migrated_to_s3",
      targetType: "tenant_s3_settings",
      targetId: req.tenantId!,
      after: {
        tenant_id: req.tenantId,
        migrated: result.migrated,
        error_count: result.errors.length,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    res.json({
      ...result,
      local_asset_count: await countLocalAssets(req.tenantDb!),
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "s3_not_selected" || msg === "s3_not_configured") {
      res.status(400).json({ error: msg });
      return;
    }
    req.log.error({ err: e }, "storage s3 migrate error");
    res.status(500).json({ error: "server_error" });
  }
});

export default router;
