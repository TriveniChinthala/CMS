import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  VocabularyError,
  addValue,
  createVocabulary,
  deactivateValue,
  deleteVocabulary,
  listValues,
  listVocabularies,
  listVocabularyCapableFields,
  renameVocabulary,
  setFieldVocabulary,
  resolveVocabularyLabels,
  resolveVocabularyOptions,
  updateValue,
  vocabularyIdFromConfig,
} from "../src/services/controlledVocabulary.js";

// ---------------------------------------------------------------------------
// Controlled vocabularies — Roadmap #23.
//
// What would actually hurt:
//
//   1. BREAKING EXISTING FIELDS. Every field_definitions row in every tenant
//      today carries inline options and no vocabulary_id. If any of them stops
//      resolving, every document form that uses it breaks. This is the single
//      most important thing in this file.
//   2. INACTIVE VALUES. Documents store the VALUE STRING, not a foreign key.
//      An inactive value must vanish from what new documents are OFFERED while
//      staying available for DISPLAY — otherwise approved material silently
//      loses the label it was approved under.
//   3. TENANT ISOLATION. Terminology is tenant-governed; one tenant seeing or
//      resolving another's vocabulary is a leak.
//   4. GRACEFUL DEGRADE. A field pointing at a deleted vocabulary must fall
//      back to its inline options, not render an empty, unfillable dropdown.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  objectTypeId: number;
}

async function seed(db: Db, label: string): Promise<Fixture> {
  const rid = `${label}${Math.random().toString(36).slice(2, 8)}`;
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

  const tenantId = num(await db.run(
    "INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')",
    [`Vocab ${rid}`, `vocab-${rid}`],
  ));
  const tdb = getTenantDb(db, tenantId);
  const objectTypeId = num(await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', ?, 'VOC', 24)",
    [`promo-${rid}`],
  ));
  return { tenantId, tdb, objectTypeId };
}

/**
 * The resolution the app actually performs, lifted from resolvePickerOptions in
 * routes/object-types.ts. Kept in step with it by the backward-compatibility
 * tests below, which assert the INLINE branch is untouched.
 */
async function resolveAsApp(
  tdb: TenantDb,
  config: Record<string, unknown>,
): Promise<Array<{ value: string; label: string }>> {
  const vocabId = vocabularyIdFromConfig(config);
  if (vocabId !== null) {
    const resolved = await resolveVocabularyOptions(tdb, vocabId);
    if (resolved !== null) return resolved;
  }
  const raw = (config as { options?: unknown }).options;
  const opts = Array.isArray(raw) ? raw : [];
  return opts
    .map((o) => {
      if (typeof o === "string" || typeof o === "number") {
        return { value: String(o), label: String(o) };
      }
      if (o && typeof o === "object") {
        const value = String((o as { value?: unknown }).value ?? "");
        const label = String((o as { label?: unknown }).label ?? (o as { value?: unknown }).value ?? "");
        return { value, label };
      }
      return { value: "", label: "" };
    })
    .filter((o) => o.value !== "");
}

// ---------------------------------------------------------------------------
describe("controlled vocabularies — CRUD", () => {
  it("creates a vocabulary, derives a slug, and lists it with value counts", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "crud");
      const vocab = await createVocabulary(fx.tdb, { name: "Target Audience" });
      assert.equal(vocab.name, "Target Audience");
      assert.equal(vocab.slug, "target-audience");

      await addValue(fx.tdb, vocab.id, { value: "hcp", label: "Healthcare Professional" });
      await addValue(fx.tdb, vocab.id, { value: "patient", label: "Patient" });
      const retired = await addValue(fx.tdb, vocab.id, { value: "payer", label: "Payer" });
      await deactivateValue(fx.tdb, vocab.id, retired.id);

      const list = await listVocabularies(fx.tdb);
      assert.equal(list.length, 1);
      assert.equal(Number(list[0]!.value_count), 3);
      assert.equal(Number(list[0]!.active_value_count), 2);
    });
  });

  it("assigns order_index by append and keeps the admin order", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "order");
      const v = await createVocabulary(fx.tdb, { name: "Channel" });
      await addValue(fx.tdb, v.id, { value: "print" });
      await addValue(fx.tdb, v.id, { value: "digital" });
      await addValue(fx.tdb, v.id, { value: "email" });

      const opts = await resolveVocabularyOptions(fx.tdb, v.id);
      assert.deepEqual(opts!.map((o) => o.value), ["print", "digital", "email"]);

      // Reorder: move email to the front.
      const values = await listValues(fx.tdb, v.id);
      const email = values.find((x) => x.value === "email")!;
      await updateValue(fx.tdb, v.id, email.id, { order_index: -1 });

      const reordered = await resolveVocabularyOptions(fx.tdb, v.id);
      assert.deepEqual(reordered!.map((o) => o.value), ["email", "print", "digital"]);
    });
  });

  it("defaults a missing label to the value, and refuses a blank value", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "label");
      const v = await createVocabulary(fx.tdb, { name: "Format" });
      const row = await addValue(fx.tdb, v.id, { value: "a4" });
      assert.equal(row.label, "a4");

      await assert.rejects(
        () => addValue(fx.tdb, v.id, { value: "   " }),
        (e: unknown) => e instanceof VocabularyError && e.code === "value_required",
      );
    });
  });

  it("refuses duplicate vocabulary names and duplicate values within one vocabulary", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "dupe");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await assert.rejects(
        () => createVocabulary(fx.tdb, { name: "Audience" }),
        (e: unknown) => e instanceof VocabularyError && e.code === "name_taken",
      );

      await addValue(fx.tdb, v.id, { value: "hcp" });
      await assert.rejects(
        () => addValue(fx.tdb, v.id, { value: "hcp" }),
        (e: unknown) => e instanceof VocabularyError && e.code === "value_taken",
      );

      // The same value in a DIFFERENT vocabulary is fine — the constraint is
      // per-vocabulary, not tenant-wide.
      const other = await createVocabulary(fx.tdb, { name: "Secondary Audience" });
      const ok = await addValue(fx.tdb, other.id, { value: "hcp" });
      assert.equal(ok.value, "hcp");
    });
  });

  it("renames a vocabulary without moving its slug", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "rename");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      const renamed = await renameVocabulary(fx.tdb, v.id, "Target Audience");
      assert.equal(renamed.name, "Target Audience");
      // The slug is the stable handle; a rename is a presentation change.
      assert.equal(renamed.slug, "audience");
    });
  });

  it("refuses to rename or fetch a vocabulary that does not exist", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "missing");
      await assert.rejects(
        () => renameVocabulary(fx.tdb, 99_999_999, "Nope"),
        (e: unknown) => e instanceof VocabularyError && e.code === "vocabulary_not_found",
      );
      await assert.rejects(
        () => addValue(fx.tdb, 99_999_999, { value: "x" }),
        (e: unknown) => e instanceof VocabularyError && e.code === "vocabulary_not_found",
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("controlled vocabularies — inactive values", () => {
  it("excludes an inactive value from the offered options but does NOT delete it", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "inactive");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });
      const payer = await addValue(fx.tdb, v.id, { value: "payer", label: "Payer" });

      await deactivateValue(fx.tdb, v.id, payer.id);

      const offered = await resolveVocabularyOptions(fx.tdb, v.id);
      assert.deepEqual(offered!.map((o) => o.value), ["hcp"]);

      // The row survives — this is the whole reason deactivate exists rather
      // than delete.
      const all = await listValues(fx.tdb, v.id);
      assert.equal(all.length, 2);
      assert.equal(all.find((x) => x.value === "payer")!.is_active, 0);
    });
  });

  it("still resolves the LABEL of an inactive value, so historical documents display correctly", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "histlabel");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });
      const payer = await addValue(fx.tdb, v.id, { value: "payer", label: "Payer" });
      await deactivateValue(fx.tdb, v.id, payer.id);

      // A document approved last year has "payer" sitting in its data_json.
      // It must not render as a bare slug just because the term was retired.
      const labels = await resolveVocabularyLabels(fx.tdb, v.id);
      assert.equal(labels.get("payer"), "Payer");
      assert.equal(labels.get("hcp"), "Healthcare Professional");
    });
  });

  it("can reactivate a retired value", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "react");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      const payer = await addValue(fx.tdb, v.id, { value: "payer", label: "Payer" });
      await deactivateValue(fx.tdb, v.id, payer.id);
      assert.equal((await resolveVocabularyOptions(fx.tdb, v.id))!.length, 0);

      await updateValue(fx.tdb, v.id, payer.id, { is_active: true });
      assert.deepEqual(
        (await resolveVocabularyOptions(fx.tdb, v.id))!.map((o) => o.value),
        ["payer"],
      );
    });
  });
});

// ---------------------------------------------------------------------------
describe("controlled vocabularies — field resolution and BACKWARD COMPATIBILITY", () => {
  it("an existing field with inline options and NO vocabulary_id is completely unaffected", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "compat");

      // A vocabulary exists in the tenant — the point is that its existence
      // changes nothing for a field that did not opt in.
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });

      // Both inline shapes that exist in the wild today: the admin UI writes
      // string[], the seed writes {value,label}[].
      const stringForm = { options: ["VA", "GP", "Specialist"] };
      const objectForm = {
        options: [
          { value: "hcp", label: "Doctors" },
          { value: "patient", label: "Patients" },
        ],
      };

      assert.deepEqual(await resolveAsApp(fx.tdb, stringForm), [
        { value: "VA", label: "VA" },
        { value: "GP", label: "GP" },
        { value: "Specialist", label: "Specialist" },
      ]);
      // Note "hcp" keeps the FIELD's own label ("Doctors"), not the
      // vocabulary's — proof the vocabulary was not consulted at all.
      assert.deepEqual(await resolveAsApp(fx.tdb, objectForm), [
        { value: "hcp", label: "Doctors" },
        { value: "patient", label: "Patients" },
      ]);
    });
  });

  it("a field WITH vocabulary_id resolves from the vocabulary and ignores its inline options", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "optin");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });
      await addValue(fx.tdb, v.id, { value: "patient", label: "Patient" });

      const config = {
        vocabulary_id: v.id,
        // Stale inline options left behind from before the field opted in.
        options: ["old-one", "old-two"],
      };
      assert.deepEqual(await resolveAsApp(fx.tdb, config), [
        { value: "hcp", label: "Healthcare Professional" },
        { value: "patient", label: "Patient" },
      ]);
    });
  });

  it("REPLACES rather than merges, so a centrally retired term cannot come back via inline options", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "replace");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });
      const payer = await addValue(fx.tdb, v.id, { value: "payer", label: "Payer" });
      await deactivateValue(fx.tdb, v.id, payer.id);

      // The field's stale inline list still names "payer". If resolution
      // MERGED, the admin's central retirement would be silently overridden —
      // which is the exact failure mode central governance exists to prevent.
      const config = { vocabulary_id: v.id, options: ["payer", "hcp"] };
      const resolved = await resolveAsApp(fx.tdb, config);
      assert.deepEqual(resolved.map((o) => o.value), ["hcp"]);
      assert.ok(!resolved.some((o) => o.value === "payer"));
    });
  });

  it("falls back to inline options when the vocabulary has been deleted", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "degrade");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });

      const config = { vocabulary_id: v.id, options: ["fallback-a", "fallback-b"] };
      assert.deepEqual(
        (await resolveAsApp(fx.tdb, config)).map((o) => o.value), ["hcp"],
      );

      await deleteVocabulary(fx.tdb, v.id);

      // A field whose vocabulary vanished must stay FILLABLE.
      assert.deepEqual(
        (await resolveAsApp(fx.tdb, config)).map((o) => o.value),
        ["fallback-a", "fallback-b"],
      );
    });
  });

  it("treats a malformed vocabulary_id as absent rather than erroring", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "malformed");
      for (const bad of [null, undefined, 0, -3, "abc", {}, [], 1.5]) {
        assert.equal(vocabularyIdFromConfig({ vocabulary_id: bad }), null,
          `expected ${JSON.stringify(bad)} to read as no vocabulary`);
      }
      // The numeric-string form an admin UI round-trip produces IS accepted.
      assert.equal(vocabularyIdFromConfig({ vocabulary_id: "7" }), 7);

      // And a malformed one still resolves the field's inline options.
      assert.deepEqual(
        (await resolveAsApp(fx.tdb, { vocabulary_id: "abc", options: ["x"] })).map((o) => o.value),
        ["x"],
      );
    });
  });

  it("resolveVocabularyOptions returns null (not []) for an unknown vocabulary", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "nullcase");
      // The distinction is load-bearing: [] would mean "this vocabulary is
      // empty, offer nothing", null means "no such vocabulary, use the
      // fallback". Collapsing them would make a deleted vocabulary produce an
      // unfillable field.
      assert.equal(await resolveVocabularyOptions(fx.tdb, 99_999_999), null);

      const empty = await createVocabulary(fx.tdb, { name: "Empty" });
      assert.deepEqual(await resolveVocabularyOptions(fx.tdb, empty.id), []);
    });
  });
});

// ---------------------------------------------------------------------------
describe("controlled vocabularies — tenant isolation", () => {
  it("never lists or resolves another tenant's vocabulary", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "tenantA");
      const b = await seed(db, "tenantB");

      const vA = await createVocabulary(a.tdb, { name: "Audience" });
      await addValue(a.tdb, vA.id, { value: "hcp", label: "Healthcare Professional" });

      // Tenant B has its own, same-named vocabulary — a name collision across
      // tenants must be legal, and must not merge the two.
      const vB = await createVocabulary(b.tdb, { name: "Audience" });
      await addValue(b.tdb, vB.id, { value: "vet", label: "Veterinarian" });

      const listA = await listVocabularies(a.tdb);
      const listB = await listVocabularies(b.tdb);
      assert.equal(listA.length, 1);
      assert.equal(listB.length, 1);
      assert.notEqual(listA[0]!.id, listB[0]!.id);

      // Resolving tenant A's vocabulary id from tenant B's context finds
      // nothing — which correctly degrades to the inline fallback rather than
      // leaking A's terms.
      assert.equal(await resolveVocabularyOptions(b.tdb, vA.id), null);
      assert.equal(await resolveVocabularyOptions(a.tdb, vB.id), null);

      assert.deepEqual(
        (await resolveVocabularyOptions(a.tdb, vA.id))!.map((o) => o.value), ["hcp"],
      );
      assert.deepEqual(
        (await resolveVocabularyOptions(b.tdb, vB.id))!.map((o) => o.value), ["vet"],
      );
    });
  });

  it("cannot add a value to another tenant's vocabulary", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "addA");
      const b = await seed(db, "addB");
      const vA = await createVocabulary(a.tdb, { name: "Audience" });

      await assert.rejects(
        () => addValue(b.tdb, vA.id, { value: "sneaky" }),
        (e: unknown) => e instanceof VocabularyError && e.code === "vocabulary_not_found",
      );
      assert.deepEqual(await listValues(a.tdb, vA.id), []);
    });
  });
});

// ---------------------------------------------------------------------------
describe("controlled vocabularies — field attachment", () => {
  /** A select field carrying inline options, as every existing field does. */
  async function makeField(
    tdb: TenantDb, objectTypeId: number, name: string, slug: string,
    fieldType: string, config: Record<string, unknown>,
  ): Promise<number> {
    return Number((await tdb.run(
      `INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json)
       VALUES (?, ?, ?, ?, 0, 0, ?)`,
      [objectTypeId, name, slug, fieldType, JSON.stringify(config)],
    )).lastInsertRowid);
  }

  it("lists only vocabulary-capable field types, with their inline option counts", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "capable");
      await makeField(fx.tdb, fx.objectTypeId, "Audience", "audience", "single_select",
        { options: ["hcp", "patient"] });
      await makeField(fx.tdb, fx.objectTypeId, "Channel", "channel", "channel_picker",
        { choices: ["print", "digital", "email"] });
      // Not a picklist — must not appear.
      await makeField(fx.tdb, fx.objectTypeId, "Title", "title-field", "text", {});
      // A relational picker sourced from a tenant table — also not applicable.
      await makeField(fx.tdb, fx.objectTypeId, "Brand", "brand-field", "brand_picker", {});

      const fields = await listVocabularyCapableFields(fx.tdb);
      assert.deepEqual(fields.map((f) => f.slug).sort(), ["audience", "channel"]);

      const audience = fields.find((f) => f.slug === "audience")!;
      assert.equal(audience.vocabulary_id, null);
      assert.equal(audience.inline_option_count, 2);
      // channel_picker keeps its options under `choices`, not `options` — the
      // count has to read both keys.
      const channel = fields.find((f) => f.slug === "channel")!;
      assert.equal(channel.inline_option_count, 3);
      assert.equal(channel.object_type_name, "Promo");
    });
  });

  it("attaching MERGES vocabulary_id into config_json and leaves the inline options intact", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "attach");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp", label: "Healthcare Professional" });

      const fieldId = await makeField(fx.tdb, fx.objectTypeId, "Audience", "audience",
        "single_select", { options: ["old-a", "old-b"], required_note: "keep me" });

      await setFieldVocabulary(fx.tdb, fieldId, v.id);

      const row = await fx.tdb.get<{ config_json: string }>(
        "SELECT config_json FROM field_definitions WHERE id = ?", [fieldId],
      );
      const config = JSON.parse(row!.config_json) as Record<string, unknown>;
      assert.equal(config.vocabulary_id, v.id);
      // Everything else survived — this is what makes detaching a clean revert.
      assert.deepEqual(config.options, ["old-a", "old-b"]);
      assert.equal(config.required_note, "keep me");

      // And the field now resolves from the vocabulary.
      assert.deepEqual((await resolveAsApp(fx.tdb, config)).map((o) => o.value), ["hcp"]);
    });
  });

  it("detaching restores the field's previous inline behaviour exactly", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "detach");
      const v = await createVocabulary(fx.tdb, { name: "Audience" });
      await addValue(fx.tdb, v.id, { value: "hcp" });

      const fieldId = await makeField(fx.tdb, fx.objectTypeId, "Audience", "audience",
        "single_select", { options: ["old-a", "old-b"] });

      await setFieldVocabulary(fx.tdb, fieldId, v.id);
      await setFieldVocabulary(fx.tdb, fieldId, null);

      const row = await fx.tdb.get<{ config_json: string }>(
        "SELECT config_json FROM field_definitions WHERE id = ?", [fieldId],
      );
      const config = JSON.parse(row!.config_json) as Record<string, unknown>;
      assert.ok(!("vocabulary_id" in config), "vocabulary_id should be removed, not nulled");
      assert.deepEqual((await resolveAsApp(fx.tdb, config)).map((o) => o.value),
        ["old-a", "old-b"]);
    });
  });

  it("refuses to attach a field to a vocabulary from another tenant", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "fattA");
      const b = await seed(db, "fattB");
      const vA = await createVocabulary(a.tdb, { name: "Audience" });
      const fieldB = await makeField(b.tdb, b.objectTypeId, "Audience", "audience",
        "single_select", { options: ["x"] });

      await assert.rejects(
        () => setFieldVocabulary(b.tdb, fieldB, vA.id),
        (e: unknown) => e instanceof VocabularyError && e.code === "vocabulary_not_found",
      );

      const row = await b.tdb.get<{ config_json: string }>(
        "SELECT config_json FROM field_definitions WHERE id = ?", [fieldB],
      );
      assert.ok(!("vocabulary_id" in (JSON.parse(row!.config_json) as object)));
    });
  });

  it("never lists another tenant's fields", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "flistA");
      const b = await seed(db, "flistB");
      await makeField(a.tdb, a.objectTypeId, "A Field", "a-field", "single_select", {});
      await makeField(b.tdb, b.objectTypeId, "B Field", "b-field", "single_select", {});

      assert.deepEqual((await listVocabularyCapableFields(a.tdb)).map((f) => f.slug), ["a-field"]);
      assert.deepEqual((await listVocabularyCapableFields(b.tdb)).map((f) => f.slug), ["b-field"]);
    });
  });
});
