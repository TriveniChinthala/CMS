// Tracker M13 — rewrite stored country codes onto the canonical code set.
//
//   pnpm exec tsx scripts/normalise-country-codes.ts              # dry run (default)
//   pnpm exec tsx scripts/normalise-country-codes.ts --tenant=3   # one tenant
//   pnpm exec tsx scripts/normalise-country-codes.ts --apply      # rewrite
//   add --json for a machine-readable report
//
// OPT-IN, and never run automatically: the application already treats "IN"
// and "IND" as one country everywhere it reads them (lib/countryCodes.ts +
// migration 124), and writes new values canonical. This script only tidies
// what is already stored, once the business has agreed to change existing
// data. It is NOT a migration.
//
// Dry run (the default) reports, per table and column, how many rows hold a
// non-canonical spelling of a known ISO country and a few examples; nothing is
// written. --apply rewrites them inside ONE transaction (all or nothing) and
// records one system_audit_log row per tenant touched
// ("master_data.country_codes_normalised") plus a log line. Running it again
// finds nothing to do (idempotent).
//
// Values that are not ISO country codes are left exactly as they are.
// A rewrite that would collide with a unique constraint (the tenant already
// holds the same country under the canonical code) is skipped and reported as
// a conflict — except in countries_in_scope, where the alias row is merged
// into the canonical one (home flag and name carried over, alias row removed),
// since that duplicate is precisely what this tracker item is about.
//
// Deliberately NOT rewritten (reported only): document_versions.data_json.
// Version data is the record an e-signature binds to (bindingHash over
// data_json), so editing it would invalidate signatures; reads of it are
// equivalence-aware and the next edit of a document stores canonical codes.
// Publication / distribution history tables are records of what was sent and
// are not touched either.

import pg from "pg";
import { pathToFileURL } from "node:url";
import {
  CANONICAL_COUNTRY_CODE_SET, canonicalCountryCode, isKnownCountryCode,
} from "../src/lib/countryCodes.js";
import { toPgPlaceholders, type Db, type RunResult } from "../src/db/pg/index.js";
import { writeAudit } from "../src/services/audit.js";

type Kind = "scalar" | "json_text_array" | "jsonb_array";

export interface CountryColumn {
  table: string;
  column: string;
  kind: Kind;
}

/** Every column that stores a country code (or an array of them) as data. */
export const COUNTRY_COLUMNS: readonly CountryColumn[] = [
  { table: "countries_in_scope", column: "country_code", kind: "scalar" },
  { table: "documents", column: "target_country", kind: "scalar" },
  { table: "documents", column: "countries_json", kind: "json_text_array" },
  { table: "country_calendars", column: "country_code", kind: "scalar" },
  { table: "regulatory_rules", column: "country_code", kind: "scalar" },
  { table: "terminology_rules", column: "scope_country_code", kind: "scalar" },
  { table: "regulatory_authorities", column: "country_code", kind: "scalar" },
  { table: "product_registrations", column: "country_code", kind: "scalar" },
  { table: "pi_documents", column: "country_code", kind: "scalar" },
  { table: "claim_localizations", column: "target_country_code", kind: "scalar" },
  { table: "document_translations", column: "target_country_code", kind: "scalar" },
  { table: "text_assets", column: "country_code", kind: "scalar" },
  { table: "text_asset_localizations", column: "target_country_code", kind: "scalar" },
  { table: "document_binders", column: "target_country", kind: "scalar" },
  { table: "binder_templates", column: "target_country", kind: "scalar" },
  { table: "briefs", column: "country_code", kind: "scalar" },
  { table: "compliance_packages", column: "country_code", kind: "scalar" },
  { table: "pack_shots", column: "country_code", kind: "scalar" },
  { table: "languages", column: "countries_json", kind: "json_text_array" },
  { table: "assets", column: "approved_countries", kind: "jsonb_array" },
];

export interface ChangeExample { id: number; tenant_id: number; from: string; to: string }

export interface ColumnReport {
  table: string;
  column: string;
  /** Rows holding at least one non-canonical spelling of a known country. */
  rows_to_change: number;
  examples: ChangeExample[];
  /** --apply only: rows rewritten. */
  changed: number;
  /** --apply only (countries_in_scope): alias rows folded into the canonical row. */
  merged: number;
  /** Rows not rewritten because the canonical value already exists there. */
  conflicts: ChangeExample[];
}

export interface NormaliseReport {
  canonical_code_set: string;
  applied: boolean;
  tenant_id: number | null;
  columns: ColumnReport[];
  /** Report-only: documents whose CURRENT version data_json holds non-canonical country picker values. */
  version_data_not_rewritten: number;
}

export interface NormaliseOptions {
  apply?: boolean;
  tenantId?: number | null;
  log?: (line: string) => void;
  /** Examples kept per column in the report. */
  exampleLimit?: number;
}

/** Canonical form of one stored value: an ISO code is folded, anything else kept. */
function fold(code: string): string {
  return isKnownCountryCode(code) ? canonicalCountryCode(code)! : code;
}

/** The array rewritten (codes folded, duplicates dropped), or null when unchanged / not an array of strings. */
function foldArray(raw: unknown): string[] | null {
  let arr: unknown = raw;
  if (typeof raw === "string") {
    try { arr = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string")) return null;
  const out: string[] = [];
  for (const x of arr as string[]) {
    const f = fold(x);
    if (!out.includes(f)) out.push(f);
  }
  return JSON.stringify(out) === JSON.stringify(arr) ? null : out;
}

function clientDb(c: pg.PoolClient): Db {
  return {
    all: async <T>(sql: string, params: unknown[] = []) => (await c.query(toPgPlaceholders(sql), params)).rows as T[],
    get: async <T>(sql: string, params: unknown[] = []) => (await c.query(toPgPlaceholders(sql), params)).rows[0] as T | undefined,
    run: async (sql: string, params: unknown[] = []): Promise<RunResult> => {
      const res = await c.query(toPgPlaceholders(sql), params);
      return { changes: res.rowCount ?? 0, lastInsertRowid: Number(res.rows[0]?.id ?? 0) || 0 };
    },
    exec: async (sql: string) => { await c.query(sql); },
  };
}

async function columnExists(c: pg.PoolClient, table: string, column: string): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return (r.rowCount ?? 0) > 0;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}

/**
 * Report (and with `apply`, rewrite) non-canonical country codes. The caller
 * owns the client; with `apply` this runs BEGIN … COMMIT on it (ROLLBACK on
 * any error), so a failed run changes nothing.
 */
export async function normaliseCountryCodes(c: pg.PoolClient, opts: NormaliseOptions = {}): Promise<NormaliseReport> {
  const apply = opts.apply === true;
  const tenantId = opts.tenantId ?? null;
  const log = opts.log ?? (() => undefined);
  const exampleLimit = opts.exampleLimit ?? 5;
  const report: NormaliseReport = {
    canonical_code_set: CANONICAL_COUNTRY_CODE_SET, applied: apply, tenant_id: tenantId,
    columns: [], version_data_not_rewritten: 0,
  };
  const touchedTenants = new Map<number, Record<string, number>>();
  const touch = (tid: number, key: string) => {
    const t = touchedTenants.get(tid) ?? {};
    t[key] = (t[key] ?? 0) + 1;
    touchedTenants.set(tid, t);
  };

  if (apply) await c.query("BEGIN");
  try {
    for (const col of COUNTRY_COLUMNS) {
      if (!(await columnExists(c, col.table, col.column))) continue;
      const rep: ColumnReport = {
        table: col.table, column: col.column, rows_to_change: 0, examples: [], changed: 0, merged: 0, conflicts: [],
      };
      const where = [`${col.column} IS NOT NULL`];
      const params: unknown[] = [];
      if (tenantId !== null) { params.push(tenantId); where.push(`tenant_id = $${params.length}`); }
      const { rows } = await c.query<{ id: number; tenant_id: number; value: string }>(
        `SELECT id, tenant_id, ${col.column}::text AS value FROM ${col.table}
          WHERE ${where.join(" AND ")} ORDER BY id`,
        params,
      );
      for (const r of rows) {
        let to: string | null;
        if (col.kind === "scalar") {
          const f = fold(r.value);
          to = f !== r.value ? f : null;
        } else {
          const arr = foldArray(r.value);
          to = arr === null ? null : JSON.stringify(arr);
        }
        if (to === null) continue;
        rep.rows_to_change++;
        const ex = { id: Number(r.id), tenant_id: Number(r.tenant_id), from: r.value, to };
        if (rep.examples.length < exampleLimit) rep.examples.push(ex);
        if (!apply) continue;

        await c.query("SAVEPOINT country_row");
        try {
          const value = col.kind === "jsonb_array" ? `$1::jsonb` : "$1";
          await c.query(`UPDATE ${col.table} SET ${col.column} = ${value} WHERE id = $2`, [to, r.id]);
          await c.query("RELEASE SAVEPOINT country_row");
          rep.changed++;
          touch(ex.tenant_id, `${col.table}.${col.column}`);
        } catch (err) {
          await c.query("ROLLBACK TO SAVEPOINT country_row");
          if (!isUniqueViolation(err)) throw err;
          if (col.table === "countries_in_scope") {
            // The tenant holds this country under both spellings: fold the
            // alias row into the canonical one.
            const alias = await c.query<{ country_name: string | null; is_home: number }>(
              "SELECT country_name, is_home FROM countries_in_scope WHERE id = $1", [r.id],
            );
            const a = alias.rows[0]!;
            await c.query(
              `UPDATE countries_in_scope
                  SET is_home = GREATEST(is_home, $1), country_name = COALESCE(country_name, $2)
                WHERE tenant_id = $3 AND country_code = $4`,
              [a.is_home, a.country_name, r.tenant_id, to],
            );
            await c.query("DELETE FROM countries_in_scope WHERE id = $1", [r.id]);
            rep.merged++;
            touch(ex.tenant_id, "countries_in_scope.merged");
          } else {
            rep.conflicts.push(ex);
          }
        }
      }
      report.columns.push(rep);
      log(`${apply ? "apply" : "dry-run"} ${col.table}.${col.column}: ${rep.rows_to_change} row(s) non-canonical`
        + (apply ? `, ${rep.changed} rewritten, ${rep.merged} merged, ${rep.conflicts.length} conflict(s) skipped` : "")
        + (rep.examples.length ? ` — e.g. ${rep.examples.map((e) => `#${e.id} ${e.from} -> ${e.to}`).join("; ")}` : ""));
    }

    // Report-only: current version data (see the header for why it is not rewritten).
    const fds = await c.query<{ object_type_id: number; slug: string }>(
      "SELECT object_type_id, slug FROM field_definitions WHERE field_type IN ('country_picker', 'country_multi_picker')",
    );
    const slugsByType = new Map<number, string[]>();
    for (const f of fds.rows) slugsByType.set(f.object_type_id, [...(slugsByType.get(f.object_type_id) ?? []), f.slug]);
    if (slugsByType.size > 0) {
      const dParams: unknown[] = [Array.from(slugsByType.keys())];
      const tenantClause = tenantId !== null ? (dParams.push(tenantId), ` AND d.tenant_id = $${dParams.length}`) : "";
      const docs = await c.query<{ object_type_id: number; data_json: string | null }>(
        `SELECT d.object_type_id, v.data_json FROM documents d
           JOIN document_versions v ON v.id = d.current_version_id
          WHERE d.object_type_id = ANY($1::int[])${tenantClause}`,
        dParams,
      );
      for (const d of docs.rows) {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(d.data_json ?? "{}") ?? {}; } catch { continue; }
        const stale = (slugsByType.get(d.object_type_id) ?? []).some((slug) => {
          const v = data[slug];
          if (typeof v === "string") return isKnownCountryCode(v) && fold(v) !== v;
          return Array.isArray(v) && foldArray(v) !== null;
        });
        if (stale) report.version_data_not_rewritten++;
      }
    }
    log(`report-only document_versions.data_json: ${report.version_data_not_rewritten} document(s) whose current version holds `
      + "non-canonical country values (not rewritten: e-signature bound; reads are equivalence-aware)");

    if (apply) {
      const db = clientDb(c);
      for (const [tid, counts] of touchedTenants) {
        await writeAudit(db, {
          actorType: "system",
          action: "master_data.country_codes_normalised",
          tenantId: tid,
          module: "master_data",
          entityType: "country_codes",
          source: "system",
          reason: "Tracker M13: stored country codes rewritten to the canonical code set (scripts/normalise-country-codes.ts --apply)",
          after: { canonical_code_set: CANONICAL_COUNTRY_CODE_SET, rows_changed: counts },
        });
      }
      await c.query("COMMIT");
      log(`committed: ${touchedTenants.size} tenant(s) changed; audit action master_data.country_codes_normalised`);
    }
  } catch (err) {
    if (apply) await c.query("ROLLBACK");
    throw err;
  }
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const json = args.includes("--json");
  const tenantArg = args.find((a) => a.startsWith("--tenant="));
  const tenantId = tenantArg ? Number(tenantArg.slice("--tenant=".length)) : null;
  if (tenantId !== null && !Number.isInteger(tenantId)) throw new Error("--tenant must be an integer tenant id");
  const unknown = args.filter((a) => a !== "--apply" && a !== "--json" && !a.startsWith("--tenant="));
  if (unknown.length > 0) throw new Error(`unknown argument(s): ${unknown.join(" ")}`);

  const { pool } = await import("../src/db/pg/index.js");
  const client = await pool.connect();
  try {
    const log = json ? () => undefined : (l: string) => console.log(l);
    log(apply
      ? "APPLY: rewriting stored country codes in one transaction."
      : "DRY RUN (nothing is written). Re-run with --apply to rewrite.");
    const report = await normaliseCountryCodes(client, { apply, tenantId, log });
    if (json) console.log(JSON.stringify(report, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
