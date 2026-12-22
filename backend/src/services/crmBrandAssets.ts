/**
 * The brand images of a themed email (services/crmEmailThemes.ts), kept in the tenant's own S3 bucket under `brand/`.
 *
 * Why S3: an email is opened for months, and its pictures must not depend on the CMS being up or reachable. The files
 * ship with the CMS (assets/brand); when a tenant with S3 publishes a branded template, the ones it needs are copied to
 * `brand/` once, and the email links to those public addresses. Without S3, or if the copy fails, the email links to
 * the CMS's own /api/public-brand route instead.
 *
 * The file name carries a short hash of its content, so a changed logo is a new address: an email already sent keeps
 * the picture it was sent with, and a browser or mail proxy never serves an old copy under the new name.
 *
 * The CMS does not set object permissions (like the distributed pages): the bucket policy must allow public reads of
 * `<path prefix>brand/*`. verify-payload checks that with a request to the public address.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { getStorageDriver, type StorageDriver } from "./storageConfig.js";

/** src/services -> src/assets/brand in the source tree, dist -> assets/brand in the bundle (the same convention as the report logo). */
export const BRAND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets/brand");

export const BRAND_PREFIX = "brand/";
const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg" };
const bytesCache = new Map<string, Buffer>();

/** The bytes of one of our brand images, or null when there is no such file. */
export function readBrandAsset(file: string): Buffer | null {
  if (!/^[a-z0-9-]+\.(png|jpg)$/.test(file)) return null;
  const hit = bytesCache.get(file);
  if (hit) return hit;
  const abs = path.join(BRAND_DIR, file);
  if (!fs.existsSync(abs)) return null;
  const bytes = fs.readFileSync(abs);
  bytesCache.set(file, bytes);
  return bytes;
}

/** `brand/logo-acaroid.3f9c1a2b.png`: the name of a file in the bucket, with the first 8 hex digits of its SHA-256. */
export function brandObjectKey(file: string): string | null {
  const bytes = readBrandAsset(file);
  if (!bytes) return null;
  const ext = path.extname(file);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  return `${BRAND_PREFIX}${file.slice(0, -ext.length)}.${hash}${ext}`;
}

/** The public address of each file in the bucket (no network). A file that does not exist is left out. */
export function brandPublicUrls(driver: StorageDriver, files: string[]): Record<string, string> | null {
  if (driver.provider !== "s3" || typeof driver.getPublicObjectUrl !== "function") return null;
  const out: Record<string, string> = {};
  for (const file of files) {
    const key = brandObjectKey(file);
    if (key) out[file] = driver.getPublicObjectUrl(key);
  }
  return Object.keys(out).length === files.length ? out : null;
}

// What this process already put (or found) in a bucket: a publish does not ask S3 about every file again.
const known = new Set<string>();

/**
 * Make sure each file is in the bucket under brand/ and return its public address. Null (so the caller uses the CMS's
 * own address) when the driver is not S3 or anything fails: a publish must not fail because a logo could not be copied.
 */
export async function ensureBrandAssets(driver: StorageDriver, files: string[], scope = ""): Promise<Record<string, string> | null> {
  const urls = brandPublicUrls(driver, files);
  if (!urls) return null;
  try {
    for (const file of files) {
      const key = brandObjectKey(file)!;
      const id = `${scope}|${key}`;
      if (known.has(id)) continue;
      if (!(await driver.exists(key))) {
        await driver.write(key, readBrandAsset(file)!, {
          contentType: TYPES[path.extname(file)],
          // The name changes with the content, so the copy can be kept for good.
          cacheControl: "public, max-age=31536000, immutable",
        });
      }
      known.add(id);
    }
    return urls;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), files }, "could not copy the brand images to S3; the email links to the CMS's own address");
    return null;
  }
}

/** The tenant's driver when it stores in S3, else null. */
async function s3DriverOf(tenantId: number, tdb: TenantDb): Promise<StorageDriver | null> {
  const driver = await getStorageDriver(tenantId, tdb);
  return driver.provider === "s3" ? driver : null;
}

/** For a publish: copy what is missing to the tenant's bucket and return the addresses; null = use the CMS's address. */
export async function publishBrandAssetUrls(tenantId: number, tdb: TenantDb, files: string[]): Promise<Record<string, string> | null> {
  const driver = await s3DriverOf(tenantId, tdb);
  return driver ? ensureBrandAssets(driver, files, String(tenantId)) : null;
}

/** For a dry run or a check: where the files would be (no copying, no network); null = the CMS's address. */
export async function plannedBrandAssetUrls(tenantId: number, tdb: TenantDb, files: string[]): Promise<Record<string, string> | null> {
  const driver = await s3DriverOf(tenantId, tdb);
  return driver ? brandPublicUrls(driver, files) : null;
}

export interface BrandAssetProbe { file: string; url: string; inBucket: boolean; publicStatus: number | null }

/** What is really at those addresses: is the object in the bucket, and can anyone read it? */
export async function probeBrandAssets(driver: StorageDriver, urls: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<BrandAssetProbe[]> {
  const out: BrandAssetProbe[] = [];
  for (const [file, url] of Object.entries(urls)) {
    const key = brandObjectKey(file)!;
    const inBucket = await driver.exists(key).catch(() => false);
    let publicStatus: number | null = null;
    try {
      publicStatus = (await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(6000) })).status;
    } catch {
      publicStatus = null;
    }
    out.push({ file, url, inBucket, publicStatus });
  }
  return out;
}

export const driverForBrandProbe = s3DriverOf;
/** Test hook: forget what this process has already copied. */
export const resetBrandAssetMemory = () => known.clear();
