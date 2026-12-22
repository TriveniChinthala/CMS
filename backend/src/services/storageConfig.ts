// Configurable per-tenant asset storage: Local Disk (default) vs AWS S3.
//
// - tenant_settings.storage_provider picks the backend for NEW uploads.
// - tenant_s3_settings holds the tenant's bucket credentials; the secret is
//   AES-256-GCM encrypted at rest with a key derived from SESSION_SECRET
//   (scrypt) — same pattern as services/sso.ts but a DIFFERENT fixed salt so
//   the two encrypted-secret domains use different derived keys.
// - Per-ASSET source of truth: assets.storage_provider is stamped at upload
//   time. Reads/deletes/variant-writes resolve the driver from the ASSET row,
//   never the tenant's current setting — a later provider switch must not
//   orphan historical files.
// - Resolver falls back to LocalDiskDriver with a logged warning when the S3
//   config is missing/incomplete/disabled: never hard-fail an upload or read
//   because of config drift.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  HeadBucketCommand,
  GetBucketVersioningCommand,
  GetObjectTaggingCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env";
import { agentAwsClientOverrides } from "./agentStudio/runtimeConfig.js";
import { UPLOADS_ROOT, ensureDirFor } from "./assetStorage.js";
import { logger } from "../lib/logger.js";

// ---------------------------------------------------------------------------
// Secret encryption (sibling of services/sso.ts — DO NOT reuse the SSO salt)
// ---------------------------------------------------------------------------

const ENC_KEY = crypto.scryptSync(config.sessionSecret, "sciagen-s3-secret-v1", 32);

function s3EndpointOptions() {
  const endpoint = config.agentStudio.isolatedAwsEndpoint;
  return { ...agentAwsClientOverrides(endpoint), forcePathStyle: endpoint !== null };
}

export function encryptS3Secret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptS3Secret(stored: string): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    ENC_KEY,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

// ---------------------------------------------------------------------------
// AWS regions (strictly AWS S3 — no custom endpoints)
// ---------------------------------------------------------------------------

export const AWS_REGIONS = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2",
  "af-south-1",
  "ap-east-1", "ap-south-1", "ap-south-2", "ap-southeast-1", "ap-southeast-2",
  "ap-southeast-3", "ap-southeast-4", "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
  "ca-central-1", "ca-west-1",
  "eu-central-1", "eu-central-2", "eu-west-1", "eu-west-2", "eu-west-3",
  "eu-north-1", "eu-south-1", "eu-south-2",
  "il-central-1",
  "me-central-1", "me-south-1",
  "sa-east-1",
] as const;

export function isValidAwsRegion(region: string): boolean {
  return (AWS_REGIONS as readonly string[]).includes(region);
}

// ---------------------------------------------------------------------------
// Settings rows
// ---------------------------------------------------------------------------

export type StorageProvider = "local" | "s3";

export interface S3SettingsRow {
  tenant_id: number;
  bucket_name: string | null;
  region: string | null;
  access_key_id: string | null;
  secret_access_key_enc: string | null;
  path_prefix: string;
  enabled: number;
  updated_at: string | null;
}

export async function getS3Settings(tdb: TenantDb): Promise<S3SettingsRow | null> {
  return (
    (await tdb.get<S3SettingsRow>("SELECT * FROM tenant_s3_settings", [])) ?? null
  );
}

export async function getTenantStorageProvider(tdb: TenantDb): Promise<StorageProvider> {
  const row = await tdb.get<{ storage_provider: string }>(
    "SELECT storage_provider FROM tenant_settings",
    [],
  );
  return row?.storage_provider === "s3" ? "s3" : "local";
}

export function isS3ConfigComplete(row: S3SettingsRow | null): boolean {
  return Boolean(
    row &&
      row.enabled === 1 &&
      row.bucket_name &&
      row.region &&
      row.access_key_id &&
      row.secret_access_key_enc,
  );
}

// ---------------------------------------------------------------------------
// Storage driver abstraction
// ---------------------------------------------------------------------------

/** What a browser or mail app is told about a stored file when it is opened from its public address. */
export interface ObjectHeaders {
  contentType?: string;
  contentDisposition?: string;
  /** How long a browser or mail app may keep the file (S3 only). */
  cacheControl?: string;
}

export interface StorageDriver {
  readonly provider: StorageProvider;
  /** Trusted resolved S3 object reference for an existing CMS attachment. */
  getObjectReference?(relativePath:string):{bucket:string;region:string;object_key:string};
  /** Optional immutable-version capability. VersionId is AWS identity, never CMS revision. */
  getSourceVersion?(relativePath: string): Promise<{s3_version_id: string; size_bytes: number}>;
  readSourceVersionStream?(relativePath: string, s3VersionId: string): Promise<NodeJS.ReadableStream>;
  /** `headers` apply to object stores that serve the file themselves (S3); local disk ignores them. */
  write(relativePath: string, buffer: Buffer, headers?: ObjectHeaders): Promise<void>;
  /** The content type and disposition the store will send, or null when the object is missing or has none to report. */
  getObjectHeaders?(relativePath: string): Promise<ObjectHeaders | null>;
  /** Change them in place (no re-upload through this server). */
  setObjectHeaders?(relativePath: string, headers: ObjectHeaders): Promise<void>;
  read(relativePath: string): Promise<Buffer>;
  delete(relativePath: string): Promise<void>;
  exists(relativePath: string): Promise<boolean>;
  getSignedDownloadUrl?(relativePath: string, expiresSeconds: number): Promise<string>;
  /** Permanent HTTPS object URL (no query signature). Requires public-read on the object/bucket. */
  getPublicObjectUrl?(relativePath: string): string;
  /**
   * Streaming variants (document bulk export). Optional so any other
   * implementation keeps working through read()/write(); the two built-in
   * drivers implement both, so an export never holds a whole file — let alone
   * a whole ZIP — in memory.
   */
  readStream?(relativePath: string): Promise<NodeJS.ReadableStream>;
  /** Store the file at `absSourcePath` (a local temp file) under `relativePath`. */
  writeFromFile?(relativePath: string, absSourcePath: string): Promise<void>;
  writeAgentSource?(relativePath: string, absSourcePath: string, bytes: number, sha256: string, account: string): Promise<void>;
  /**
   * The storage provider's own malware verdict for this object (CMS-250), or
   * null while there is none yet. Absent on drivers whose provider has no
   * scanning (local disk). See services/malwareScan.ts.
   */
  getMalwareScanResult?(relativePath: string): Promise<string | null>;
}

/** Object tag Amazon GuardDuty Malware Protection for S3 writes on every scanned object. */
export const GUARDDUTY_SCAN_TAG = "GuardDutyMalwareScanStatus";

/**
 * Virtual-hosted-style S3 HTTPS URL with no signature query params.
 * Path segments are URI-encoded; slashes are preserved.
 */
export function buildPublicS3ObjectUrl(bucket: string, region: string, objectKey: string): string {
  const b = bucket.trim();
  const r = region.trim() || "us-east-1";
  if (!b) throw new Error("s3_bucket_missing");
  const key = objectKey
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  // Virtual-hosted-style works for all AWS regions including us-east-1.
  return `https://${b}.s3.${r}.amazonaws.com/${key}`;
}

class LocalDiskDriver implements StorageDriver {
  readonly provider = "local" as const;

  async write(relativePath: string, buffer: Buffer): Promise<void> {
    const abs = path.join(UPLOADS_ROOT, relativePath);
    ensureDirFor(abs);
    fs.writeFileSync(abs, buffer);
  }
  async read(relativePath: string): Promise<Buffer> {
    return fs.readFileSync(path.join(UPLOADS_ROOT, relativePath));
  }
  async delete(relativePath: string): Promise<void> {
    try {
      fs.unlinkSync(path.join(UPLOADS_ROOT, relativePath));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  async exists(relativePath: string): Promise<boolean> {
    return fs.existsSync(path.join(UPLOADS_ROOT, relativePath));
  }
  async readStream(relativePath: string): Promise<NodeJS.ReadableStream> {
    const abs = path.join(UPLOADS_ROOT, relativePath);
    // Surface a missing file as a rejected promise (like read()), not as a
    // late 'error' event on a stream something is already piping.
    await fs.promises.access(abs, fs.constants.R_OK);
    return fs.createReadStream(abs);
  }
  async writeFromFile(relativePath: string, absSourcePath: string): Promise<void> {
    const abs = path.join(UPLOADS_ROOT, relativePath);
    ensureDirFor(abs);
    await fs.promises.copyFile(absSourcePath, abs);
  }
}

export const localDiskDriver: StorageDriver = new LocalDiskDriver();

class S3Driver implements StorageDriver {
  readonly provider = "s3" as const;
  private client: S3Client;
  private bucket: string;
  private region: string;
  private prefix: string;

  constructor(cfg: { bucket: string; region: string; accessKeyId: string; secretAccessKey: string; prefix: string }) {
    this.client = new S3Client({
      region: cfg.region,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
      ...s3EndpointOptions(),
    });
    this.bucket = cfg.bucket;
    this.region = cfg.region;
    this.prefix = cfg.prefix;
  }

  getObjectReference(relativePath:string):{bucket:string;region:string;object_key:string}{
    return {bucket:this.bucket,region:this.region,object_key:this.key(relativePath)};
  }

  async getSourceVersion(relativePath: string): Promise<{s3_version_id:string;size_bytes:number}> {
    const out=await this.client.send(new HeadObjectCommand({Bucket:this.bucket,Key:this.key(relativePath)}),{abortSignal:AbortSignal.timeout(30000)});
    if (!out.VersionId || out.VersionId === "null" || !Number.isSafeInteger(out.ContentLength) || out.ContentLength! <= 0)
      throw Object.assign(new Error("source_versioning_unavailable"),{code:"source_versioning_unavailable"});
    return {s3_version_id:out.VersionId,size_bytes:out.ContentLength!};
  }

  async writeAgentSource(relativePath: string, absSourcePath: string, bytes: number, digest: string, account: string): Promise<void> {
    const status = await this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket, ExpectedBucketOwner: account }),
      { abortSignal: AbortSignal.timeout(10000) });
    if (status.Status !== "Enabled") throw new Error("source_versioning_unavailable");
    const body = fs.createReadStream(absSourcePath);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: this.key(relativePath), Body: body, ContentType: "application/pdf",
        ContentLength: bytes, ChecksumSHA256: Buffer.from(digest, "hex").toString("base64"),
        IfNoneMatch: "*", ExpectedBucketOwner: account,
      }), { abortSignal: AbortSignal.timeout(60000) });
    } catch (error) {
      // A repeat submission may reuse the copy. Its immutable bytes are rechecked by the caller.
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw error;
    } finally {
      body.destroy();
    }
  }

  async readSourceVersionStream(relativePath: string, s3VersionId: string): Promise<NodeJS.ReadableStream> {
    if (!s3VersionId || s3VersionId === "null") throw new Error("source_version_required");
    const out=await this.client.send(new GetObjectCommand({Bucket:this.bucket,Key:this.key(relativePath),VersionId:s3VersionId}),{abortSignal:AbortSignal.timeout(30000)});
    if (!out.Body || out.VersionId !== s3VersionId) {
      (out.Body as unknown as {destroy?:()=>void} | undefined)?.destroy?.();
      throw new Error("source_version_mismatch");
    }
    return out.Body as unknown as NodeJS.ReadableStream;
  }

  private key(relativePath: string): string {
    // relativePath is always "<tenantId>/<documentId>/<file>" built from
    // integer ids + whitelisted extension — no traversal risk.
    return `${this.prefix}${relativePath}`;
  }

  async write(relativePath: string, buffer: Buffer, headers?: ObjectHeaders): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(relativePath),
        Body: buffer,
        ...(headers?.contentType ? { ContentType: headers.contentType } : {}),
        ...(headers?.contentDisposition ? { ContentDisposition: headers.contentDisposition } : {}),
        ...(headers?.cacheControl ? { CacheControl: headers.cacheControl } : {}),
      }),
    );
  }
  async getObjectHeaders(relativePath: string): Promise<ObjectHeaders | null> {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }));
      return { contentType: out.ContentType, contentDisposition: out.ContentDisposition };
    } catch {
      return null;
    }
  }
  async setObjectHeaders(relativePath: string, headers: ObjectHeaders): Promise<void> {
    const key = this.key(relativePath);
    // S3 changes metadata only by copying the object onto itself: the bytes never pass through this server, and the
    // user metadata is carried over. No ACL is sent, as with write(), so the object stays as public as it was.
    const current = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: key,
        CopySource: encodeURIComponent(`${this.bucket}/${key}`).replace(/%2F/g, "/"),
        MetadataDirective: "REPLACE",
        Metadata: current.Metadata,
        ContentType: headers.contentType ?? current.ContentType,
        ContentDisposition: headers.contentDisposition ?? current.ContentDisposition,
        CacheControl: current.CacheControl,
      }),
    );
  }
  async read(relativePath: string): Promise<Buffer> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }),
    );
    if (!out.Body) throw new Error("s3_empty_body");
    const bytes = await out.Body.transformToByteArray();
    return Buffer.from(bytes);
  }
  async delete(relativePath: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }),
    );
  }
  async exists(relativePath: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }),
      );
      return true;
    } catch {
      return false;
    }
  }
  async readStream(relativePath: string): Promise<NodeJS.ReadableStream> {
    const out = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }),
    );
    if (!out.Body) throw new Error("s3_empty_body");
    // In Node the SDK's Body is an http.IncomingMessage (a Readable).
    return out.Body as unknown as NodeJS.ReadableStream;
  }
  async writeFromFile(relativePath: string, absSourcePath: string): Promise<void> {
    const size = (await fs.promises.stat(absSourcePath)).size;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(relativePath),
        Body: fs.createReadStream(absSourcePath),
        ContentLength: size,
      }),
    );
  }

  async getMalwareScanResult(relativePath: string): Promise<string | null> {
    // Needs s3:GetObjectTagging on the bucket for this tenant's access key.
    const out = await this.client.send(
      new GetObjectTaggingCommand({ Bucket: this.bucket, Key: this.key(relativePath) }),
    );
    return out.TagSet?.find((t) => t.Key === GUARDDUTY_SCAN_TAG)?.Value ?? null;
  }

  async getSignedDownloadUrl(relativePath: string, expiresSeconds: number): Promise<string> {
    const ttl = Number.isFinite(expiresSeconds) ? Math.max(1, Math.floor(expiresSeconds)) : 300;
    return getSignedUrl(
      this.client as unknown as Parameters<typeof getSignedUrl>[0],
      new GetObjectCommand({ Bucket: this.bucket, Key: this.key(relativePath) }) as unknown as Parameters<typeof getSignedUrl>[1],
      { expiresIn: ttl },
    );
  }

  getPublicObjectUrl(relativePath: string): string {
    return buildPublicS3ObjectUrl(this.bucket, this.region, this.key(relativePath));
  }
}

// ---------------------------------------------------------------------------
// Driver resolution (10-min in-memory cache keyed by tenant_id, mirroring the
// SSO discovery cache pattern)
// ---------------------------------------------------------------------------

interface DriverCacheEntry {
  driver: StorageDriver;
  expiresAt: number;
}
const driverCache = new Map<number, DriverCacheEntry>();
const DRIVER_TTL_MS = 10 * 60 * 1000;

export function invalidateStorageDriverCache(tenantId: number): void {
  driverCache.delete(tenantId);
}

export function buildS3DriverFromRow(row: S3SettingsRow): StorageDriver {
  return new S3Driver({
    bucket: row.bucket_name!,
    region: row.region!,
    accessKeyId: row.access_key_id!,
    secretAccessKey: decryptS3Secret(row.secret_access_key_enc!),
    prefix: row.path_prefix ?? "",
  });
}

/**
 * Driver for NEW writes: the tenant's currently-selected provider.
 * Falls back to local disk (with a warning) when 's3' is selected but the
 * config is incomplete/disabled or the secret can't be decrypted.
 * Returns the resolved provider so the caller can stamp assets.storage_provider
 * with what was ACTUALLY used, not what was configured.
 */
export async function getStorageDriver(
  tenantId: number,
  tdb: TenantDb,
): Promise<StorageDriver> {
  if ((await getTenantStorageProvider(tdb)) !== "s3") return localDiskDriver;

  const hit = driverCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.driver;

  const row = await getS3Settings(tdb);
  if (!isS3ConfigComplete(row)) {
    logger.warn(
      { tenantId },
      "storage_provider=s3 but tenant_s3_settings incomplete/disabled — falling back to local disk",
    );
    return localDiskDriver;
  }
  try {
    const driver = buildS3DriverFromRow(row!);
    driverCache.set(tenantId, { driver, expiresAt: Date.now() + DRIVER_TTL_MS });
    return driver;
  } catch (e) {
    logger.warn(
      { tenantId, err: (e as Error).message },
      "failed to construct S3 driver — falling back to local disk",
    );
    return localDiskDriver;
  }
}

export interface MigrateLocalToS3Result {
  migrated: number;
  skipped: number;
  errors: Array<{ asset_id: number; error: string }>;
}

/**
 * Copy existing local-disk assets into the tenant's S3 bucket and restamp
 * `assets.storage_provider`. New-upload routing is unchanged: switching the
 * tenant to S3 never moves historical files until this runs.
 * Local copies are left in place (S3 becomes the read source after restamp).
 */
export async function migrateLocalAssetsToS3(
  tenantId: number,
  tdb: TenantDb,
): Promise<MigrateLocalToS3Result> {
  if ((await getTenantStorageProvider(tdb)) !== "s3") {
    throw new Error("s3_not_selected");
  }
  const driver = await getStorageDriver(tenantId, tdb);
  if (driver.provider !== "s3") {
    throw new Error("s3_not_configured");
  }

  const rows = await tdb.all<{
    id: number;
    file_path: string | null;
    watermarked_file_path: string | null;
    converted_pdf_path: string | null;
  }>(
    `SELECT id, file_path, watermarked_file_path, converted_pdf_path
       FROM assets
      WHERE COALESCE(storage_provider, 'local') <> 's3'`,
    [],
  );

  const result: MigrateLocalToS3Result = { migrated: 0, skipped: 0, errors: [] };
  if (rows.length === 0) {
    result.skipped = 0;
    return result;
  }

  for (const a of rows) {
    const paths = [a.file_path, a.watermarked_file_path, a.converted_pdf_path].filter(
      (p): p is string => Boolean(p?.trim()),
    );
    try {
      for (const rel of paths) {
        if (!(await localDiskDriver.exists(rel))) {
          throw new Error(`local_file_missing:${rel}`);
        }
        await driver.write(rel, await localDiskDriver.read(rel));
      }
      await tdb.run("UPDATE assets SET storage_provider = 's3' WHERE id = ?", [a.id]);
      result.migrated += 1;
    } catch (e) {
      result.errors.push({ asset_id: a.id, error: (e as Error).message });
    }
  }
  return result;
}

export async function countLocalAssets(tdb: TenantDb): Promise<number> {
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM assets
      WHERE COALESCE(storage_provider, 'local') <> 's3'`,
    [],
  );
  return row?.n ?? 0;
}

/**
 * Driver for reads/deletes/variant-writes of an EXISTING asset: resolved from
 * the asset row's own storage_provider (where the bytes actually live), never
 * from the tenant's current setting.
 */
export async function getDriverForAsset(
  tenantId: number,
  tdb: TenantDb,
  assetProvider: string | null | undefined,
): Promise<StorageDriver> {
  if (assetProvider !== "s3") return localDiskDriver;
  const hit = driverCache.get(tenantId);
  if (hit && hit.expiresAt > Date.now()) return hit.driver;
  const row = await getS3Settings(tdb);
  // Deliberately ignore `enabled` here: the asset's bytes live in S3
  // regardless of whether the tenant has since switched away. As long as
  // credentials exist we can still serve the file.
  if (!row || !row.bucket_name || !row.region || !row.access_key_id || !row.secret_access_key_enc) {
    logger.warn(
      { tenantId },
      "asset stored in s3 but tenant_s3_settings missing credentials — reads will fail",
    );
    throw new Error("s3_config_missing");
  }
  const driver = buildS3DriverFromRow(row);
  driverCache.set(tenantId, { driver, expiresAt: Date.now() + DRIVER_TTL_MS });
  return driver;
}

/**
 * Temporary S3 GET URL for an existing asset. Throws `ASSET_NOT_ON_S3` when
 * the bytes are not in S3 (local disk has no presign).
 */
export async function getSignedDownloadUrl(
  tenantId: number,
  tdb: TenantDb,
  assetProvider: string | null | undefined,
  relativePath: string,
  expiresSeconds: number,
): Promise<string> {
  const driver = await getDriverForAsset(tenantId, tdb, assetProvider);
  if (driver.provider !== "s3" || typeof driver.getSignedDownloadUrl !== "function") {
    throw new Error("ASSET_NOT_ON_S3");
  }
  return driver.getSignedDownloadUrl(relativePath, expiresSeconds);
}

/**
 * Permanent (unsigned) S3 HTTPS object URL. Throws `ASSET_NOT_ON_S3` when the
 * asset is not on S3. The object must be publicly readable (bucket policy /
 * ACL) for anonymous browsers or Salesforce to fetch it — CMS does not change
 * object ACLs here.
 */
export async function getPublicS3ObjectUrl(
  tenantId: number,
  tdb: TenantDb,
  assetProvider: string | null | undefined,
  relativePath: string,
): Promise<string> {
  const driver = await getDriverForAsset(tenantId, tdb, assetProvider);
  if (driver.provider !== "s3" || typeof driver.getPublicObjectUrl !== "function") {
    throw new Error("ASSET_NOT_ON_S3");
  }
  return driver.getPublicObjectUrl(relativePath);
}

// ---------------------------------------------------------------------------
// Local-scratch helpers for processing pipelines (watermark / conversion)
// that need real files on disk (sharp, pdf-lib, soffice).
//
// For the local driver both are near-no-ops against UPLOADS_ROOT.
// For S3: fetchToLocal downloads into a temp scratch dir; storeFromLocal
// uploads the produced file and removes the scratch copy.
// ---------------------------------------------------------------------------

export interface LocalizedFile {
  absPath: string;
  cleanup: () => void;
}

export async function fetchToLocal(
  driver: StorageDriver,
  relativePath: string,
): Promise<LocalizedFile> {
  if (driver.provider === "local") {
    return { absPath: path.join(UPLOADS_ROOT, relativePath), cleanup: () => {} };
  }
  const buf = await driver.read(relativePath);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-s3-"));
  const abs = path.join(dir, path.basename(relativePath));
  fs.writeFileSync(abs, buf);
  return {
    absPath: abs,
    cleanup: () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

/**
 * Returns the absolute path a processing step should WRITE its output to.
 * Local: the canonical UPLOADS_ROOT location (write is final). S3: a temp
 * scratch path — call storeFromLocal afterwards to persist.
 */
export function localOutputPath(
  driver: StorageDriver,
  relativePath: string,
): LocalizedFile {
  if (driver.provider === "local") {
    const abs = path.join(UPLOADS_ROOT, relativePath);
    ensureDirFor(abs);
    return { absPath: abs, cleanup: () => {} };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-s3-out-"));
  return {
    absPath: path.join(dir, path.basename(relativePath)),
    cleanup: () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export async function storeFromLocal(
  driver: StorageDriver,
  relativePath: string,
  absPath: string,
): Promise<void> {
  if (driver.provider === "local") return; // already written in place
  await driver.write(relativePath, fs.readFileSync(absPath));
}

// ---------------------------------------------------------------------------
// Connection test (HeadBucket) — used by POST /api/admin/storage/s3/test.
// Never persists anything.
// ---------------------------------------------------------------------------

export async function testS3Connection(cfg: {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const client = new S3Client({
    region: cfg.region,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
    ...s3EndpointOptions(),
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: cfg.bucket }));
    return { ok: true };
  } catch (e) {
    const name = (e as { name?: string }).name ?? "unknown_error";
    return { ok: false, error: name };
  } finally {
    client.destroy();
  }
}

export interface S3ObjectRow {
  key: string;
  size: number;
  last_modified: string | null;
}

export type S3ObjectSortBy = "name" | "size" | "date";
export type S3ObjectSortDir = "asc" | "desc";

function getS3ListResponseShape() {
  return {} as {
    Contents?: Array<{ Key?: string; Size?: number; LastModified?: Date }>;
    IsTruncated?: boolean;
    NextContinuationToken?: string;
  };
}

function getTrimmedS3Key(prefix: string, key: string): string {
  if (!key) return "";
  if (!prefix) return key;
  if (!key.startsWith(prefix)) return key;
  return key.slice(prefix.length).replace(/^\/+/, "");
}

function toS3ObjectRow(prefix: string, key: string | undefined, size: number | undefined, lastModified: Date | undefined): S3ObjectRow | null {
  if (!key) return null;
  const trimmedKey = getTrimmedS3Key(prefix, key);
  if (!trimmedKey) return null;
  return {
    key: trimmedKey,
    size: typeof size === "number" ? size : 0,
    last_modified: lastModified ? lastModified.toISOString() : null,
  };
}

function nextS3ContinuationToken(response: ReturnType<typeof getS3ListResponseShape>): string | undefined {
  return response.IsTruncated ? response.NextContinuationToken ?? undefined : undefined;
}

export function sortS3Objects<T extends S3ObjectRow>(
  rows: T[],
  options: { query?: string; sortBy?: S3ObjectSortBy; sortDir?: S3ObjectSortDir } = {},
): T[] {
  const query = (options.query ?? "").trim().toLowerCase();
  const sortBy = options.sortBy ?? "name";
  const sortDir = options.sortDir ?? "asc";
  const multiplier = sortDir === "asc" ? 1 : -1;
  const filtered = query ? rows.filter((row) => row.key.toLowerCase().includes(query)) : rows.slice();

  filtered.sort((a, b) => {
    if (sortBy === "size") {
      return (a.size - b.size) * multiplier || a.key.localeCompare(b.key);
    }
    if (sortBy === "date") {
      const aDate = a.last_modified ? new Date(a.last_modified).getTime() : 0;
      const bDate = b.last_modified ? new Date(b.last_modified).getTime() : 0;
      return (aDate - bDate) * multiplier || a.key.localeCompare(b.key);
    }
    return a.key.localeCompare(b.key) * multiplier;
  });

  return filtered;
}

export async function getS3ObjectList(tdb: TenantDb): Promise<
  | { ok: true; objects: S3ObjectRow[] }
  | { ok: false; error: string }
> {
  const row = await getS3Settings(tdb);
  if (!isS3ConfigComplete(row)) return { ok: false, error: "s3_not_configured" };

  const bucket = row!.bucket_name!;
  const region = row!.region!;
  const accessKeyId = row!.access_key_id!;
  let secretAccessKey: string;
  try {
    secretAccessKey = decryptS3Secret(row!.secret_access_key_enc!);
  } catch (e) {
    return { ok: false, error: "secret_decrypt_failed" };
  }

  const prefix = (row!.path_prefix ?? "").replace(/^\/+/, "");
  const client = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    ...s3EndpointOptions(),
  });
  const objects: S3ObjectRow[] = [];
  let continuationToken: string | undefined;

  try {
    do {
      const response = (await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        ContinuationToken: continuationToken,
      }))) as ReturnType<typeof getS3ListResponseShape>;

      for (const o of response.Contents ?? []) {
        const row = toS3ObjectRow(prefix, o.Key, o.Size, o.LastModified);
        if (row) objects.push(row);
      }

      continuationToken = nextS3ContinuationToken(response);
    } while (continuationToken);

    return { ok: true, objects: sortS3Objects(objects, { sortBy: "name", sortDir: "asc" }) };
  } catch (e) {
    const name = (e as { name?: string }).name ?? "s3_list_error";
    return { ok: false, error: name };
  } finally {
    try { client.destroy(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Usage breakdown: list objects under the tenant's configured prefix and
// produce totals and a grouped breakdown by the first path segment after
// the prefix. Returns { ok: true, totalBytes, totalObjects, groups } or
// { ok: false, error }.
// ---------------------------------------------------------------------------
export async function getS3UsageBreakdown(tdb: TenantDb): Promise<
  | { ok: true; totalBytes: number; totalObjects: number; groups: Array<{ key: string; bytes: number; objects: number }> }
  | { ok: false; error: string }
> {
  const row = await getS3Settings(tdb);
  if (!isS3ConfigComplete(row)) return { ok: false, error: "s3_not_configured" };

  const bucket = row!.bucket_name!;
  const region = row!.region!;
  const accessKeyId = row!.access_key_id!;
  let secretAccessKey: string;
  try {
    secretAccessKey = decryptS3Secret(row!.secret_access_key_enc!);
  } catch (e) {
    return { ok: false, error: "secret_decrypt_failed" };
  }

  const client = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    ...s3EndpointOptions(),
  });
  const prefix = (row!.path_prefix ?? "").replace(/^\/+/, "");
  let continuationToken: string | undefined = undefined;
  let totalBytes = 0;
  let totalObjects = 0;
  const groups = new Map<string, { bytes: number; objects: number }>();

  try {
    do {
      const response = (await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        ContinuationToken: continuationToken,
      }))) as ReturnType<typeof getS3ListResponseShape>;
      const contents = response.Contents ?? [];

      for (const o of contents) {
        const key = o.Key ?? "";
        const size = typeof o.Size === "number" ? o.Size : 0;
        totalBytes += size;
        totalObjects += 1;

        const rel = getTrimmedS3Key(prefix, key).replace(/^\/+/, "");
        const seg = rel.split("/")[0] || "(root)";
        const g = groups.get(seg) ?? { bytes: 0, objects: 0 };
        g.bytes += size;
        g.objects += 1;
        groups.set(seg, g);
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken ?? undefined : undefined;
    } while (continuationToken);

    const groupArr = Array.from(groups.entries()).map(([key, v]) => ({ key, bytes: v.bytes, objects: v.objects }));
    groupArr.sort((a, b) => b.bytes - a.bytes);
    return { ok: true, totalBytes, totalObjects, groups: groupArr };
  } catch (e) {
    const name = (e as { name?: string }).name ?? "s3_list_error";
    return { ok: false, error: name };
  } finally {
    try { client.destroy(); } catch { /* ignore */ }
  }
}

export async function getAdoptionStorageSummary(tdb: TenantDb): Promise<{
  configured: boolean;
  usage: { total_bytes: number; total_objects: number } | null;
  usage_error?: string;
}> {
  const row = await getS3Settings(tdb);
  if (!isS3ConfigComplete(row)) return { configured: false, usage: null };
  const usage = await getS3UsageBreakdown(tdb);
  if (!usage.ok) return { configured: true, usage: null, usage_error: usage.error };
  return {
    configured: true,
    usage: { total_bytes: usage.totalBytes, total_objects: usage.totalObjects },
  };
}
