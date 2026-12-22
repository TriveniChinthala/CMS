/**
 * Shared fixture for the binder feature tests (binderSections, binderBinding,
 * binderAutoFiling, compliancePackage).
 *
 * Committed data (not withRollback) because the HTTP harness runs routes on
 * the APP pool, which cannot see another connection's open transaction. Every
 * test resets with truncateAllTenants, exactly like tests/cart.test.ts.
 *
 * Two tenants: TENANT_ID (the one under test) and OTHER_TENANT_ID (for
 * isolation checks). Users:
 *   admin    tenant admin — reads everything
 *   spoc     SPOC role — reads documents at the Draft stage (owner role) and
 *            nothing at Review unless they created it
 *   other    a user of the other tenant
 */
import "./loadTestEnv.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { type Router } from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./pgTestDb.js";
import { getTenantDb, type TenantDb } from "../../src/db/pg/tenantDb.js";
import { pool as appPool } from "../../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";

export const TENANT_ID = 1;
export const OTHER_TENANT_ID = 2;

export const testPool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
export const appDb = makeDb(appPool);

export interface BinderFixture {
  tdb: TenantDb;
  otherTdb: TenantDb;
  objectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  stageApproved: number;
  roleAdmin: number;
  roleSpoc: number;
  admin: number;
  spoc: number;
  other: number;
  brandA: number;
  brandB: number;
  moleculeA: number;
  otherTenantBrand: number;
  docTypeLeaflet: number;
  docTypeVisual: number;
}

export async function resetDb(): Promise<void> {
  // tenant_settings has no FK to tenants, so the cascade truncate leaves it
  // behind; clear the two fixture tenants' rows explicitly so no later test
  // file inherits a settings row for tenant 1 or 2.
  await testPool.query("DELETE FROM tenant_settings WHERE tenant_id IN ($1, $2)", [TENANT_ID, OTHER_TENANT_ID]);
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(testPool); return; } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

export async function seedBinderFixture(): Promise<BinderFixture> {
  const db = makeDb(testPool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Other', 'other', 'active')", [OTHER_TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const otherTdb = getTenantDb(db, OTHER_TENANT_ID);
  const id = async (sql: string, params: unknown[] = []) => Number((await tdb.run(sql, params)).lastInsertRowid);
  const roleAdmin = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)");
  const roleSpoc = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('SPOC', 'spoc', '', 0)");
  const user = (email: string) => id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
  const admin = await user("admin@h.com");
  const spoc = await user("spoc@h.com");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [spoc, roleSpoc]);
  const other = Number((await otherTdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('o@o.com', 'x', 'O', 'active')",
  )).lastInsertRowid);
  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')");
  const lifecycleId = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [objectTypeId]);
  const stageDraft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lifecycleId, roleSpoc]);
  const stageReview = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Review', 'review', 1)", [lifecycleId]);
  const stageApproved = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code) VALUES (?, 'Approved', 'approved', 2, 1)", [lifecycleId]);
  const brandA = await id("INSERT INTO brands (name) VALUES ('Glycomet')");
  const brandB = await id("INSERT INTO brands (name) VALUES ('Cardace')");
  const moleculeA = await id("INSERT INTO molecules (inn_name) VALUES ('Metformin')");
  const otherTenantBrand = Number((await otherTdb.run("INSERT INTO brands (name) VALUES ('Foreign')")).lastInsertRowid);
  const docTypeLeaflet = await id("INSERT INTO content_taxonomy (type_code, type_label, category, content_type_flag, display_order) VALUES ('LEAF', 'Leaflet', 'Print', 'promotional', 1)");
  const docTypeVisual = await id("INSERT INTO content_taxonomy (type_code, type_label, category, content_type_flag, display_order) VALUES ('VA', 'Visual Aid', 'Print', 'promotional', 2)");
  return {
    tdb: getTenantDb(appDb, TENANT_ID), otherTdb: getTenantDb(appDb, OTHER_TENANT_ID),
    objectTypeId, lifecycleId, stageDraft, stageReview, stageApproved, roleAdmin, roleSpoc,
    admin, spoc, other, brandA, brandB, moleculeA, otherTenantBrand, docTypeLeaflet, docTypeVisual,
  };
}

let docSeq = 0;
export function resetDocSeq(): void { docSeq = 0; }

export interface DocOpts {
  createdBy?: number;
  stage?: number;
  brandId?: number | null;
  moleculeId?: number | null;
  documentTypeId?: number | null;
  country?: string | null;
  materialId?: string | null;
  title?: string;
  expired?: boolean;
  disabled?: boolean;
  approvedAt?: string | null;
}

export async function makeDoc(fx: BinderFixture, opts: DocOpts = {}): Promise<number> {
  docSeq += 1;
  return Number((await fx.tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
                            content_type, brand_id, molecule_id, document_type_id, target_country, material_id,
                            expires_at, is_disabled, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(docSeq).padStart(4, "0")}`, opts.title ?? `Doc ${docSeq}`,
      opts.stage ?? fx.stageDraft, opts.createdBy ?? fx.admin,
      opts.brandId ?? null, opts.moleculeId ?? null, opts.documentTypeId ?? null, opts.country ?? null,
      opts.materialId ?? null, opts.expired ? "2020-01-01" : null, opts.disabled ? 1 : 0, opts.approvedAt ?? null,
    ],
  )).lastInsertRowid);
}

/** A document_versions row (steady_state = approved). Returns the version id. */
export async function makeVersion(
  fx: BinderFixture,
  documentId: number,
  opts: { major: number; minor: number; status: "draft" | "steady_state"; setCurrent?: boolean },
): Promise<number> {
  const prev = await fx.tdb.get<{ n: number | null }>(
    "SELECT MAX(version_number) AS n FROM document_versions WHERE document_id = ?", [documentId],
  );
  const vn = Number(prev?.n ?? 0) + 1;
  const vid = Number((await fx.tdb.run(
    `INSERT INTO document_versions (document_id, version_number, data_json, created_by, major_version, minor_version, version_status)
     VALUES (?, ?, ?, (SELECT created_by FROM documents WHERE id = ?), ?, ?, ?)`,
    [documentId, vn, JSON.stringify({ v: `${opts.major}.${opts.minor}` }), documentId, opts.major, opts.minor, opts.status],
  )).lastInsertRowid);
  if (opts.setCurrent !== false) {
    await fx.tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [vid, documentId]);
  }
  return vid;
}

// ---------------------------------------------------------------------------
// HTTP harness
// ---------------------------------------------------------------------------

export const actor = { userId: 0, tenantId: TENANT_ID };
let server: http.Server | null = null;
let baseUrl = "";

export async function startHarness(mounts: Array<[string, Router]>): Promise<void> {
  await ensurePgMigrations(testPool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null,
      // A distinct session per request: the password re-auth limiter
      // (5/min/session) must not carry over between unrelated test requests.
      id: `binder-test-${Math.random().toString(36).slice(2)}`,
      destroy: (cb: () => void) => cb(),
    };
    next();
  });
  for (const [p, r] of mounts) app.use(p, r);
  server = http.createServer(app);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function stopHarness(): Promise<void> {
  await resetDb().catch(() => undefined);
  cleanupFiles();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  await testPool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
}

export async function api(
  method: string,
  p: string,
  body?: unknown,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; body: any; headers: Headers; raw?: Buffer }> {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("json")) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: null, headers: res.headers, raw: buf };
  }
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

export function as(userId: number, tenantId = TENANT_ID): void {
  actor.userId = userId;
  actor.tenantId = tenantId;
}

export async function withBinderFixture<T>(fn: (fx: BinderFixture) => Promise<T>): Promise<T> {
  await resetDb();
  resetDocSeq();
  const fx = await seedBinderFixture();
  try { return await fn(fx); } finally { await resetDb(); }
}

// ---------------------------------------------------------------------------
// Files (local storage driver) — for export / viewer tests.
// ---------------------------------------------------------------------------

const writtenFiles: string[] = [];

/** An asset row + its bytes on local disk. Returns the asset id. */
export async function makeAsset(
  fx: BinderFixture,
  documentId: number,
  opts: {
    versionId: number | null;
    bytes: string;
    watermarked?: string;
    locked?: boolean;
    rootAssetId?: number | null;
    assetVersion?: number;
    fileName?: string;
  },
): Promise<number> {
  const id = Number((await fx.tdb.run(
    `INSERT INTO assets (document_id, document_version_id, file_name, mime_type, file_path, file_size,
                         asset_version, is_locked, storage_provider, uploaded_by, root_asset_id)
     VALUES (?, ?, ?, 'application/pdf', '', ?, ?, ?, 'local', ?, ?)`,
    [documentId, opts.versionId, opts.fileName ?? "file.pdf", opts.bytes.length, opts.assetVersion ?? 1,
      opts.locked ? 1 : 0, fx.admin, opts.rootAssetId ?? null],
  )).lastInsertRowid);
  const rel = `${TENANT_ID}/binder-test/${documentId}/${id}.pdf`;
  fs.mkdirSync(path.dirname(path.join(UPLOADS_ROOT, rel)), { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_ROOT, rel), opts.bytes);
  writtenFiles.push(path.join(UPLOADS_ROOT, rel));
  let wm: string | null = null;
  if (opts.watermarked !== undefined) {
    wm = `${TENANT_ID}/binder-test/${documentId}/${id}-wm.pdf`;
    fs.writeFileSync(path.join(UPLOADS_ROOT, wm), opts.watermarked);
    writtenFiles.push(path.join(UPLOADS_ROOT, wm));
  }
  await fx.tdb.run(
    "UPDATE assets SET file_path = ?, watermarked_file_path = ?, root_asset_id = COALESCE(root_asset_id, id) WHERE id = ?",
    [rel, wm, id],
  );
  return id;
}

export function cleanupFiles(): void {
  for (const f of writtenFiles) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(path.join(UPLOADS_ROOT, String(TENANT_ID), "binder-test"), { recursive: true, force: true }); } catch { /* ignore */ }
}
