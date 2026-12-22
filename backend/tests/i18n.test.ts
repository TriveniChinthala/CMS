/**
 * Internationalization — Roadmap #68
 *
 * WHY A FRONTEND FEATURE IS TESTED FROM THE BACKEND SUITE
 * ------------------------------------------------------
 * Because this repository has exactly one test runner — backend `node:test` —
 * and the alternative was to stand up a second one (vitest + jsdom +
 * testing-library) for this feature alone. Reaching across into
 * `frontend/src` from here is already the established convention:
 * `briefTypeGuidance.test.ts` imports `frontend/src/lib/briefGuidance.js`
 * directly, and `pushNotifications.test.ts` reads `frontend/src/main.tsx` and
 * `frontend/src/lib/pwa.ts` off disk and asserts on their contents.
 *
 * What that costs is real and worth naming: these tests do not render React.
 * They cannot catch "the <span> was never wired to t()". What they DO catch is
 * every failure mode that lives below the component — a key that no catalogue
 * defines, a Hindi string whose interpolation placeholder was mistyped, a
 * language added to the switcher but rejected by the database, and the actual
 * resolution behaviour of the options this app ships. The "is it wired up"
 * half is covered structurally instead, by TRANSLATED_CALL_SITES below: every
 * `t("…")` key appearing in the files that were translated must exist in the
 * English catalogue, which is the failure that would otherwise reach a user as
 * a raw dotted key in the middle of the sidebar.
 *
 * i18next is a backend devDependency for exactly one reason: so the fallback
 * and switching assertions run against the REAL resolution engine configured
 * with the REAL options object (`frontend/src/i18n/config.ts`), rather than a
 * reimplementation in this file that could agree with itself while the app
 * misbehaves.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  SUPPORTED_LANGUAGE_CODES,
  DEFAULT_LANGUAGE_CODE,
  isSupportedLanguage,
  normaliseLanguage,
} from "../src/services/uiLanguage.js";
import {
  SUPPORTED_LANGUAGES,
  DEFAULT_LANGUAGE,
  i18nInitOptions,
} from "../../frontend/src/i18n/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC = path.resolve(__dirname, "../../frontend/src");
const LOCALES_DIR = path.join(FRONTEND_SRC, "i18n/locales");
const MIGRATION_086 = path.resolve(
  __dirname,
  "../src/db/pg-migrations/086_user_ui_language.sql",
);

/**
 * The files that were actually translated in this pass. Every `t("…")` key in
 * them must resolve. This list is deliberately explicit rather than a glob over
 * `frontend/src`: it doubles as the record of what the translated slice IS, so
 * adding a file here is the deliberate act of saying "this screen is now
 * translated and its keys are covered".
 */
const TRANSLATED_CALL_SITES = [
  "components/app-sidebar.tsx",
  "components/LanguageSwitcher.tsx",
  "layouts/app-layout.tsx",
  "pages/documents.tsx",
  "pages/login.tsx",
];

type Catalog = Record<string, unknown>;

function readCatalog(code: string): Catalog {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${code}.json`), "utf8")) as Catalog;
}

/** "documents.title" -> "…", for every leaf in a nested catalogue. */
function flatten(obj: Catalog, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ik, iv] of flatten(v as Catalog, key)) out.set(ik, iv);
    } else {
      out.set(key, String(v));
    }
  }
  return out;
}

/** The set of {{placeholders}} a string interpolates. */
function placeholders(s: string): Set<string> {
  return new Set([...s.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]));
}

/**
 * i18next appends a plural suffix to the key it looks up ("resultCount" ->
 * "resultCount_one"). Call sites reference the BASE key, so when checking that
 * a used key exists we also accept any of its plural forms.
 */
const PLURAL_SUFFIXES = ["_zero", "_one", "_two", "_few", "_many", "_other"];

function catalogHasKey(flat: Map<string, string>, key: string): boolean {
  if (flat.has(key)) return true;
  return PLURAL_SUFFIXES.some((s) => flat.has(key + s));
}

const EN = readCatalog("en");
const HI = readCatalog("hi");
const EN_FLAT = flatten(EN);
const HI_FLAT = flatten(HI);

// ---------------------------------------------------------------------------
// Catalogue integrity
// ---------------------------------------------------------------------------

describe("i18n catalogues", () => {
  it("ships a catalogue for every supported language", () => {
    for (const code of SUPPORTED_LANGUAGE_CODES) {
      assert.ok(
        fs.existsSync(path.join(LOCALES_DIR, `${code}.json`)),
        `missing catalogue for supported language "${code}"`,
      );
    }
  });

  it("English and Hindi define exactly the same keys", () => {
    const missingInHi = [...EN_FLAT.keys()].filter((k) => !HI_FLAT.has(k));
    const extraInHi = [...HI_FLAT.keys()].filter((k) => !EN_FLAT.has(k));
    assert.deepEqual(missingInHi, [], `keys missing from hi.json: ${missingInHi.join(", ")}`);
    // An extra key in hi.json is dead weight at best and, more likely, a key
    // that was renamed in en.json and only half-renamed here.
    assert.deepEqual(extraInHi, [], `keys in hi.json with no English original: ${extraInHi.join(", ")}`);
  });

  it("has no empty strings in any catalogue", () => {
    for (const [code, flat] of [["en", EN_FLAT], ["hi", HI_FLAT]] as const) {
      for (const [k, v] of flat) {
        assert.ok(v.trim().length > 0, `${code}.json: "${k}" is empty`);
      }
    }
  });

  it("keeps interpolation placeholders identical across languages", () => {
    // A translator who writes {{seconds}} as {{second}} produces a string that
    // renders the literal braces to the user. Nothing else would catch it.
    for (const [key, en] of EN_FLAT) {
      const hi = HI_FLAT.get(key)!;
      assert.deepEqual(
        [...placeholders(hi)].sort(),
        [...placeholders(en)].sort(),
        `placeholder mismatch for "${key}": en=${en} / hi=${hi}`,
      );
    }
  });

  it("actually translates the Hindi catalogue rather than copying English", () => {
    // A few values are legitimately identical in both: a product name, an email
    // placeholder, a Latin-script acronym. Everything else being identical would
    // mean somebody duplicated en.json and never translated it.
    const identical = [...EN_FLAT].filter(([k, v]) => HI_FLAT.get(k) === v).map(([k]) => k);
    const ALLOWED_IDENTICAL = new Set(["auth.emailPlaceholder"]);
    const unexpected = identical.filter((k) => !ALLOWED_IDENTICAL.has(k));
    assert.deepEqual(
      unexpected,
      [],
      `hi.json repeats the English string verbatim for: ${unexpected.join(", ")}`,
    );
  });
});

// ---------------------------------------------------------------------------
// The three copies of the supported-language list must agree
// ---------------------------------------------------------------------------

describe("supported language list", () => {
  it("agrees between the frontend config and the backend service", () => {
    assert.deepEqual(
      SUPPORTED_LANGUAGES.map((l) => l.code).sort(),
      [...SUPPORTED_LANGUAGE_CODES].sort(),
    );
  });

  it("agrees with the CHECK constraint in migration 086", () => {
    const sql = fs.readFileSync(MIGRATION_086, "utf8");
    const m = /CHECK\s*\(ui_language IN \(([^)]*)\)\)/i.exec(sql);
    assert.ok(m, "could not find the ui_language CHECK constraint in migration 086");
    const codes = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    assert.deepEqual(codes, [...SUPPORTED_LANGUAGE_CODES].sort());
  });

  it("uses the same default on both sides, and it is English", () => {
    assert.equal(DEFAULT_LANGUAGE, DEFAULT_LANGUAGE_CODE);
    assert.equal(DEFAULT_LANGUAGE_CODE, "en");
  });

  it("gives every language a native label, not just an English one", () => {
    for (const lang of SUPPORTED_LANGUAGES) {
      assert.ok(lang.nativeLabel.trim().length > 0, `${lang.code} has no nativeLabel`);
    }
    // The whole point of the native label is that somebody stranded in a
    // language they cannot read can still find their own.
    const hi = SUPPORTED_LANGUAGES.find((l) => l.code === "hi")!;
    assert.equal(hi.nativeLabel, "हिन्दी");
  });
});

// ---------------------------------------------------------------------------
// Every key used by a translated screen exists
// ---------------------------------------------------------------------------

describe("translated call sites", () => {
  const usedKeys = new Map<string, string[]>();
  for (const rel of TRANSLATED_CALL_SITES) {
    const src = fs.readFileSync(path.join(FRONTEND_SRC, rel), "utf8");
    // t("some.key") / t('some.key') — only literal keys, which is all this
    // slice uses. A computed key would need a different guarantee entirely.
    for (const m of src.matchAll(/\bt\(\s*["']([\w.]+)["']/g)) {
      const list = usedKeys.get(m[1]) ?? [];
      list.push(rel);
      usedKeys.set(m[1], list);
    }
  }

  it("finds translation calls in every file listed as translated", () => {
    for (const rel of TRANSLATED_CALL_SITES) {
      const found = [...usedKeys.values()].some((files) => files.includes(rel));
      assert.ok(found, `${rel} is listed as translated but contains no t("…") calls`);
    }
  });

  it("resolves every used key against the English catalogue", () => {
    const unresolved = [...usedKeys.entries()]
      .filter(([key]) => !catalogHasKey(EN_FLAT, key))
      .map(([key, files]) => `${key} (${[...new Set(files)].join(", ")})`);
    assert.deepEqual(
      unresolved,
      [],
      `t() keys with no entry in en.json — these would render as raw keys: ${unresolved.join("; ")}`,
    );
  });

  it("translates a meaningful slice, not a token one", () => {
    // Guards against the catalogue being quietly gutted later. The point of the
    // feature is a real, visible slice of UI, so assert the floor.
    assert.ok(
      usedKeys.size >= 40,
      `only ${usedKeys.size} distinct keys in use — the translated slice has shrunk`,
    );
  });
});

// ---------------------------------------------------------------------------
// Real i18next behaviour, using the app's own options
// ---------------------------------------------------------------------------

describe("i18next runtime behaviour", () => {
  let i18n: I18nInstance;

  before(async () => {
    i18n = createInstance();
    await i18n.init({
      ...i18nInitOptions,
      lng: DEFAULT_LANGUAGE,
      // Deliberately NOT the real catalogues for the two fallback cases below —
      // those need a key that exists in en and not in hi, which the real
      // catalogues (correctly) never have. The real ones are added under
      // `translation`, the synthetic probes under keys no screen uses.
      resources: {
        en: { translation: { ...EN, __probe: { onlyInEnglish: "English only" } } },
        hi: { translation: { ...HI } },
      },
    });
  });

  it("renders English by default", async () => {
    await i18n.changeLanguage("en");
    assert.equal(i18n.t("nav.documents"), "Documents");
    assert.equal(i18n.t("documents.newDocument"), "New Document");
  });

  it("changes rendered text when the language is switched", async () => {
    await i18n.changeLanguage("hi");
    assert.equal(i18n.t("nav.documents"), "दस्तावेज़");
    assert.equal(i18n.t("documents.newDocument"), "नया दस्तावेज़");
    assert.equal(i18n.t("auth.signIn"), "साइन इन");

    // And back again — switching is not one-way.
    await i18n.changeLanguage("en");
    assert.equal(i18n.t("nav.documents"), "Documents");
  });

  it("switches every key in the translated slice, not just the ones spot-checked", async () => {
    await i18n.changeLanguage("hi");
    for (const [key, hiValue] of HI_FLAT) {
      // Plural variants are resolved via their base key; ask for the exact key.
      assert.equal(i18n.t(key), hiValue, `"${key}" did not render the Hindi value`);
    }
    await i18n.changeLanguage("en");
  });

  it("falls back to English for a key the Hindi catalogue is missing", async () => {
    await i18n.changeLanguage("hi");
    // __probe.onlyInEnglish exists in `en` only. This is the half-finished
    // catalogue case, and it must produce the English word.
    assert.equal(i18n.t("__probe.onlyInEnglish"), "English only");
  });

  it("does not render a raw dotted key when a key is missing from every catalogue", async () => {
    await i18n.changeLanguage("hi");
    const out = i18n.t("documents.dcoumentsTypo");
    // The failure this guards against is the user reading
    // "documents.dcoumentsTypo" in the middle of the page.
    assert.ok(!out.includes("."), `rendered a raw dotted key: ${out}`);
    assert.equal(out, "Dcouments Typo");

    await i18n.changeLanguage("en");
    assert.equal(i18n.t("nav.thisKeyDoesNotExist"), "This Key Does Not Exist");
  });

  it("does not throw on a missing key", async () => {
    await i18n.changeLanguage("hi");
    assert.doesNotThrow(() => i18n.t("totally.made.up.key"));
    assert.doesNotThrow(() => i18n.t(""));
  });

  it("treats an empty translation as untranslated and falls back", async () => {
    const probe = createInstance();
    await probe.init({
      ...i18nInitOptions,
      lng: "hi",
      resources: {
        en: { translation: { blanked: "Real English text" } },
        hi: { translation: { blanked: "" } },
      },
    });
    // returnEmptyString: false — a blank Hindi entry must not render as a gap
    // in the UI with no clue why.
    assert.equal(probe.t("blanked"), "Real English text");
  });

  it("resolves a regional tag to the base catalogue", async () => {
    // Browsers and OS settings routinely report "hi-IN"; load: "languageOnly".
    await i18n.changeLanguage("hi-IN");
    assert.equal(i18n.resolvedLanguage, "hi");
    assert.equal(i18n.t("nav.documents"), "दस्तावेज़");
    await i18n.changeLanguage("en");
  });

  it("falls back to English for a language with no catalogue at all", async () => {
    await i18n.changeLanguage("fr");
    assert.equal(i18n.t("nav.documents"), "Documents");
    await i18n.changeLanguage("en");
  });

  it("interpolates into the Hindi string", async () => {
    await i18n.changeLanguage("hi");
    const out = i18n.t("auth.otpSent", { email: "reviewer@example.com" });
    assert.ok(out.includes("reviewer@example.com"));
    assert.ok(!out.includes("{{"), `placeholder left unrendered: ${out}`);
    await i18n.changeLanguage("en");
  });
});

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

describe("uiLanguage validation", () => {
  it("accepts every shipped language and nothing else", () => {
    for (const code of SUPPORTED_LANGUAGE_CODES) assert.equal(isSupportedLanguage(code), true);
    for (const bad of ["fr", "EN", "hi-IN", "", " ", "en ", null, undefined, 5, {}, ["en"]]) {
      assert.equal(isSupportedLanguage(bad), false, `accepted ${JSON.stringify(bad)}`);
    }
  });

  it("fails soft on read", () => {
    // A row holding a withdrawn or pre-constraint value must not stop that user
    // loading the application.
    assert.equal(normaliseLanguage("hi"), "hi");
    assert.equal(normaliseLanguage("fr"), "en");
    assert.equal(normaliseLanguage(null), "en");
    assert.equal(normaliseLanguage(undefined), "en");
    assert.equal(normaliseLanguage(""), "en");
  });
});

// ---------------------------------------------------------------------------
// Persistence — the preference has to survive a reload
// ---------------------------------------------------------------------------

const TENANT_A = 1;
const TENANT_B = 2;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await truncateAllTenants(pool);
      return;
    } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

describe("ui_language persistence", () => {
  let tdbA: TenantDb;
  let tdbB: TenantDb;
  let userA: number;
  let userB: number;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb();
    await db.run(
      "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero-i18n', 'active')",
      [TENANT_A],
    );
    await db.run(
      "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wock-i18n', 'active')",
      [TENANT_B],
    );
    tdbA = getTenantDb(db, TENANT_A);
    tdbB = getTenantDb(db, TENANT_B);
    const a = await tdbA.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'A One', 'active')",
      ["a1@example.com"],
    );
    userA = Number(a.lastInsertRowid);
    const b = await tdbB.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'B One', 'active')",
      ["b1@example.com"],
    );
    userB = Number(b.lastInsertRowid);
  });

  after(async () => {
    await resetDb();
    await pool.end();
  });

  it("defaults a new user to English", async () => {
    const row = await tdbA.get<{ ui_language: string }>(
      "SELECT ui_language FROM users WHERE id = ?",
      [userA],
    );
    assert.equal(row?.ui_language, "en");
  });

  it("persists a change and reads it back — the 'survives a reload' case", async () => {
    await tdbA.run("UPDATE users SET ui_language = ? WHERE id = ?", ["hi", userA]);
    // A fresh read through a fresh TenantDb is what the next page load does.
    const reread = await getTenantDb(db, TENANT_A).get<{ ui_language: string }>(
      "SELECT ui_language FROM users WHERE id = ?",
      [userA],
    );
    assert.equal(reread?.ui_language, "hi");
    assert.equal(normaliseLanguage(reread?.ui_language), "hi");
  });

  it("refuses an unsupported code at the database layer", async () => {
    // Defence in depth behind routes/me.ts's isSupportedLanguage check: even a
    // direct write cannot store a code with no catalogue.
    await assert.rejects(
      () => tdbA.run("UPDATE users SET ui_language = ? WHERE id = ?", ["fr", userA]),
      /users_ui_language_check|violates check constraint/i,
    );
  });

  it("keeps one tenant's preference out of another tenant's reach", async () => {
    await tdbB.run("UPDATE users SET ui_language = ? WHERE id = ?", ["en", userB]);

    // Tenant A cannot see tenant B's user at all.
    const cross = await tdbA.get<{ ui_language: string }>(
      "SELECT ui_language FROM users WHERE id = ?",
      [userB],
    );
    assert.equal(cross, undefined);

    // Nor write to them: the wrapper's tenant predicate makes this a no-op.
    await tdbA.run("UPDATE users SET ui_language = ? WHERE id = ?", ["hi", userB]);
    const after = await tdbB.get<{ ui_language: string }>(
      "SELECT ui_language FROM users WHERE id = ?",
      [userB],
    );
    assert.equal(after?.ui_language, "en");
  });
});
