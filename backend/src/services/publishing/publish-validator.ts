/**
 * The pre-publish compliance gate — ten checks, run before anything leaves the
 * building on any channel.
 *
 * ---------------------------------------------------------------------------
 * WHY A GATE AT PUBLISH RATHER THAN AT A TRANSITION
 * ---------------------------------------------------------------------------
 * services/compliance/productRegistration.ts argues at length for putting ITS
 * check on a stage transition rather than on distribution, and that argument
 * holds for the thing it gates: a registration problem is fixable while the
 * document is still being worked on. This gate is a different animal, and the
 * difference is that seven of its ten checks are about facts that CHANGE AFTER
 * APPROVAL and are outside the document's control:
 *
 *   an approval code gets revoked;      an asset licence lapses;
 *   an expiry date arrives;             a legal hold lands;
 *   a PI is superseded;                 a pack shot is replaced;
 *   a channel is reconfigured.
 *
 * None of those can be caught by a check that ran at approval time, because
 * none of them had happened yet. A document approved in March and published in
 * September has to be re-asked. That is what this is.
 *
 * It does NOT replace the transition gates and does not duplicate their
 * reasoning: check #4 CALLS isBrandRegisteredIn — the same function the
 * transition gate uses — rather than reimplementing registration semantics.
 *
 * ---------------------------------------------------------------------------
 * BLOCKER vs WARNING
 * ---------------------------------------------------------------------------
 * A BLOCKER is a fact that makes publishing a compliance violation: no valid
 * approval, an expired or revoked code, an unregistered market, a legal hold,
 * an unlicensed asset, an incompatible channel. Publication is refused; there
 * is no override in this module, deliberately — a "publish anyway" button is
 * the single feature most likely to turn this gate into theatre. A tenant that
 * genuinely must ship blocked material has an existing, audited route for it
 * (services/emergencyBypass.ts) that records who decided and why.
 *
 * A WARNING is a fact a competent person should look at and may reasonably
 * decide to proceed past: a translation that does not exist, a superseded pack
 * shot, a PI that moved, an expiry a month out. The publish path requires them
 * to be ACKNOWLEDGED (see publish-engine.ts) so "I didn't see it" is not
 * available afterwards, and the acknowledgement is recorded on the publication.
 *
 * ---------------------------------------------------------------------------
 * A FAILING CHECK IS NOT A PASSING CHECK
 * ---------------------------------------------------------------------------
 * Every check runs inside its own try/catch, and a check that THROWS produces a
 * blocker, not a silent pass. This is the single most important property in
 * this file. A gate that fails open when a query errors is worse than no gate,
 * because it reports "all clear" for a reason nobody will ever look at. The
 * one exception is check #10 (pack shots), which is advisory by construction
 * and degrades to no finding — stated explicitly at the call site.
 *
 * ---------------------------------------------------------------------------
 * COUNTRY CODES
 * ---------------------------------------------------------------------------
 * This schema genuinely stores both alpha-2 ('IN') and alpha-3 ('IND') — see
 * productRegistration.ts's header. Every country comparison here goes through
 * normalizeCountry() on BOTH sides for that reason. Raw string comparison would
 * silently pass an unregistered market, which is the exact failure the gate
 * exists to prevent.
 */

import { isCrmEmailFeatureEnabled } from "../crmOAuth.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { normalizeCountry, documentCountries } from "../analytics/risk-scorer.js";
import { isBrandRegisteredIn } from "../compliance/productRegistration.js";
import { channelSupportsContentType, getChannel, type PublishingChannelRow } from "./channels.js";
import { isPromotional } from "../emailDistribution.js";

export type CheckStatus = "pass" | "fail" | "warning";

export interface ValidationResult {
  /** Stable machine key — the UI groups and the audit trail records this. */
  check: string;
  status: CheckStatus;
  message: string;
  detail?: string;
}

export interface ValidationReport {
  canPublish: boolean;
  blockers: ValidationResult[];
  warnings: ValidationResult[];
  /** Every check that ran, including the passes — the UI shows the full list. */
  checks: ValidationResult[];
}

/** Stable keys, in the order the UI renders them. */
export const CHECK_KEYS = [
  "document_status",
  "approval_code",
  "document_expiry",
  "country_registration",
  "legal_hold",
  "asset_rights",
  "pi_currency",
  "channel_compatibility",
  "translation",
  "pack_shot",
] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export const CHECK_LABELS: Record<CheckKey, string> = {
  document_status: "Document status",
  approval_code: "Approval code",
  document_expiry: "Expiry",
  country_registration: "Country registration",
  legal_hold: "Legal hold",
  asset_rights: "Asset rights",
  pi_currency: "Prescribing Information currency",
  channel_compatibility: "Channel compatibility",
  translation: "Translations",
  pack_shot: "Pack shots",
};

/** Warn when the approval expires within this many days. */
export const EXPIRY_WARNING_DAYS = 30;

interface DocRow {
  id: number;
  document_number: string;
  title: string;
  brand_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  languages_json: string | null;
  document_type_id: number | null;
  current_stage_id: number;
  current_version_id: number | null;
  version_number: number;
  pi_document_id: number | null;
  needs_pi_rereview_since: string | null;
  content_type: string | null;
}

// needs_pi_rereview_since is a timestamptz and `pg` decodes one into a JS Date.
// It is cast to text here so the warning message renders a stable string rather
// than a Date's locale-dependent toString().
//
// NOTE: no `--` comments inside any SQL string in this file. tenantDb's
// prepareSql converts `?` to `$n` BEFORE parsing and its comment handling
// swallows the rest of the statement, so a placeholder after a `--` line never
// gets converted and the whole query is refused as unparseable.
const DOC_COLS = `
  id, document_number, title, brand_id, target_country, countries_json,
  languages_json, document_type_id, current_stage_id, current_version_id,
  version_number, pi_document_id, content_type,
  CAST(needs_pi_rereview_since AS text) AS needs_pi_rereview_since`;

export class DocumentNotFoundError extends Error {
  constructor(public readonly documentId: number) {
    super(`Document ${documentId} was not found.`);
    this.name = "DocumentNotFoundError";
  }
}

export class ChannelNotFoundError extends Error {
  constructor(public readonly channelId: number) {
    super(`Publishing channel ${channelId} was not found.`);
    this.name = "ChannelNotFoundError";
  }
}

/**
 * Parse one of this schema's two stored timestamp spellings.
 *
 * approval_codes.expiry_date is TEXT and genuinely holds both: 001_baseline's
 * default writes 'YYYY-MM-DD HH24:MI:SS' (UTC, no zone marker) while
 * services/expiry.ts's backfill copies documents.expires_at, which is an ISO-8601
 * string with a 'T' and a 'Z'. `new Date()` reads the first as LOCAL time and
 * the second as UTC, so a naive parse shifts the bare form by the server's
 * offset — which in a +05:30 deployment is enough to call a document expired
 * five and a half hours early, or late.
 *
 * Both are UTC in fact, so the bare form is normalised to ISO before parsing.
 * This mirrors what `CAST(expiry_date AS timestamptz)` does in
 * services/approvalCodeRegistry.ts's sweep when the session TZ is UTC, which is
 * how that sweep is deployed.
 */
export function parseStoredTimestamp(raw: string | Date | null | undefined): Date | null {
  if (!raw) return null;
  // `pg` hands back a real Date for genuine timestamptz/date columns and a
  // string only for the TEXT ones this schema still carries. Both reach here.
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const s = raw.trim();
  if (s.length === 0) return null;
  // Postgres renders a whole-hour timestamptz offset as 2 digits ("+00"), not
  // 4 ("+0000") — `CAST(... AS text)` on a UTC column hits this every time.
  // Require the offset to follow an actual HH:MM:SS so a bare "YYYY-MM-DD"
  // (whose own hyphens can look like a 2-digit offset) never false-matches.
  const iso = /[TZ]/.test(s) || /\d{2}:\d{2}:\d{2}[+-]\d{2}(:?\d{2})?$/.test(s)
    ? s
    : `${s.replace(" ", "T")}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Read a jsonb/text column that should hold an array of strings. */
function stringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch { return []; }
  }
  return [];
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export async function validateForPublishing(
  tdb: TenantDb,
  documentId: number,
  channelId: number,
  targetCountries: string[],
  now: Date = new Date(),
): Promise<ValidationReport> {
  const doc = await tdb.get<DocRow>(
    `SELECT ${DOC_COLS} FROM documents WHERE id = ?`, [documentId],
  );
  if (!doc) throw new DocumentNotFoundError(documentId);

  const channel = await getChannel(tdb, channelId);
  if (!channel) throw new ChannelNotFoundError(channelId);

  // Countries to check. An explicit target list wins; otherwise fall back to
  // the countries the DOCUMENT itself names, which is what the transition gate
  // uses. Publishing with neither is legitimate (an internal portal upload) and
  // simply means the country-dependent checks have nothing to look at.
  const countries = (targetCountries.length > 0
    ? targetCountries
    : documentCountries(doc))
    .map((c) => normalizeCountry(c))
    .filter((c): c is string => c !== null);

  const checks: ValidationResult[] = [];

  /**
   * Run one check. A check that THROWS becomes a BLOCKER — see the module
   * header. `advisory` flips that to "no finding at all" and is used for
   * exactly one check.
   */
  async function run(
    key: CheckKey,
    fn: () => Promise<ValidationResult[]>,
    opts: { advisory?: boolean } = {},
  ): Promise<void> {
    try {
      const results = await fn();
      if (results.length === 0) {
        checks.push({ check: key, status: "pass", message: `${CHECK_LABELS[key]}: OK` });
      } else {
        checks.push(...results);
      }
    } catch (e) {
      const err = (e as Error).message;
      logger.error({ err, documentId, channelId, check: key }, "publish-validator: check threw");
      if (opts.advisory) {
        checks.push({
          check: key, status: "pass",
          message: `${CHECK_LABELS[key]}: not evaluated`,
          detail: "This advisory check could not run and has been skipped.",
        });
        return;
      }
      checks.push({
        check: key, status: "fail",
        message: `${CHECK_LABELS[key]} could not be verified`,
        detail:
          "This check failed to run, so it cannot be treated as passed. "
          + `Publishing is blocked until it can be evaluated. (${err})`,
      });
    }
  }

  // --- 1. Document status ---------------------------------------------------
  // The REAL approved-stage indicator is stages.issues_approval_code, reached
  // through documents.current_stage_id. There is no `documents.status` column
  // in this schema and no boolean "approved" flag; a stage that issues an
  // approval code IS what approved means here, and it is what
  // services/expiry.ts and services/crmDistribution.ts both read.
  await run("document_status", async () => {
    const stage = await tdb.get<{ name: string; issues_approval_code: number }>(
      `SELECT s.name, s.issues_approval_code
         FROM stages s WHERE s.id = ?`,
      [doc.current_stage_id],
    );
    if (!stage) {
      return [{
        check: "document_status", status: "fail",
        message: "Document is not in an approved stage",
        detail: "Its current stage could not be resolved.",
      }];
    }
    if (stage.issues_approval_code !== 1) {
      return [{
        check: "document_status", status: "fail",
        message: "Document is not in an approved stage",
        detail: `It is currently in '${stage.name}', which does not issue an approval code.`,
      }];
    }
    return [];
  });

  // --- 2. Approval code -----------------------------------------------------
  // The MOST RECENT code for the document decides, not "any active code".
  // A document can legitimately carry several rows — a superseded one from an
  // earlier version plus the current one — and asking "does an active code
  // exist?" would happily publish under a revoked current code because an old
  // active row was still lying around.
  const codeRow = await tdb.get<{
    code: string; status: string; expiry_date: string | null;
    revocation_reason: string | null;
  }>(
    `SELECT code, status, expiry_date, revocation_reason
       FROM approval_codes
      WHERE document_id = ?
      ORDER BY issued_at DESC, id DESC
      LIMIT 1`,
    [documentId],
  );

  await run("approval_code", async () => {
    if (!codeRow) {
      return [{
        check: "approval_code", status: "fail",
        message: "No approval code — document has not been formally approved",
      }];
    }
    switch (codeRow.status) {
      case "revoked":
        return [{
          check: "approval_code", status: "fail",
          message: `Approval code has been revoked: ${codeRow.revocation_reason ?? "no reason recorded"}`,
          detail: `Code ${codeRow.code}.`,
        }];
      case "expired":
        return [{
          check: "approval_code", status: "fail",
          message: "Approval code has expired",
          detail: `Code ${codeRow.code}.`,
        }];
      case "superseded":
        return [{
          check: "approval_code", status: "fail",
          message: "Approval code has been superseded by a newer version",
          detail: `Code ${codeRow.code}. Publish the current version instead.`,
        }];
      case "active":
        return [];
      default:
        // An unrecognised status is NOT a pass. approval_codes.status is a plain
        // TEXT column with no CHECK constraint (migration 050 says so), so an
        // unexpected value is genuinely possible and must fail closed.
        return [{
          check: "approval_code", status: "fail",
          message: `Approval code is in an unrecognised state ('${codeRow.status}')`,
          detail: `Code ${codeRow.code}.`,
        }];
    }
  });

  // --- 3. Expiry ------------------------------------------------------------
  // The REAL expiry for publishing purposes is approval_codes.expiry_date.
  // documents.expires_at also exists and services/expiry.ts BACKFILLS the code's
  // column from it, so the code row is the authoritative and more specific of
  // the two — a superseding version issues a new code with its own date.
  await run("document_expiry", async () => {
    if (!codeRow) return []; // already blocked by check #2; do not double-report
    const expiry = parseStoredTimestamp(codeRow.expiry_date);
    if (!expiry) {
      return [{
        check: "document_expiry", status: "warning",
        message: "No expiry date is recorded on this approval",
        detail:
          "Approved material normally carries an expiry. Publishing is allowed, "
          + "but nothing will auto-unpublish this.",
      }];
    }
    const msPerDay = 24 * 60 * 60 * 1000;
    const daysRemaining = Math.floor((expiry.getTime() - now.getTime()) / msPerDay);
    if (expiry.getTime() <= now.getTime()) {
      return [{
        check: "document_expiry", status: "fail",
        message: `Document has expired on ${fmtDate(expiry)}`,
        detail: "Expired material must not be distributed until it is re-approved.",
      }];
    }
    if (daysRemaining <= EXPIRY_WARNING_DAYS) {
      return [{
        check: "document_expiry", status: "warning",
        message: `Document expires on ${fmtDate(expiry)} — ${daysRemaining} day${daysRemaining === 1 ? "" : "s"} remaining`,
        detail: "The publication will be automatically unpublished on that date.",
      }];
    }
    return [];
  });

  // --- 4. Country registration ---------------------------------------------
  // Delegates to isBrandRegisteredIn, the SAME function the stage gate uses.
  // Reimplementing registration semantics here would give this codebase two
  // definitions of "registered", and they would eventually disagree about a
  // future-dated effective_date — which is precisely the case that function
  // documents itself as failing closed on.
  await run("country_registration", async () => {
    if (countries.length === 0) return [];
    if (doc.brand_id === null) {
      // The transition gate treats a missing brand as a failure of a stage the
      // tenant opted in to. Here it is a WARNING, not a blocker: unbranded
      // corporate and disease-awareness material is real, publishes to real
      // channels, and has no product to register.
      return [{
        check: "country_registration", status: "warning",
        message: "Document names no brand, so product registration cannot be checked",
        detail: "Unbranded material has no product registration. Confirm this is intended.",
      }];
    }
    const brand = await tdb.get<{ name: string }>(
      "SELECT name FROM brands WHERE id = ?", [doc.brand_id],
    );
    const brandName = brand?.name ?? "This product";
    const out: ValidationResult[] = [];
    for (const country of countries) {
      const { registered } = await isBrandRegisteredIn(tdb, doc.brand_id, country, now);
      if (!registered) {
        out.push({
          check: "country_registration", status: "fail",
          message: `Product ${brandName} is not registered in ${country}`,
          detail: "Material cannot be distributed to a market where the product is not registered.",
        });
      }
    }
    return out;
  });

  // --- 5. Legal hold --------------------------------------------------------
  await run("legal_hold", async () => {
    const holds = await tdb.all<{ name: string; reason: string }>(
      `SELECT h.name, h.reason
         FROM legal_hold_items i
         JOIN legal_holds h ON h.id = i.legal_hold_id
        WHERE i.item_type = 'document' AND i.item_id = ? AND h.status = 'active'`,
      [documentId],
    );
    return holds.map((h) => ({
      check: "legal_hold" as const, status: "fail" as const,
      message: `Document is under legal hold: ${h.name}`,
      detail: h.reason,
    }));
  });

  // --- 6. Asset rights ------------------------------------------------------
  // The join path is asset_rights.asset_id -> assets.id, and assets carries
  // document_id directly. asset_usage is NOT involved: that table records where
  // an asset has been USED, which is a different question from which assets
  // this document is made of.
  await run("asset_rights", async () => {
    // license_expiry_date is a real `date` column, and `pg` decodes one into a
    // Date at LOCAL midnight — which then formats back through toISOString() as
    // the PREVIOUS day on any positive-offset server. It is cast to text in SQL
    // so there is exactly ONE parsing path (the 'YYYY-MM-DD' -> UTC route
    // parseStoredTimestamp takes for the TEXT columns) rather than two that
    // disagree by a day.
    const rights = await tdb.all<{
      file_name: string;
      license_expiry_date: string | null;
      geographic_restrictions: unknown;
      channel_restrictions: unknown;
      is_active: boolean | number | null;
    }>(
      `SELECT a.file_name, CAST(r.license_expiry_date AS text) AS license_expiry_date,
              r.geographic_restrictions,
              r.channel_restrictions, r.is_active
         FROM asset_rights r
         JOIN assets a ON a.id = r.asset_id
        WHERE a.document_id = ?`,
      [documentId],
    );

    const out: ValidationResult[] = [];
    for (const r of rights) {
      // An inactive rights record is a superseded one, not a licence.
      if (r.is_active === false || r.is_active === 0) continue;

      const expiry = parseStoredTimestamp(r.license_expiry_date);
      if (expiry && expiry.getTime() <= now.getTime()) {
        out.push({
          check: "asset_rights", status: "fail",
          message: `Asset ${r.file_name} license has expired`,
          detail: `Licence ended ${fmtDate(expiry)}.`,
        });
      }

      // An EMPTY restriction list means "unrestricted", not "restricted to
      // nothing" — the same reading channelSupportsContentType applies to an
      // empty supported_content_types, and the only one under which an asset
      // with no recorded restrictions is usable at all.
      const geo = stringArray(r.geographic_restrictions).map(normalizeCountry);
      if (geo.length > 0) {
        for (const country of countries) {
          if (!geo.includes(country)) {
            out.push({
              check: "asset_rights", status: "fail",
              message: `Asset ${r.file_name} is not licensed for ${country}`,
            });
          }
        }
      }

      const chans = stringArray(r.channel_restrictions).map((c) => c.toLowerCase());
      if (chans.length > 0) {
        // Matched against BOTH the channel code and its type: a rights record
        // written as "social" has to cover social_instagram, and one written as
        // "social_instagram" has to be honoured as written.
        const code = channel.channel_code.toLowerCase();
        const type = channel.channel_type.toLowerCase();
        if (!chans.includes(code) && !chans.includes(type)) {
          out.push({
            check: "asset_rights", status: "fail",
            message: `Asset ${r.file_name} is not licensed for ${channel.channel_name} distribution`,
            detail: `Licensed channels: ${chans.join(", ")}.`,
          });
        }
      }
    }
    return out;
  });

  // --- 7. PI currency -------------------------------------------------------
  // Linkage is documents.pi_document_id (migration 068) — a document's own
  // DECLARED dependency, distinct from the claim->pi_sections provenance chain.
  // A newer PI is one that names this row in supersedes_pi_id, which is exactly
  // what services/piPropagation.ts walks.
  await run("pi_currency", async () => {
    if (doc.pi_document_id === null) return [];
    const linked = await tdb.get<{ version: string; status: string }>(
      "SELECT version, status FROM pi_documents WHERE id = ?", [doc.pi_document_id],
    );
    if (!linked) return [];

    const newer = await tdb.get<{ version: string }>(
      `SELECT version FROM pi_documents
        WHERE supersedes_pi_id = ?
        ORDER BY id DESC LIMIT 1`,
      [doc.pi_document_id],
    );
    if (newer) {
      return [{
        check: "pi_currency", status: "warning",
        message:
          "Linked PI has been updated since this document was approved. "
          + `Current PI: v${newer.version}, document references: v${linked.version}`,
        detail: "Confirm the material still reads correctly against the label in force.",
      }];
    }
    // The in-place-edit case. piPropagation.ts stamps this column rather than
    // creating a superseding row, so without it that whole trigger would be
    // invisible here.
    if (doc.needs_pi_rereview_since) {
      return [{
        check: "pi_currency", status: "warning",
        message: `Linked PI (v${linked.version}) was edited after this document was approved`,
        detail: `Flagged for re-review since ${doc.needs_pi_rereview_since}.`,
      }];
    }
    return [];
  });

  // --- 8. Channel compatibility --------------------------------------------
  await run("channel_compatibility", async () => {
    const results: ValidationResult[] = [];
    if (!channel.is_active) {
      results.push({
        check: "channel_compatibility", status: "fail",
        message: `${channel.channel_name} is disabled for this tenant`,
      });
    }
    const subtype = doc.document_type_id === null ? null : await tdb.get<{
      type_code: string; type_label: string;
    }>(
      "SELECT type_code, type_label FROM content_taxonomy WHERE id = ?",
      [doc.document_type_id],
    );
    if (!channelSupportsContentType(channel, subtype?.type_code ?? null)) {
      results.push({
        check: "channel_compatibility", status: "fail",
        message:
          `Content type ${subtype?.type_label ?? subtype?.type_code ?? "(none set)"}`
          + ` is not supported on ${channel.channel_name}`,
        detail: `Supported: ${channel.supported_content_types.join(", ")}.`,
      });
    }
    // P0-9: the email channel mails a distribution list straight from the CMS, with no consent check and no
    // unsubscribe. Promotional material goes to doctors through the CRM as Approved Email instead.
    if (channel.channel_type.toLowerCase() === "email" && isPromotional(doc.content_type)) {
      results.push({
        check: "channel_compatibility", status: "fail",
        message: `Promotional material can't be published to ${channel.channel_name}`,
        detail:
          "Emailing doctors from the CMS has no consent check and no unsubscribe link."
          + ((await isCrmEmailFeatureEnabled(tdb)) ? " Send promotional email through the CRM as an Approved Email." : ""),
      });
    }
    // Migration 199: two kinds of email. Rep-sent Approved Email reaches Salesforce only through the CRM push
    // (Publish Content → CRM · Approved Email), never through this publisher; and an Approved Email's review document
    // is that email, not material for Head Office mass email or any other channel.
    if (channel.channel_code === "approved_email") {
      results.push({
        check: "channel_compatibility", status: "fail",
        message: `${channel.channel_name} is published to the CRM, not from here`,
        detail: "Use Publish Content → CRM · Approved Email. Head Office mass email is the Mass Email channel.",
      });
    } else if (await tdb.get("SELECT 1 AS x FROM crm_email_template_lifecycle WHERE document_id = ? LIMIT 1", [documentId])) {
      results.push({
        check: "channel_compatibility", status: "fail",
        message: `An Approved Email can't be published to ${channel.channel_name}`,
        detail: "Sales reps send it from Salesforce: publish it to the CRM from Publish Content → CRM · Approved Email.",
      });
    }
    return results;
  });

  // --- 9. Translations ------------------------------------------------------
  // Keyed on target_country_code, which is what document_translations actually
  // stores per row alongside the language.
  await run("translation", async () => {
    if (countries.length === 0) return [];
    const docLanguages = stringArray(doc.languages_json).map((l) => l.toUpperCase());

    const translations = await tdb.all<{
      target_country_code: string; target_language_code: string;
      target_language_label: string; translation_status: string;
    }>(
      `SELECT target_country_code, target_language_code, target_language_label,
              translation_status
         FROM document_translations
        WHERE source_document_id = ?`,
      [documentId],
    );

    const out: ValidationResult[] = [];
    for (const country of countries) {
      const forCountry = translations.filter(
        (t) => normalizeCountry(t.target_country_code) === country,
      );
      if (forCountry.length === 0) {
        // Only interesting when the country's own market language differs from
        // what the document is written in. Without a per-country language map
        // in this schema, the honest test is "the document declares languages
        // and there is no translation row for this market at all".
        if (docLanguages.length > 0) {
          out.push({
            check: "translation", status: "warning",
            message: `No translation exists for ${country}`,
            detail:
              `The document is authored in ${docLanguages.join(", ")}. `
              + "Confirm that is the right language for this market.",
          });
        }
        continue;
      }
      const approved = forCountry.filter((t) => t.translation_status === "approved");
      if (approved.length === 0) {
        out.push({
          check: "translation", status: "warning",
          message:
            `No approved ${forCountry[0].target_language_label} translation exists for ${country}`,
          detail: `Current status: ${forCountry.map((t) => t.translation_status).join(", ")}.`,
        });
      }
    }
    return out;
  });

  // --- 10. Pack shots -------------------------------------------------------
  // ADVISORY: this is the one check allowed to degrade to no finding if it
  // throws. A pack-shot version is a presentation detail, not a compliance
  // determination, and blocking a publish because an advisory lookup failed
  // would be the wrong trade — every other check fails closed.
  await run("pack_shot", async () => {
    if (doc.brand_id === null || countries.length === 0) return [];
    const out: ValidationResult[] = [];
    for (const country of countries) {
      // pack_shots.country_code is stored as the tenant entered it, which may
      // be either convention; normalise both sides like everywhere else.
      const shots = await tdb.all<{ version: number; is_current: boolean; country_code: string }>(
        "SELECT version, is_current, country_code FROM pack_shots WHERE brand_id = ?",
        [doc.brand_id],
      );
      const forCountry = shots.filter((s) => normalizeCountry(s.country_code) === country);
      if (forCountry.length === 0) continue;
      const current = forCountry.find((s) => s.is_current === true);
      if (!current) continue;
      const highest = forCountry.reduce((a, b) => (b.version > a.version ? b : a));
      if (highest.version > current.version) {
        const brand = await tdb.get<{ name: string }>(
          "SELECT name FROM brands WHERE id = ?", [doc.brand_id],
        );
        out.push({
          check: "pack_shot", status: "warning",
          message:
            `Document uses superseded pack shot for ${brand?.name ?? "this brand"} ${country}. `
            + `Current version: v${highest.version}`,
        });
      }
    }
    return out;
  }, { advisory: true });

  const blockers = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warning");
  return { canPublish: blockers.length === 0, blockers, warnings, checks };
}

/**
 * Which of a tenant's channels this document could go to, each with its own
 * verdict. Powers the publish dialog's channel grid (feature 3).
 *
 * Runs the FULL gate per channel rather than a cheap content-type-only test.
 * That costs more queries, and it is the right trade: a grid that says "you can
 * publish here" and then refuses at the last step has taught the author nothing
 * and wasted four dialog steps.
 */
export interface ChannelAvailability {
  channel: PublishingChannelRow;
  can_publish: boolean;
  blockers: ValidationResult[];
  warnings: ValidationResult[];
}

export async function availableChannelsForDocument(
  tdb: TenantDb,
  documentId: number,
  targetCountries: string[],
  channels: PublishingChannelRow[],
  now: Date = new Date(),
): Promise<ChannelAvailability[]> {
  const out: ChannelAvailability[] = [];
  for (const channel of channels) {
    const report = await validateForPublishing(tdb, documentId, channel.id, targetCountries, now);
    out.push({
      channel,
      can_publish: report.canPublish,
      blockers: report.blockers,
      warnings: report.warnings,
    });
  }
  return out;
}
