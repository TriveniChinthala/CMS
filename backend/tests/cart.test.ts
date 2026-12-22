import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import cartRouter from "../src/routes/cart.js";
import {
  CartFullError,
  MAX_CART_ITEMS,
  addToCart,
  cartCount,
  emptyCart,
  listCart,
  removeFromCart,
} from "../src/services/cart.js";
import { buildDocumentZip } from "../src/services/documentExport.js";
import { extractArchive } from "../src/services/documentBulkUpload.js";

const TENANT_ID = 1;
const OTHER_TENANT_ID = 2;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);
const writtenFiles: string[] = [];

interface Fixture {
  objectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  roleSpoc: number;
  userAdmin: number;
  userA: number;
  userB: number;
  otherTenantUser: number;
}

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seed(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Other', 'other', 'active')", [OTHER_TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, params: unknown[]) => Number((await tdb.run(sql, params)).lastInsertRowid);
  const roleAdmin = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', 'tenant-admin', '', 0)", []);
  const roleSpoc = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('SPOC', 'spoc', '', 0)", []);
  const user = (email: string) => id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
  const userAdmin = await user("admin@h.com");
  const userA = await user("a@h.com");
  const userB = await user("b@h.com");
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userA, roleSpoc]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userB, roleSpoc]);
  const otherTenantUser = Number((await getTenantDb(db, OTHER_TENANT_ID).run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('o@o.com', 'x', 'O', 'active')", [],
  )).lastInsertRowid);
  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')", []);
  const lifecycleId = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [objectTypeId]);
  const stageDraft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lifecycleId, roleSpoc]);
  const stageReview = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Review', 'review', 1)", [lifecycleId]);
  return { objectTypeId, lifecycleId, stageDraft, stageReview, roleSpoc, userAdmin, userA, userB, otherTenantUser };
}

let n = 0;
async function doc(fx: Fixture, opts: { createdBy?: number; stage?: number; asset?: { bytes: Buffer; locked?: boolean; watermarked?: Buffer; uploadedBy?: number }; expired?: boolean } = {}): Promise<number> {
  n += 1;
  const tdb = getTenantDb(appDb, TENANT_ID);
  const d = Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?)`,
    [fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(n).padStart(4, "0")}`, `Doc ${n}`, opts.stage ?? fx.stageDraft,
      opts.createdBy ?? fx.userA, opts.expired ? "2020-01-01" : null],
  )).lastInsertRowid);
  if (opts.asset) {
    const rel = `${TENANT_ID}/${d}/src.pdf`;
    const abs = path.join(UPLOADS_ROOT, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, opts.asset.bytes);
    writtenFiles.push(abs);
    let wm: string | null = null;
    if (opts.asset.watermarked) {
      wm = `${TENANT_ID}/${d}/wm.pdf`;
      fs.writeFileSync(path.join(UPLOADS_ROOT, wm), opts.asset.watermarked);
      writtenFiles.push(path.join(UPLOADS_ROOT, wm));
    }
    await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, watermarked_file_path, storage_provider, uploaded_by)
       VALUES (?, 'src.pdf', 'application/pdf', ?, ?, 1, ?, ?, 'local', ?)`,
      [d, rel, opts.asset.bytes.length, opts.asset.locked ? 1 : 0, wm, opts.asset.uploadedBy ?? opts.createdBy ?? fx.userA],
    );
  }
  return d;
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  n = 0;
  const fx = await seed(makeDb(pool));
  try { return await fn(fx); } finally { await resetDb(); }
}

let actor = { userId: 0, tenantId: TENANT_ID };
let server: http.Server;
let baseUrl = "";
async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}${p}`, {
    method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: actor.tenantId, passwordChangedAt: null, destroy: (cb: () => void) => cb(),
    };
    next();
  });
  app.use("/api/cart", cartRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await resetDb().catch(() => undefined);
  for (const f of writtenFiles) { try { fs.rmSync(f, { force: true }); fs.rmdirSync(path.dirname(f)); } catch { /* ignore */ } }
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("cart service", () => {
  it("adds idempotently, skips unreadable documents, removes and empties", async () => {
    await withFixture(async (fx) => {
      const a = await doc(fx);
      const b = await doc(fx);
      const hidden = await doc(fx, { createdBy: fx.userAdmin, stage: fx.stageReview }); // userA cannot read it
      const r1 = await addToCart(appDb, TENANT_ID, fx.userA, [a, b, hidden, 99999]);
      assert.deepEqual({ added: r1.added, already: r1.already_present, skipped: r1.skipped, count: r1.count }, { added: 2, already: 0, skipped: 2, count: 2 });
      const r2 = await addToCart(appDb, TENANT_ID, fx.userA, [a]);
      assert.equal(r2.added, 0);
      assert.equal(r2.already_present, 1);
      assert.equal((await cartCount(appDb, TENANT_ID, fx.userA)).count, 2);

      const page = await listCart(appDb, TENANT_ID, fx.userA);
      assert.deepEqual(page.items.map((i) => i.document_id).sort(), [a, b].sort());
      assert.equal(page.per_page, 25);

      assert.equal(await removeFromCart(appDb, TENANT_ID, fx.userA, a), 1);
      assert.equal(await removeFromCart(appDb, TENANT_ID, fx.userA, a), 0, "removing twice is harmless");
      assert.equal(await emptyCart(appDb, TENANT_ID, fx.userA), 1);
      assert.equal((await cartCount(appDb, TENANT_ID, fx.userA)).count, 0);
    });
  });

  it("refuses to go past the capacity, as a whole, with a clear error", async () => {
    await withFixture(async (fx) => {
      // Fill the cart to capacity directly (1,000 readable documents).
      const tdb = getTenantDb(appDb, TENANT_ID);
      await appDb.run(
        `INSERT INTO documents (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
         SELECT ?, ?, ?, 'BULK-' || g, 'Bulk ' || g, ?, ?, 'promotional' FROM generate_series(1, ?) g`,
        [TENANT_ID, fx.objectTypeId, fx.lifecycleId, fx.stageDraft, fx.userA, MAX_CART_ITEMS],
      );
      await appDb.run(
        `INSERT INTO cart_items (tenant_id, user_id, document_id)
         SELECT ?, ?, id FROM documents WHERE tenant_id = ? AND document_number LIKE 'BULK-%'`,
        [TENANT_ID, fx.userA, TENANT_ID],
      );
      assert.equal((await cartCount(appDb, TENANT_ID, fx.userA)).count, MAX_CART_ITEMS);
      const extra = await doc(fx);
      await assert.rejects(() => addToCart(appDb, TENANT_ID, fx.userA, [extra]), (e: unknown) => e instanceof CartFullError);
      const row = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?", [fx.userA]);
      assert.equal(Number(row!.n), MAX_CART_ITEMS, "nothing was added");

      actor = { userId: fx.userA, tenantId: TENANT_ID };
      const http409 = await api("POST", "/api/cart", { document_ids: [extra] });
      assert.equal(http409.status, 409);
      assert.equal(http409.body.error, "cart_full");
      assert.match(http409.body.message, /at most 1000 documents/);
    });
  });

  it("prunes documents the owner can no longer see (archived, or access lost)", async () => {
    await withFixture(async (fx) => {
      const keep = await doc(fx);
      const archived = await doc(fx);
      const lost = await doc(fx);
      await addToCart(appDb, TENANT_ID, fx.userA, [keep, archived, lost]);
      const tdb = getTenantDb(appDb, TENANT_ID);
      await tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [archived]);
      // Access lost: another creator, and a stage userA's role has no grant on.
      await tdb.run("UPDATE documents SET created_by = ?, current_stage_id = ? WHERE id = ?", [fx.userAdmin, fx.stageReview, lost]);
      const count = await cartCount(appDb, TENANT_ID, fx.userA);
      assert.equal(count.count, 1);
      assert.equal(count.pruned, 2);
      const rows = await tdb.all<{ document_id: number }>("SELECT document_id FROM cart_items WHERE user_id = ?", [fx.userA]);
      assert.deepEqual(rows.map((r) => r.document_id), [keep], "the rows are really gone, not just hidden");
    });
  });
});

describe("cart privacy + isolation (HTTP)", () => {
  it("user B can neither see nor change user A's cart; another tenant sees nothing", async () => {
    await withFixture(async (fx) => {
      const a = await doc(fx);
      const shared = await doc(fx, { createdBy: fx.userB }); // readable by A (SPOC owns Draft) and B
      actor = { userId: fx.userA, tenantId: TENANT_ID };
      assert.equal((await api("POST", "/api/cart", { document_ids: [a, shared] })).status, 200);
      assert.equal((await api("GET", "/api/cart/count")).body.count, 2);
      assert.deepEqual((await api("GET", "/api/cart/ids")).body.ids.sort(), [a, shared].sort());

      actor = { userId: fx.userB, tenantId: TENANT_ID };
      assert.equal((await api("GET", "/api/cart/count")).body.count, 0);
      assert.deepEqual((await api("GET", "/api/cart")).body.items, []);
      assert.equal((await api("DELETE", `/api/cart/${a}`)).body.removed, 0);
      await api("DELETE", "/api/cart");

      actor = { userId: fx.userA, tenantId: TENANT_ID };
      assert.equal((await api("GET", "/api/cart/count")).body.count, 2, "B's deletes never touched A's cart");

      actor = { userId: fx.otherTenantUser, tenantId: OTHER_TENANT_ID };
      assert.equal((await api("GET", "/api/cart/count")).body.count, 0);
      const viaWrapper = await getTenantDb(appDb, OTHER_TENANT_ID).all("SELECT id FROM cart_items");
      assert.equal(viaWrapper.length, 0);

      actor = { userId: fx.userA, tenantId: TENANT_ID };
      assert.equal((await api("DELETE", "/api/cart/abc")).status, 400);
      assert.equal((await api("POST", "/api/cart", {})).status, 400);
    });
  });
});

describe("cart download (document export renditions)", () => {
  it("source files: approved ship watermarked only, restrict-source and approvals honoured, expired skipped", async () => {
    await withFixture(async (fx) => {
      const tdb = getTenantDb(appDb, TENANT_ID);
      // tenant_settings has no FK to tenants, so it survives the TRUNCATE
      // between tests: pin the setting explicitly (restricted, the default).
      await appDb.run(
        `INSERT INTO tenant_settings (tenant_id, restrict_source_download) VALUES (?, 1)
         ON CONFLICT (tenant_id) DO UPDATE SET restrict_source_download = 1`, [TENANT_ID],
      );
      const mine = await doc(fx, { asset: { bytes: Buffer.from("%PDF mine") } });
      const approvedWm = await doc(fx, { createdBy: fx.userB, asset: { bytes: Buffer.from("%PDF CLEAN-ORIGINAL"), locked: true, watermarked: Buffer.from("%PDF WATERMARKED") } });
      const approvedNoWm = await doc(fx, { createdBy: fx.userB, asset: { bytes: Buffer.from("%PDF CLEAN-2"), locked: true } });
      const theirs = await doc(fx, { createdBy: fx.userB, asset: { bytes: Buffer.from("%PDF theirs") } });
      const granted = await doc(fx, { createdBy: fx.userB, asset: { bytes: Buffer.from("%PDF granted") } });
      const expired = await doc(fx, { asset: { bytes: Buffer.from("%PDF old") }, expired: true });
      await tdb.run(
        "INSERT INTO download_requests (document_id, requester_id, reason, status, approver_id, expires_at) VALUES (?, ?, 'print', 'approved', ?, '2999-01-01')",
        [granted, fx.userA, fx.userAdmin],
      );

      const src = await buildDocumentZip(appDb, TENANT_ID, [mine, approvedWm, approvedNoWm, theirs, granted, expired], {
        rendition: "source", requestedBy: fx.userA, includeMetadataCsv: false,
      });
      const reasons = Object.fromEntries(src.skipped.map((s) => [s.document_id, s.reason]));
      assert.equal(reasons[approvedNoWm], "watermark_pending");
      assert.equal(reasons[theirs], "source_download_approval_required");
      assert.equal(reasons[expired], "document_expired");
      assert.equal(src.included, 3);
      const files = (await extractArchive(fs.readFileSync(src.zipPath))).files;
      src.cleanup();
      const contents = [...files.entries()].filter(([n]) => n.endsWith(".pdf")).map(([, b]) => b.toString("latin1"));
      assert.ok(contents.includes("%PDF WATERMARKED"), "the approved document ships its watermarked copy");
      assert.ok(!contents.some((c) => c.includes("CLEAN")), "never the clean original of an approved document");
      assert.ok(contents.includes("%PDF mine") && contents.includes("%PDF granted"));

      // With the tenant setting off, the source of someone else's draft is allowed.
      await appDb.run("UPDATE tenant_settings SET restrict_source_download = 0 WHERE tenant_id = ?", [TENANT_ID]);
      const open = await buildDocumentZip(appDb, TENANT_ID, [theirs], { rendition: "source", requestedBy: fx.userA, includeMetadataCsv: false });
      assert.equal(open.included, 1);
      open.cleanup();

      // Viewable renditions never need the source approval.
      const view = await buildDocumentZip(appDb, TENANT_ID, [theirs, approvedNoWm], { rendition: "viewable", includeMetadataCsv: false });
      assert.equal(view.included, 1);
      assert.deepEqual(view.skipped, [{ document_id: approvedNoWm, reason: "watermark_pending" }]);
      view.cleanup();
      await appDb.run("DELETE FROM tenant_settings WHERE tenant_id = ?", [TENANT_ID]);
    });
  });
});
