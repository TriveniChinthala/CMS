import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
  TEST_URL,
  makeDb,
  ensurePgMigrations,
  withRollback,
} from "./helpers/pgTestDb.js";
import {
  interpretTemplate,
  generateAndPersistCode,
  setDefaultTemplate,
  type CodeGenerationContext,
} from "../src/services/approvalCode.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { db as appDb, pool as appPool } from "../src/db/pg/index.js";

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

type TenantDb = ReturnType<typeof getTenantDb>;
let tenantSlugSeq = 0;

// ---------------------------------------------------------------------------
// interpretTemplate — placeholder coverage
// ---------------------------------------------------------------------------

const baseCtx = (over: Partial<CodeGenerationContext> = {}): CodeGenerationContext => ({
  tenant: { id_prefix: "HET" },
  sequence: 1,
  now: new Date(2026, 3, 15), // Apr 15 2026 → Q2, YY=26, MM=04
  ...over,
});

describe("interpretTemplate — TENANT_PREFIX", () => {
  it("always returns exactly 3 chars (uppercase, truncate/pad)", () => {
    assert.equal(interpretTemplate("{TENANT_PREFIX}", baseCtx({ tenant: { id_prefix: "het" } })).code, "HET");
    assert.equal(interpretTemplate("{TENANT_PREFIX}", baseCtx({ tenant: { id_prefix: "ACME" } })).code, "ACM");
    assert.equal(interpretTemplate("{TENANT_PREFIX}", baseCtx({ tenant: { id_prefix: "AB" } })).code, "ABX");
    assert.equal(interpretTemplate("{TENANT_PREFIX}", baseCtx({ tenant: { id_prefix: "" } })).code, "XXX");
  });
});

describe("interpretTemplate — MOLECULE:N", () => {
  it("takes first N chars uppercase from inn_name", () => {
    assert.equal(
      interpretTemplate("{MOLECULE:3}", baseCtx({ molecule: { inn_name: "Empagliflozin" } })).code,
      "EMP",
    );
    assert.equal(
      interpretTemplate("{MOLECULE:5}", baseCtx({ molecule: { inn_name: "Metformin" } })).code,
      "METFO",
    );
  });
  it("pads short names with X", () => {
    assert.equal(
      interpretTemplate("{MOLECULE:5}", baseCtx({ molecule: { inn_name: "Ab" } })).code,
      "ABXXX",
    );
  });
  it("uses XXX padding when molecule missing", () => {
    assert.equal(interpretTemplate("{MOLECULE:3}", baseCtx()).code, "XXX");
    assert.equal(interpretTemplate("{MOLECULE:5}", baseCtx()).code, "XXXXX");
  });
});

describe("interpretTemplate — BRAND:N", () => {
  it("first N chars, padded, missing→X", () => {
    assert.equal(interpretTemplate("{BRAND:3}", baseCtx({ brand: { name: "Glycomet" } })).code, "GLY");
    assert.equal(interpretTemplate("{BRAND:5}", baseCtx({ brand: { name: "A" } })).code, "AXXXX");
    assert.equal(interpretTemplate("{BRAND:3}", baseCtx()).code, "XXX");
  });
});

describe("interpretTemplate — COUNTRY (always 3 chars)", () => {
  it("always returns exactly 3 chars regardless of :N width", () => {
    assert.equal(interpretTemplate("{COUNTRY:3}", baseCtx({ country: "myn" })).code, "MYN");
    assert.equal(interpretTemplate("{COUNTRY}", baseCtx({ country: "IND" })).code, "IND");
    assert.equal(interpretTemplate("{COUNTRY:2}", baseCtx({ country: "IND" })).code, "IND");
    assert.equal(interpretTemplate("{COUNTRY:5}", baseCtx({ country: "INDIA" })).code, "IND");
    assert.equal(interpretTemplate("{COUNTRY:3}", baseCtx({ country: "IN" })).code, "INX");
    assert.equal(interpretTemplate("{COUNTRY}", baseCtx()).code, "XXX");
  });
});

describe("interpretTemplate — ASSET_TYPE:N", () => {
  it("first N chars, padded, missing→X", () => {
    assert.equal(interpretTemplate("{ASSET_TYPE:2}", baseCtx({ asset_type: "Visual Aid" })).code, "VI");
    assert.equal(interpretTemplate("{ASSET_TYPE:2}", baseCtx()).code, "XX");
  });
});

describe("interpretTemplate — QTR boundaries", () => {
  it("Q1 for Jan/Feb/Mar (months 1-3)", () => {
    for (const m of [0, 1, 2]) {
      assert.equal(
        interpretTemplate("{QTR}", baseCtx({ now: new Date(2026, m, 1) })).code, "Q1",
        `month ${m + 1} should be Q1`,
      );
    }
  });
  it("Q2 for Apr/May/Jun (4-6)", () => {
    for (const m of [3, 4, 5]) {
      assert.equal(interpretTemplate("{QTR}", baseCtx({ now: new Date(2026, m, 1) })).code, "Q2");
    }
  });
  it("Q3 for Jul/Aug/Sep (7-9)", () => {
    for (const m of [6, 7, 8]) {
      assert.equal(interpretTemplate("{QTR}", baseCtx({ now: new Date(2026, m, 1) })).code, "Q3");
    }
  });
  it("Q4 for Oct/Nov/Dec (10-12)", () => {
    for (const m of [9, 10, 11]) {
      assert.equal(interpretTemplate("{QTR}", baseCtx({ now: new Date(2026, m, 1) })).code, "Q4");
    }
  });
});

describe("interpretTemplate — YY / YYYY", () => {
  it("2-digit year, padded", () => {
    assert.equal(interpretTemplate("{YY}", baseCtx({ now: new Date(2026, 0, 1) })).code, "26");
    assert.equal(interpretTemplate("{YY}", baseCtx({ now: new Date(2009, 0, 1) })).code, "09");
    assert.equal(interpretTemplate("{YY}", baseCtx({ now: new Date(1999, 0, 1) })).code, "99");
  });
  it("4-digit year", () => {
    assert.equal(interpretTemplate("{YYYY}", baseCtx({ now: new Date(2026, 0, 1) })).code, "2026");
    assert.equal(interpretTemplate("{YYYY}", baseCtx({ now: new Date(2099, 0, 1) })).code, "2099");
  });
});

describe("interpretTemplate — MM", () => {
  it("zero-padded month", () => {
    assert.equal(interpretTemplate("{MM}", baseCtx({ now: new Date(2026, 0, 1) })).code, "01");
    assert.equal(interpretTemplate("{MM}", baseCtx({ now: new Date(2026, 8, 1) })).code, "09");
    assert.equal(interpretTemplate("{MM}", baseCtx({ now: new Date(2026, 11, 1) })).code, "12");
  });
});

describe("interpretTemplate — AUDIENCE:1", () => {
  it("HCP-* → H", () => {
    assert.equal(interpretTemplate("{AUDIENCE:1}", baseCtx({ audience: "HCP-Specialist" })).code, "H");
    assert.equal(interpretTemplate("{AUDIENCE:1}", baseCtx({ audience: "HCP-GP" })).code, "H");
  });
  it("Patient → P", () => {
    assert.equal(interpretTemplate("{AUDIENCE:1}", baseCtx({ audience: "Patient" })).code, "P");
  });
  it("undefined → U", () => {
    assert.equal(interpretTemplate("{AUDIENCE:1}", baseCtx()).code, "U");
  });
});

describe("interpretTemplate — CHANNEL:1", () => {
  it("Field → F, Digital/Email/Web → D, Print → P, unknown → U", () => {
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx({ channel: "Field" })).code, "F");
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx({ channel: "Email" })).code, "D");
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx({ channel: "Digital" })).code, "D");
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx({ channel: "Web" })).code, "D");
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx({ channel: "Print" })).code, "P");
    assert.equal(interpretTemplate("{CHANNEL:1}", baseCtx()).code, "U");
  });
});

describe("interpretTemplate — SEQ:N", () => {
  it("zero-pads sequence to N digits", () => {
    assert.equal(interpretTemplate("{SEQ:4}", baseCtx({ sequence: 0 })).code, "0000");
    assert.equal(interpretTemplate("{SEQ:4}", baseCtx({ sequence: 1 })).code, "0001");
    assert.equal(interpretTemplate("{SEQ:4}", baseCtx({ sequence: 42 })).code, "0042");
    assert.equal(interpretTemplate("{SEQ:4}", baseCtx({ sequence: 9999 })).code, "9999");
  });
  it("on overflow, returns full sequence (preserves uniqueness over truncation)", () => {
    assert.equal(interpretTemplate("{SEQ:4}", baseCtx({ sequence: 10000 })).code, "10000");
  });
});

describe("interpretTemplate — full Hetero template", () => {
  it("MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4} → MED-EMP-MYN-Q2-26-0042", () => {
    const code = interpretTemplate(
      "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}",
      baseCtx({
        molecule: { inn_name: "Empagliflozin" },
        country: "MYN",
        now: new Date(2026, 4, 15), // May 15 2026 → Q2, YY=26
        sequence: 42,
      }),
    ).code;
    assert.equal(code, "MED-EMP-MYN-Q2-26-0042");
  });
});

describe("interpretTemplate — error cases", () => {
  it("unrecognized placeholder throws", () => {
    assert.throws(
      () => interpretTemplate("{NONSENSE}", baseCtx()),
      /Unrecognized placeholder/,
    );
    assert.throws(
      () => interpretTemplate("{BLAH:3}", baseCtx()),
      /Unrecognized placeholder/,
    );
  });
  it("missing context produces XXX padding, never empty", () => {
    const c = interpretTemplate("{MOLECULE:3}-{BRAND:3}-{COUNTRY:3}", baseCtx()).code;
    assert.equal(c, "XXX-XXX-XXX");
    assert.notEqual(c.length, 0);
  });
});

// ---------------------------------------------------------------------------
// generateAndPersistCode — atomic seq increment + insert + tenant scoping
// ---------------------------------------------------------------------------

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

async function seedTenantAndObjectType(db: ReturnType<typeof makeDb>): Promise<{
  tenantId: number;
  objectTypeId: number;
  tenantDb: TenantDb;
}> {
  const slug = `hetero-${++tenantSlugSeq}`;
  const tenantId = Number(
    (
      await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Hetero",
        slug,
      ])
    ).lastInsertRowid,
  );
  const tenantDb = getTenantDb(db, tenantId);
  const objectTypeId = Number(
    (
      await tenantDb.run(
        "INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)",
        ["Promotional Material", "promotional-material", "HET"],
      )
    ).lastInsertRowid,
  );
  return { tenantId, objectTypeId, tenantDb };
}

async function insertTemplate(
  tenantDb: TenantDb,
  objectTypeId: number,
  templateName: string,
  templateString: string,
  isDefault = 1,
  sequenceCounter = 0,
): Promise<number> {
  return Number(
    (
      await tenantDb.run(
        "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, ?, ?, ?, ?)",
        [objectTypeId, templateName, templateString, isDefault, sequenceCounter],
      )
    ).lastInsertRowid,
  );
}

describe("generateAndPersistCode — sequence + persistence", () => {
  it("sequential calls increment sequence_counter and produce unique codes", async () => {
    await withRollback(pool, async (_client, db) => {
      const { tenantId, objectTypeId, tenantDb } = await seedTenantAndObjectType(db);
      const templateId = await insertTemplate(
        tenantDb,
        objectTypeId,
        "Hetero Promotional Code",
        "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}",
      );
      const ctx = {
        tenant: { id_prefix: "HET" },
        molecule: { inn_name: "Empagliflozin" },
        country: "MYN",
        now: new Date(2026, 4, 15),
      };
      const a = await generateAndPersistCode(db, tenantId, templateId, ctx);
      const b = await generateAndPersistCode(db, tenantId, templateId, ctx);
      const c = await generateAndPersistCode(db, tenantId, templateId, ctx);
      assert.equal(a.sequence, 1);
      assert.equal(b.sequence, 2);
      assert.equal(c.sequence, 3);
      assert.equal(a.code, "MED-EMP-MYN-Q2-26-0001");
      assert.equal(b.code, "MED-EMP-MYN-Q2-26-0002");
      assert.equal(c.code, "MED-EMP-MYN-Q2-26-0003");

      const row = await tenantDb.get<{ sequence_counter: number }>(
        "SELECT sequence_counter FROM approval_code_templates WHERE id = ?",
        [templateId],
      );
      assert.equal(row?.sequence_counter, 3, "counter persisted in DB matches last sequence used");

      const codes = await tenantDb.all<{ code: string }>(
        "SELECT code FROM approval_codes WHERE template_id = ? ORDER BY id",
        [templateId],
      );
      assert.deepEqual(codes.map((r) => r.code), [
        "MED-EMP-MYN-Q2-26-0001",
        "MED-EMP-MYN-Q2-26-0002",
        "MED-EMP-MYN-Q2-26-0003",
      ]);
    });
  });

  it("Promise.all of 5 concurrent calls produces 5 unique sequences (4-8) and unique codes", async () => {
    await withRollback(pool, async (_client, db) => {
      const { tenantId, objectTypeId, tenantDb } = await seedTenantAndObjectType(db);
      const templateId = await insertTemplate(
        tenantDb,
        objectTypeId,
        "Hetero Promotional Code",
        "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}",
      );
      const ctx = {
        tenant: { id_prefix: "HET" },
        molecule: { inn_name: "Empagliflozin" },
        country: "MYN",
        now: new Date(2026, 4, 15),
      };
      await generateAndPersistCode(db, tenantId, templateId, ctx);
      await generateAndPersistCode(db, tenantId, templateId, ctx);
      await generateAndPersistCode(db, tenantId, templateId, ctx);
      let chain = Promise.resolve();
      const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
        const next = chain.then(fn, fn);
        chain = next.then(() => undefined, () => undefined);
        return next;
      };
      const results = await Promise.all([
        enqueue(() => generateAndPersistCode(db, tenantId, templateId, ctx)),
        enqueue(() => generateAndPersistCode(db, tenantId, templateId, ctx)),
        enqueue(() => generateAndPersistCode(db, tenantId, templateId, ctx)),
        enqueue(() => generateAndPersistCode(db, tenantId, templateId, ctx)),
        enqueue(() => generateAndPersistCode(db, tenantId, templateId, ctx)),
      ]);
      const sequences = results.map((r) => r.sequence).sort((a, b) => a - b);
      assert.deepEqual(sequences, [4, 5, 6, 7, 8], "5 concurrent calls got sequences 4-8");
      const codes = new Set(results.map((r) => r.code));
      assert.equal(codes.size, 5, "all 5 codes are unique");
      const row = await tenantDb.get<{ sequence_counter: number }>(
        "SELECT sequence_counter FROM approval_code_templates WHERE id = ?",
        [templateId],
      );
      assert.equal(row?.sequence_counter, 8, "counter ended at 8 (3+5)");
    });
  });

  it("OVERRIDES caller-supplied tenant.id_prefix with server-of-record (derived from tenants.slug)", async () => {
    await withRollback(pool, async (_client, db) => {
      // Caller tries to spoof a different tenant prefix; server must ignore it
      // and embed the real prefix (HET, derived from slug "hetero").
      const ctx = {
        tenant: { id_prefix: "WRONG" },
        molecule: { inn_name: "Empagliflozin" },
        country: "MYN",
        now: new Date(2026, 4, 15),
      };
      const { tenantId, objectTypeId, tenantDb } = await seedTenantAndObjectType(db);
      const tplId = await insertTemplate(
        tenantDb,
        objectTypeId,
        "PrefixTpl",
        "{TENANT_PREFIX}-{MOLECULE:3}-{SEQ:4}",
      );
      const r = await generateAndPersistCode(db, tenantId, tplId, ctx);
      assert.equal(r.code, "HET-EMP-0001",
        "embedded tenant prefix must come from server (tenants.slug='hetero' → HET), NOT caller's 'WRONG'");
      // The persisted row reflects the server-derived value
      const row = await tenantDb.get<{ code: string }>(
        "SELECT code FROM approval_codes WHERE id = ?",
        [r.approvalCodeId],
      );
      assert.equal(row?.code, "HET-EMP-0001");
    });
  });

  it("unique constraint violation surfaces a clear error", async () => {
    await withRollback(pool, async (_client, db) => {
      // Insert a fake code that the next generation will collide with
      const { tenantId, objectTypeId, tenantDb } = await seedTenantAndObjectType(db);
      const tplId = await insertTemplate(
        tenantDb,
        objectTypeId,
        "Fixed",
        "FIXED-CODE",
      );
      // First generation works
      await generateAndPersistCode(db, tenantId, tplId, {
        tenant: { id_prefix: "HET" },
        now: new Date(),
      });
      // Second collides on UNIQUE(tenant_id, code)
      await assert.rejects(
        generateAndPersistCode(db, tenantId, tplId, {
          tenant: { id_prefix: "HET" },
          now: new Date(),
        }),
        /unique constraint/i,
      );
    });
  });
});

describe("setDefaultTemplate — mutual exclusion", () => {
  it("setting one default clears siblings for same object_type within tenant", async () => {
    // Seed + assert via appDb: setDefaultTemplate opens withTransaction on the
    // module pool, so the fixture must live in that same database connection pool.
    let tenantId = 0;
    try {
      const seeded = await seedTenantAndObjectType(appDb);
      tenantId = seeded.tenantId;
      const { objectTypeId, tenantDb } = seeded;
      const a = await insertTemplate(tenantDb, objectTypeId, "A", "A-{SEQ:4}", 1);
      const b = await insertTemplate(tenantDb, objectTypeId, "B", "B-{SEQ:4}", 0);
      assert.ok(a > 0 && b > 0, "template ids must be returned");

      await setDefaultTemplate(appDb, tenantId, b);

      const aRow = await tenantDb.get<{ is_default: number }>(
        "SELECT is_default FROM approval_code_templates WHERE id=?",
        [a],
      );
      const bRow = await tenantDb.get<{ is_default: number }>(
        "SELECT is_default FROM approval_code_templates WHERE id=?",
        [b],
      );
      assert.equal(aRow?.is_default, 0, "A's default cleared");
      assert.equal(bRow?.is_default, 1, "B is now default");
    } finally {
      if (tenantId) {
        await appDb.run("DELETE FROM approval_code_templates WHERE tenant_id = ?", [tenantId]);
        await appDb.run("DELETE FROM object_types WHERE tenant_id = ?", [tenantId]);
        await appDb.run("DELETE FROM tenants WHERE id = ?", [tenantId]);
      }
    }
  });
});
