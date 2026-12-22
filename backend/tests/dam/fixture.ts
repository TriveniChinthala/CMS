import "../helpers/loadTestEnv.js";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { TEST_URL, withRollback } from "../helpers/pgTestDb.js";
import type { Db } from "../../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";
import { ensureRenditionProfiles } from "../../src/services/dam/renditionProfiles.js";

export { TEST_URL, withRollback };

/** One pool per test file, mirroring the existing PG tests. */
export function makeTestPool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
}

export interface DamFixture {
  tenantId: number;
  otherTenantId: number;
  userId: number;
  reviewerRoleId: number;
  adminRoleId: number;
  brandAId: number;
  brandBId: number;
  documentId: number;
  documentVersionId: number;
  stageId: number;
  lifecycleId: number;
  objectTypeId: number;
}

let slugCounter = 0;
function uniqueSlug(prefix: string): string {
  slugCounter += 1;
  return `${prefix}-${process.pid}-${slugCounter}-${Math.floor(Math.random() * 1e6)}`;
}

/**
 * Two tenants, a user with reviewer + admin roles, two brands, and one document
 * with a version — enough for every DAM test, and enough of a second tenant to
 * assert isolation. Everything is created inside the caller's rollback
 * transaction, so nothing survives the test.
 */
export async function seedDamFixture(client: pg.PoolClient): Promise<DamFixture> {
  const tenantSlug = uniqueSlug("dam");
  const otherSlug = uniqueSlug("damother");
  const tenantId = (
    await client.query<{ id: number }>(
      "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id",
      [tenantSlug],
    )
  ).rows[0].id;
  const otherTenantId = (
    await client.query<{ id: number }>(
      "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id",
      [otherSlug],
    )
  ).rows[0].id;

  const userId = (
    await client.query<{ id: number }>(
      `INSERT INTO users (tenant_id, email, password_hash, name, status)
       VALUES ($1, $2, 'x', 'DAM Tester', 'active') RETURNING id`,
      [tenantId, `${tenantSlug}@test.local`],
    )
  ).rows[0].id;

  const reviewerRoleId = (
    await client.query<{ id: number }>(
      "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Medical Reviewer', 'medical-reviewer') RETURNING id",
      [tenantId],
    )
  ).rows[0].id;
  const adminRoleId = (
    await client.query<{ id: number }>(
      "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Tenant Admin', 'tenant-admin') RETURNING id",
      [tenantId],
    )
  ).rows[0].id;
  await client.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
    tenantId, userId, reviewerRoleId,
  ]);
  await client.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
    tenantId, userId, adminRoleId,
  ]);

  const brandAId = (
    await client.query<{ id: number }>(
      "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Alpha') RETURNING id", [tenantId],
    )
  ).rows[0].id;
  const brandBId = (
    await client.query<{ id: number }>(
      "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Beta') RETURNING id", [tenantId],
    )
  ).rows[0].id;

  const objectTypeId = (
    await client.query<{ id: number }>(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Docs', 'docs', 'DOC') RETURNING id",
      [tenantId],
    )
  ).rows[0].id;
  const lifecycleId = (
    await client.query<{ id: number }>(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active) VALUES ($1, $2, 'Default', 'default', 1) RETURNING id",
      [tenantId, objectTypeId],
    )
  ).rows[0].id;
  const stageId = (
    await client.query<{ id: number }>(
      "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index) VALUES ($1, $2, 'Draft', 'draft', 0) RETURNING id",
      [tenantId, lifecycleId],
    )
  ).rows[0].id;
  const documentId = (
    await client.query<{ id: number }>(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, brand_id)
       VALUES ($1, $2, $3, 'DOC-0001', 'Fixture Document', $4, $5, 'promotional', $6) RETURNING id`,
      [tenantId, objectTypeId, lifecycleId, stageId, userId, brandAId],
    )
  ).rows[0].id;
  const documentVersionId = (
    await client.query<{ id: number }>(
      `INSERT INTO document_versions
         (tenant_id, document_id, version_number, data_json, major_version, minor_version, created_by)
       VALUES ($1, $2, 1, '{}', 0, 1, $3) RETURNING id`,
      [tenantId, documentId, userId],
    )
  ).rows[0].id;
  await client.query("UPDATE documents SET current_version_id = $1 WHERE id = $2", [
    documentVersionId, documentId,
  ]);

  return {
    tenantId, otherTenantId, userId, reviewerRoleId, adminRoleId,
    brandAId, brandBId, documentId, documentVersionId, stageId, lifecycleId, objectTypeId,
  };
}

export interface SeedAssetOptions {
  fileName?: string;
  mimeType?: string;
  status?: string;
  assetType?: string;
  brandId?: number | null;
  documentId?: number | null;
  expiryDate?: string | null;
  countries?: string[];
  channels?: string[];
  tags?: string[];
  description?: string | null;
  fileSize?: number;
  uploadedAt?: string | null;
  /** Write real bytes to storage so rendition/export code has something to read. */
  bytes?: Buffer;
}

export async function seedAsset(
  client: pg.PoolClient,
  fx: DamFixture,
  options: SeedAssetOptions = {},
): Promise<number> {
  const fileName = options.fileName ?? "asset.png";
  const relPath = `library/${fx.tenantId}/${Date.now()}-${Math.floor(Math.random() * 1e6)}-${fileName}`;
  if (options.bytes) {
    const abs = path.join(UPLOADS_ROOT, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, options.bytes);
  }
  const row = await client.query<{ id: number }>(
    `INSERT INTO assets
       (tenant_id, document_id, file_name, mime_type, file_path, file_size, asset_version,
        uploaded_by, asset_status, asset_type, brand_id, expiry_date,
        approved_countries, approved_channels, tags, description, storage_provider, uploaded_at)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'local',
             COALESCE($16, to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')))
     RETURNING id`,
    [
      fx.tenantId,
      options.documentId === undefined ? null : options.documentId,
      fileName,
      options.mimeType ?? "image/png",
      relPath,
      options.bytes?.length ?? options.fileSize ?? 1024,
      fx.userId,
      options.status ?? "approved",
      options.assetType ?? "photograph",
      options.brandId === undefined ? fx.brandAId : options.brandId,
      options.expiryDate ?? null,
      JSON.stringify(options.countries ?? []),
      JSON.stringify(options.channels ?? []),
      JSON.stringify(options.tags ?? []),
      options.description ?? null,
      options.uploadedAt ?? null,
    ],
  );
  const id = row.rows[0].id;
  await client.query("UPDATE assets SET root_asset_id = $1 WHERE id = $1", [id]);
  return id;
}

/** Deterministic solid-colour PNG — small, fast, and decodable by Sharp. */
export function testPng(
  width = 64,
  height = 48,
  color: { r: number; g: number; b: number } = { r: 11, g: 37, b: 69 },
): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

export function testPngWithAlpha(width = 32, height = 32): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.4 } },
  }).png().toBuffer();
}

export async function prepareRenditionProfiles(db: Db): Promise<void> {
  await ensureRenditionProfiles(db);
}

/** Rendition/export tests write real files; the DB rolls back but disk does not. */
export function cleanupTenantFiles(tenantId: number): void {
  for (const prefix of ["library", "renditions", "captions", "rights", "dam-exports", "email-public"]) {
    try {
      fs.rmSync(path.join(UPLOADS_ROOT, prefix, String(tenantId)), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
