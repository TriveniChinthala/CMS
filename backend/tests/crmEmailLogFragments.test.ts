import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { fragmentsByLog, getFragmentSendHistory, getFragmentUsage, normalizeEmailLog, recordEmailLog } from "../src/services/crmEmailLog.js";

// Sprint 8, G1 part 2: the fragments each Approved Email carried, and usage per fragment (migration 194).

describe("Approved Email: fragments in the email log (migration 194)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let fragV1: number;
  let fragV2: number;
  let fragB: number;
  const H1 = "a".repeat(64);
  const H2 = "b".repeat(64);
  const HB = "c".repeat(64);

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Log', 'log') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    const lc = async (key: string, version: number, status: string, cmsId: string, kind: string, hash: string | null, name: string) => Number((await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id, crm_kind, content_hash, template_name)
       VALUES (?, ?, 's', '<p>b</p>', ?, ?, ?, ?, ?) RETURNING id`,
      [key, version, status, cmsId, kind, hash, name],
    ))!.id);
    await lc("email", 1, "published", "Log_E-2026-0001", "template", "d".repeat(64), "Follow-up");
    fragV1 = await lc("frag_a", 1, "superseded", "Log_F-2026-0001", "fragment", H1, "Efficacy v1");
    fragV2 = await lc("frag_a", 2, "published", "Log_F-2026-0001", "fragment", H2, "Efficacy");
    fragB = await lc("frag_b", 1, "published", "Log_F-2026-0002", "fragment", HB, "Dosing");
  });

  const report = (requestId: string, fragments: unknown, over: Record<string, unknown> = {}) =>
    recordEmailLog(tdb, tenantId, normalizeEmailLog({ requestId, cmsDocumentId: "Log_E-2026-0001", status: "sent", fragments, ...over }), null);
  const code = (e: unknown) => (e as CrmEmailTemplateServiceError).code;

  it("records the fragments in order, each matched to the version whose file hash went out", async () => {
    const r = await report("SE-1", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }, { cmsDocumentId: "Log_F-2026-0001", contentHash: H1 }]);
    assert.equal(r.warnings, undefined);
    const frags = (await fragmentsByLog(tdb, [r.logId])).get(r.logId)!;
    assert.deepEqual(frags.map((f) => [f.cmsDocumentId, f.lifecycleId, f.name]), [
      ["Log_F-2026-0002", fragB, "Dosing"],
      ["Log_F-2026-0001", fragV1, "Efficacy v1"],
    ], "the older version, because that is the file that was sent");
  });

  it("an unknown fragment or hash is kept and reported back, never dropped", async () => {
    const r = await report("SE-2", [{ cmsDocumentId: "Log_F-2026-0009", contentHash: H1 }, { cmsDocumentId: "Log_F-2026-0001", contentHash: "e".repeat(64) }]);
    assert.deepEqual(r.warnings, ["fragment_unknown:Log_F-2026-0009", "fragment_hash_unknown:Log_F-2026-0001"]);
    const frags = (await fragmentsByLog(tdb, [r.logId])).get(r.logId)!;
    assert.equal(frags[0].lifecycleId, null);
    assert.equal(frags[1].lifecycleId, fragV2, "falls back to the published version");
  });

  it("invalid fragment lists are refused whole", () => {
    for (const bad of [
      "x",
      [{ cmsDocumentId: "Log_F-2026-0001", contentHash: "nothex" }],
      [{ cmsDocumentId: "Log_F-2026-0001" }, { cmsDocumentId: "Log_F-2026-0001" }],
      Array.from({ length: 6 }, (_, i) => ({ cmsDocumentId: `Log_F-2026-000${i}` })),
      [{ cmsDocumentId: "bad id!" }],
    ]) {
      assert.throws(() => normalizeEmailLog({ requestId: "X", cmsDocumentId: "Log_E-2026-0001", status: "sent", fragments: bad }), (e: unknown) => code(e) === "invalid_email_log");
    }
    assert.equal(normalizeEmailLog({ requestId: "X", cmsDocumentId: "Log_E-2026-0001", status: "sent" }).fragments, null, "not reported");
  });

  it("a later report replaces the list; one that leaves it out keeps it", async () => {
    await report("SE-3", [{ cmsDocumentId: "Log_F-2026-0001", contentHash: H2 }]);
    const again = await report("SE-3", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }]);
    assert.deepEqual((await fragmentsByLog(tdb, [again.logId])).get(again.logId)!.map((f) => f.cmsDocumentId), ["Log_F-2026-0002"]);
    const kept = await report("SE-3", undefined, { delivery: { status: "delivered", openCount: 1 } });
    assert.deepEqual((await fragmentsByLog(tdb, [kept.logId])).get(kept.logId)!.map((f) => f.cmsDocumentId), ["Log_F-2026-0002"]);
  });

  it("usage per fragment counts sent doctor emails with their opens and clicks; test sends are not usage", async () => {
    await report("SE-4", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }], { delivery: { status: "delivered", openCount: 2, clickCount: 1 } });
    await report("SE-5", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }], { delivery: { status: "delivered" } });
    await report("SE-6", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }], { test: true });
    await report("SE-7", [{ cmsDocumentId: "Log_F-2026-0002", contentHash: HB }], { status: "failed", statusMessage: "nope" });
    const u = (await getFragmentUsage(tdb, tenantId)).get(fragB)!;
    assert.deepEqual({ sent: u.sent, opened: u.opened, clicked: u.clicked }, { sent: 2, opened: 1, clicked: 1 });
    const history = await getFragmentSendHistory(tdb, tenantId, fragB);
    assert.equal(history.length, 4, "the fragment's history lists every email that carried it, tests and failures included");
  });
});
