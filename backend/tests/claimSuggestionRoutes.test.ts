import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  AUTO_ACCEPT_MIN_CONFIDENCE,
  autoAcceptEligibleSuggestions,
  persistClaimSuggestions,
  type ClaimPageMatch,
} from "../src/services/claimSuggestions.js";
import documentsRouter from "../src/routes/documents.js";

// CMS-275
// D275-2: dismissing a claim suggestion takes the same gate as accepting it
//         (legal hold, lock, creator or canEdit). A reader gets 403.
// D275-3: unlinking a claim that came from a suggestion reopens that
//         suggestion (no longer accepted / "Linked automatically"); a rescan
//         offers it again but never re-links it automatically. Dismissed rows
//         are not touched.

const T1 = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fx { creator: number; owner: number; reader: number; doc: number; lockedDoc: number; claims: number[] }
let fx: Fx;
let actor = 0;
let server: http.Server;
let baseUrl = "";

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [T1]);
  const t1 = getTenantDb(db, T1);
  const id = async (sql: string, p: unknown[] = []) => Number((await t1.run(sql, p)).lastInsertRowid);
  const user = async (email: string, roleId: number) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
    await t1.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, roleId]);
    return u;
  };
  const roleAuthor = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Initiator', 'initiator', '', 0)");
  const roleOwner = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical Reviewer', 'medical-reviewer', '', 0)");
  const roleReader = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Stakeholder', 'stakeholder', '', 0)");
  const creator = await user("author@w.com", roleAuthor);
  const owner = await user("med@w.com", roleOwner);
  const reader = await user("reader@w.com", roleReader);
  const ot = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'WCK')");
  const lc = await id("INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, 'Default', 'default', 1)", [ot]);
  const draft = await id("INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)", [lc, roleOwner]);
  const approved = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, issues_approval_code) VALUES (?, 'Approved', 'approved', 1, ?, 1)",
    [lc, roleOwner],
  );
  for (const s of [draft, approved]) {
    await t1.run("INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'view', 1)", [s, roleReader]);
  }
  const tdb = getTenantDb(appDb, T1);
  const doc = async (num: string, stage: number) => Number((await tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional')`,
    [ot, lc, num, num, stage, creator],
  )).lastInsertRowid);
  const d = await doc("WCK-2026-0001", draft);
  const lockedDoc = await doc("WCK-2026-0002", approved);
  const claims: number[] = [];
  for (let i = 0; i < 4; i++) {
    claims.push(await id(
      "INSERT INTO claims (claim_text, claim_type, approval_status, created_by) VALUES (?, 'efficacy', 'approved', ?)",
      [`Claim ${i}`, owner],
    ));
  }
  for (const docId of [d, lockedDoc]) {
    for (const c of claims) {
      await t1.run(
        "INSERT INTO document_claim_suggestions (document_id, claim_id, confidence, matched_snippet) VALUES (?, ?, 0.6, 'x')",
        [docId, c],
      );
    }
  }
  return { creator, owner, reader, doc: d, lockedDoc, claims };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor, tenantId: T1, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/documents", documentsRouter);
  return app;
}

async function call(method: string, path: string): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${baseUrl}/api/documents${path}`, { method, headers: { "Content-Type": "application/json" } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const row = async (docId: number, claimId: number) => (await pool.query(
  "SELECT status, auto_accepted, accepted_at, dismissed_at FROM document_claim_suggestions WHERE document_id = $1 AND claim_id = $2",
  [docId, claimId],
)).rows[0];
const linked = async (docId: number, claimId: number) => Number((await pool.query(
  "SELECT COUNT(*) n FROM document_claims WHERE document_id = $1 AND claim_id = $2", [docId, claimId],
)).rows[0].n);

function match(claimId: number, confidence: number): ClaimPageMatch {
  const g = { kind: "rect" as const, x: 0, y: 0, w: 0.1, h: 0.1 };
  return {
    claim_id: claimId, claim_text: "x", claim_type: "efficacy", matched_variation_id: null, matched_text: "x",
    asset_id: null as unknown as number, asset_file_name: "a.pdf", page: 1, matched_snippet: "rescan", confidence,
    geometry: g, regions: [g],
  };
}

describe("claim suggestion dismiss gate and unlink reset (CMS-275)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("a read-only user can list suggestions but cannot dismiss one", async () => {
    actor = fx.reader;
    assert.equal((await call("GET", `/${fx.doc}/claim-suggestions`)).status, 200);
    const r = await call("POST", `/${fx.doc}/claim-suggestions/${fx.claims[0]}/dismiss`);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "forbidden");
    assert.equal((await row(fx.doc, fx.claims[0])).status, "suggested");
  });

  it("nobody can dismiss on a locked document", async () => {
    actor = fx.owner;
    const r = await call("POST", `/${fx.lockedDoc}/claim-suggestions/${fx.claims[0]}/dismiss`);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "document_locked");
    assert.equal((await row(fx.lockedDoc, fx.claims[0])).status, "suggested");
  });

  it("the creator and the stage owner can dismiss", async () => {
    for (const [u, c] of [[fx.creator, fx.claims[0]], [fx.owner, fx.claims[1]]]) {
      actor = u;
      const r = await call("POST", `/${fx.doc}/claim-suggestions/${c}/dismiss`);
      assert.equal(r.status, 200);
      assert.equal((await row(fx.doc, c)).status, "dismissed");
    }
  });

  it("unlinking an auto-accepted claim reopens its suggestion; a rescan offers it but does not re-link it", async () => {
    const c = fx.claims[2];
    const tdb = getTenantDb(appDb, T1);
    await persistClaimSuggestions(tdb, fx.doc, [match(c, 1)]);
    const accepted = await autoAcceptEligibleSuggestions(tdb, fx.doc, fx.owner);
    assert.deepEqual(accepted.map((a) => a.claim_id), [c]);
    assert.equal((await row(fx.doc, c)).auto_accepted, true);

    actor = fx.owner;
    const del = await call("DELETE", `/${fx.doc}/claims/${c}`);
    assert.equal(del.status, 200);
    assert.equal(await linked(fx.doc, c), 0);
    const after = await row(fx.doc, c);
    assert.equal(after.status, "suggested");
    assert.equal(after.auto_accepted, false);
    assert.equal(after.accepted_at, null);

    const list = await call("GET", `/${fx.doc}/claim-suggestions`);
    const s = list.body.suggestions.find((x: { claim_id: number }) => x.claim_id === c);
    assert.equal(s.status, "suggested");
    assert.equal(s.auto_accepted, false);

    // Rescan: the evidence is refreshed and it is offered again ...
    await persistClaimSuggestions(tdb, fx.doc, [match(c, AUTO_ACCEPT_MIN_CONFIDENCE)]);
    assert.equal((await row(fx.doc, c)).status, "suggested");
    // ... but a person removed this link, so the scan must not put it back.
    assert.deepEqual(await autoAcceptEligibleSuggestions(tdb, fx.doc, fx.owner), []);
    assert.equal(await linked(fx.doc, c), 0);

    // A person can still accept it again.
    const acc = await call("POST", `/${fx.doc}/claim-suggestions/${c}/accept`);
    assert.equal(acc.status, 200);
    assert.equal(await linked(fx.doc, c), 1);
  });

  it("unlinking does not resurrect a dismissed suggestion", async () => {
    const c = fx.claims[0]; // dismissed above
    await pool.query("INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES ($1, $2, $3, $4)", [T1, fx.doc, c, fx.owner]);
    actor = fx.owner;
    assert.equal((await call("DELETE", `/${fx.doc}/claims/${c}`)).status, 200);
    assert.equal((await row(fx.doc, c)).status, "dismissed");
  });
});
