/**
 * SCORM export for LMS training content — Roadmap #80
 *
 * "Push approved content to LMS for sales rep training. SCORM/xAPI export."
 *
 *
 * WHAT THIS IS, AND WHY IT IS AN EXPORT RATHER THAN AN INTEGRATION
 * ---------------------------------------------------------------
 * This produces a real, importable SCORM package: a ZIP an L&D team uploads to
 * whatever LMS they run — Cornerstone, Docebo, SuccessFactors, Moodle. It is
 * not a live connection to a named LMS, and that is a deliberate reading of
 * "push approved content to LMS".
 *
 * The reason is that there is no such thing as "the LMS API". Unlike the CRM
 * side of this application — where crmOAuth.ts already holds a per-tenant
 * endpoint and client credentials, so services/crmDistribution.ts can POST to
 * it — no LMS credentials exist anywhere in this system, and pharma LMS choice
 * varies by client and often by region within one client. Building against one
 * vendor's API would be building for one customer. A SCORM package, by
 * contrast, is the format every one of those systems ingests, and the file is
 * useful the moment it is produced: no per-tenant configuration, no
 * credentials, no network path from this application into a training system
 * that sits behind a different firewall.
 *
 * If a specific LMS integration is wanted later, it lands on top of this
 * cleanly: the package is already built, and the integration becomes "upload
 * this ZIP to that endpoint" — the same shape crmDistribution.ts has.
 *
 *
 * WHY SCORM 1.2 AND NOT SCORM 2004 OR xAPI
 * ----------------------------------------
 * SCORM 1.2 is the widest common denominator by a distance. Every LMS that
 * accepts SCORM 2004 also accepts 1.2; the reverse is emphatically not true,
 * and long-lived corporate LMS deployments — which is what pharma runs — are
 * exactly where 1.2-only configurations survive. 2004 buys sequencing and
 * navigation rules (imsss) that a single-item "read this approved PDF" package
 * has no use for, at the cost of a more complex manifest and a narrower set of
 * systems that will take it.
 *
 * xAPI was NOT implemented. It is not a package format at all — it is
 * statements POSTed to a Learning Record Store, which means an LRS endpoint and
 * an auth key per tenant. That is the same missing-configuration problem as a
 * direct LMS integration, and it would produce nothing a training team could
 * use today. SCORM produces a file that works now. If an LRS is configured
 * later, xAPI belongs next to the CRM publish path (a configured endpoint plus
 * a delivery log), not here.
 *
 *
 * WHAT "APPROVED" MEANS
 * ---------------------
 * Deliberately not redefined. `isDocumentEligible` / `loadDistributionDocument`
 * are imported from services/crmDistribution.ts, which is where this
 * application's definition of "approved and fit to leave the building" already
 * lives (approved_at set, not superseded, the stage issues an approval code,
 * not disabled, not withdrawn). Writing a second predicate here is how SCORM
 * export and CRM distribution would eventually come to disagree about whether a
 * given document may be released — which, in an MLR system, is a compliance
 * defect, not a tidiness one.
 *
 *
 * WHAT LEAVES THE BUILDING
 * ------------------------
 * `resolveExportFile` from services/documentExport.ts, unchanged, including its
 * fail-closed rule: a LOCKED (approved) asset ships its WATERMARKED file or
 * nothing at all — never silently downgraded to the clean original. A SCORM
 * package is handed to a training team and from there to a field force, so it
 * is precisely the sort of export that must not become a back door to
 * unwatermarked approved bytes.
 */

import { ZipArchive } from "archiver";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { getDriverForAsset } from "./storageConfig.js";
import { resolveExportFile, type AssetPick } from "./documentExport.js";
import {
  isDocumentEligible,
  loadDistributionDocument,
  type EligibleDocumentRow,
} from "./crmDistribution.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The only profile emitted. See the module header for why not 2004. */
export const SCORM_VERSION = "1.2";

export const IMSCP_NS = "http://www.imsproject.org/xsd/imscp_rootv1p1p2";
export const ADLCP_NS = "http://www.adlnet.org/xsd/adlcp_rootv1p2";
export const IMSMD_NS = "http://www.imsglobal.org/xsd/imsmd_rootv1p2p1";
export const XSI_NS = "http://www.w3.org/2001/XMLSchema-instance";

/** Fixed entry names inside the package. The manifest must agree with these. */
export const MANIFEST_ENTRY = "imsmanifest.xml";
export const LAUNCH_ENTRY = "index.html";
export const API_ENTRY = "scorm-api.js";
export const CONTENT_DIR = "content";

export type ScormExportError =
  | "not_found"
  | "DOCUMENT_NOT_APPROVED"
  | "NO_ASSET"
  | "WATERMARK_PENDING"
  | "FILE_MISSING";

export interface ScormPackageResult {
  buffer: Buffer;
  fileName: string;
  /** The entry path of the content file inside the ZIP. */
  contentEntry: string;
  manifestXml: string;
  identifier: string;
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

/**
 * Escape text for an XML text node or attribute value.
 *
 * Document titles, brand names and approval codes are all user- or
 * tenant-supplied and routinely contain `&` and quotes. An unescaped one does
 * not merely look wrong — it makes `imsmanifest.xml` non-well-formed, and an
 * LMS rejects the whole package at import with an error that gives the user no
 * clue which character did it. Same helper shape as services/sso.ts's
 * `xmlEscape`, which exists for the same reason on SAML metadata.
 */
export function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Make a string usable as an XML identifier.
 *
 * `identifier` / `identifierref` are typed as ID/IDREF in the IMS Content
 * Packaging schema, so they may not contain spaces and may not begin with a
 * digit. Document numbers in this application look like "PROMO-2026-0041",
 * which is fine, but nothing guarantees that — so every identifier is
 * constructed rather than interpolated raw.
 */
export function toXmlId(raw: string): string {
  const cleaned = String(raw).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `ID-${cleaned}`;
}

/**
 * A ZIP entry name that is safe and portable.
 *
 * Asset file names are user-supplied at upload. Beyond the obvious path
 * traversal, an LMS unpacking the archive on Windows will choke on characters
 * that are legal on Linux, and the name has to match the `<file href>` in the
 * manifest byte for byte or the package fails validation.
 */
export function safeEntryName(fileName: string): string {
  const base = String(fileName).split(/[/\\]/).pop() ?? "content";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return cleaned.length > 0 ? cleaned : "content";
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface ManifestInput {
  /** Manifest identifier — unique per package. */
  identifier: string;
  title: string;
  description?: string | null;
  /** Version string surfaced as LOM lifecycle/version. */
  version?: string | null;
  keywords?: string[];
  /** Every file in the package the SCO depends on, as ZIP-relative hrefs. */
  files: string[];
  /** The SCO's entry point; must appear in `files`. */
  launchHref: string;
}

/**
 * Build a SCORM 1.2 `imsmanifest.xml`.
 *
 * The structure below is the SCORM 1.2 Content Aggregation Model, not an
 * approximation of it. The pieces an LMS importer actually checks:
 *
 *   - `<manifest>` carries `identifier` and `version`, with the IMS CP 1.1.2
 *     namespace as the default and the ADL CP 1.2 namespace bound to `adlcp`.
 *   - `<metadata>` names the profile: `<schema>ADL SCORM</schema>` and
 *     `<schemaversion>1.2</schemaversion>`. An importer reads these to decide
 *     which runtime to hand the content to; getting them wrong is the single
 *     most common reason a package imports and then will not launch.
 *   - `<organizations default="…">` must name an `<organization>` that exists.
 *   - Every `<item identifierref="…">` must point at a `<resource identifier>`
 *     that exists. A dangling IDREF is what produces the "package imported but
 *     the course is empty" failure.
 *   - The resource is `type="webcontent"` with `adlcp:scormtype="sco"` — `sco`,
 *     not `asset`, because the launch page talks to the LMS runtime API to
 *     report completion. (SCORM 1.2 spells the attribute all-lowercase;
 *     SCORM 2004 uses `scormType`. Emitting the 2004 spelling here is a classic
 *     way to produce a package that silently never records completion.)
 *   - Every file shipped in the ZIP is listed as a `<file href>`; hrefs are
 *     ZIP-relative and forward-slashed on every platform.
 */
export function buildScormManifest(input: ManifestInput): string {
  const orgId = toXmlId(`${input.identifier}-ORG`);
  const itemId = toXmlId(`${input.identifier}-ITEM`);
  const resId = toXmlId(`${input.identifier}-RES`);
  const title = xmlEscape(input.title);
  const description = input.description?.trim();
  const version = input.version?.trim() || "1.0";

  const keywordXml = (input.keywords ?? [])
    .filter((k) => k && k.trim())
    .map(
      (k) =>
        `        <imsmd:keyword><imsmd:langstring xml:lang="en">${xmlEscape(k.trim())}</imsmd:langstring></imsmd:keyword>`,
    )
    .join("\n");

  const descriptionXml = description
    ? `        <imsmd:description><imsmd:langstring xml:lang="en">${xmlEscape(description)}</imsmd:langstring></imsmd:description>\n`
    : "";

  const fileXml = input.files
    .map((f) => `      <file href="${xmlEscape(f)}"/>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${xmlEscape(input.identifier)}" version="1.0"
          xmlns="${IMSCP_NS}"
          xmlns:adlcp="${ADLCP_NS}"
          xmlns:imsmd="${IMSMD_NS}"
          xmlns:xsi="${XSI_NS}"
          xsi:schemaLocation="${IMSCP_NS} imscp_rootv1p1p2.xsd ${IMSMD_NS} imsmd_rootv1p2p1.xsd ${ADLCP_NS} adlcp_rootv1p2.xsd">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>${SCORM_VERSION}</schemaversion>
    <imsmd:lom>
      <imsmd:general>
        <imsmd:title><imsmd:langstring xml:lang="en">${title}</imsmd:langstring></imsmd:title>
${descriptionXml}${keywordXml ? `${keywordXml}\n` : ""}      </imsmd:general>
      <imsmd:lifecycle>
        <imsmd:version><imsmd:langstring xml:lang="en">${xmlEscape(version)}</imsmd:langstring></imsmd:version>
        <imsmd:status>
          <imsmd:source><imsmd:langstring xml:lang="x-none">LOMv1.0</imsmd:langstring></imsmd:source>
          <imsmd:value><imsmd:langstring xml:lang="x-none">Final</imsmd:langstring></imsmd:value>
        </imsmd:status>
      </imsmd:lifecycle>
    </imsmd:lom>
  </metadata>
  <organizations default="${xmlEscape(orgId)}">
    <organization identifier="${xmlEscape(orgId)}">
      <title>${title}</title>
      <item identifier="${xmlEscape(itemId)}" identifierref="${xmlEscape(resId)}" isvisible="true">
        <title>${title}</title>
      </item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="${xmlEscape(resId)}" type="webcontent" adlcp:scormtype="sco" href="${xmlEscape(input.launchHref)}">
${fileXml}
    </resource>
  </resources>
</manifest>
`;
}

// ---------------------------------------------------------------------------
// The SCO runtime
// ---------------------------------------------------------------------------

/**
 * A minimal SCORM 1.2 runtime adapter.
 *
 * Written out rather than pulled from a library because the whole of what this
 * package needs is: find the LMS API object, say "I started", say "I finished",
 * and disconnect cleanly. A pipeline-authoring library would add a dependency
 * and several hundred kilobytes to express that.
 *
 * The API discovery walk is the one part that is not obvious and is specified:
 * SCORM 1.2 says the content must look for an object named `API` by walking up
 * through `window.parent` (bounded, because a malformed LMS frameset can be
 * cyclic) and then through `window.opener`. LMS vendors genuinely differ about
 * where they put it, so skipping either branch means the package works on some
 * systems and not others.
 *
 * Everything is best-effort: if no API is found — which is exactly what happens
 * when somebody opens index.html straight from the unzipped folder to check the
 * content — the page still renders the document. Content that blanks itself
 * because it cannot report a score is worse than content that cannot report a
 * score.
 */
export function buildScormApiJs(): string {
  return `/* SCORM 1.2 runtime adapter — generated by Sciagen CMS (Roadmap #80). */
(function (global) {
  "use strict";

  var api = null;
  var initialised = false;

  function scan(win) {
    var tries = 0;
    // Bounded: a malformed LMS frameset can make parent-walking cyclic.
    while (win && tries < 10) {
      if (win.API) return win.API;
      if (win.parent === win) break;
      win = win.parent;
      tries += 1;
    }
    return null;
  }

  function discover() {
    if (api) return api;
    try {
      api = scan(global);
      if (!api && global.opener) api = scan(global.opener);
    } catch (e) {
      // Cross-origin parent — nothing to be done, and not an error worth
      // showing a learner.
      api = null;
    }
    return api;
  }

  function call(name, a, b) {
    var lms = discover();
    if (!lms || typeof lms[name] !== "function") return "";
    try {
      return b === undefined ? lms[name](a === undefined ? "" : a) : lms[name](a, b);
    } catch (e) {
      return "";
    }
  }

  var SCORM = {
    available: function () { return discover() !== null; },

    initialize: function () {
      if (initialised) return true;
      if (!discover()) return false;
      call("LMSInitialize", "");
      initialised = true;
      // Only move a "not attempted" record forward. Overwriting an existing
      // "completed" with "incomplete" on a revisit would erase a learner's
      // credit for material they have already read.
      var status = call("LMSGetValue", "cmi.core.lesson_status");
      if (!status || status === "not attempted" || status === "") {
        call("LMSSetValue", "cmi.core.lesson_status", "incomplete");
        call("LMSCommit", "");
      }
      return true;
    },

    complete: function () {
      if (!initialised && !SCORM.initialize()) return false;
      call("LMSSetValue", "cmi.core.lesson_status", "completed");
      call("LMSCommit", "");
      return true;
    },

    finish: function () {
      if (!initialised) return;
      call("LMSCommit", "");
      call("LMSFinish", "");
      initialised = false;
    }
  };

  global.SciagenSCORM = SCORM;

  global.addEventListener("load", function () { SCORM.initialize(); });
  // pagehide rather than unload: unload is ignored in modern browsers' back/
  // forward cache and never fires on iOS Safari, which loses the LMSFinish and
  // leaves the attempt open.
  global.addEventListener("pagehide", function () { SCORM.finish(); });
})(window);
`;
}

// ---------------------------------------------------------------------------
// The launch page
// ---------------------------------------------------------------------------

export interface LaunchPageInput {
  title: string;
  documentNumber: string;
  approvalCode?: string | null;
  expiresAt?: string | null;
  brandName?: string | null;
  documentType?: string | null;
  contentHref: string;
  contentFileName: string;
  isPdf: boolean;
}

/**
 * The SCO itself.
 *
 * The approval code and expiry date are rendered on the page, prominently, and
 * that is a regulatory requirement rather than a nicety: approved promotional
 * material carries its approval code wherever it is shown, and a rep looking at
 * this in an LMS six months from now needs to be able to see at a glance
 * whether it is still in date. The same information is in the manifest
 * metadata, but nobody reads a manifest.
 *
 * Completion is learner-asserted through a button rather than inferred from a
 * timer or a scroll position. For regulated training material "the system
 * decided you had read it" is not a defensible record; an explicit
 * acknowledgement is.
 */
export function buildScormLaunchPage(input: LaunchPageInput): string {
  const esc = (v: unknown) => xmlEscape(v);
  const viewer = input.isPdf
    ? `<iframe class="viewer" src="${esc(input.contentHref)}" title="${esc(input.title)}"></iframe>`
    : `<div class="fallback">
        <p>This material is provided as a downloadable file.</p>
        <p><a class="download" href="${esc(input.contentHref)}" download>${esc(input.contentFileName)}</a></p>
      </div>`;

  const metaRow = (label: string, value: string | null | undefined) =>
    value && String(value).trim()
      ? `<div class="meta-item"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.title)}</title>
<script src="${API_ENTRY}"></script>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
         color: #17181c; background: #f5f6f8; display: flex; flex-direction: column; height: 100vh; }
  header { background: #fff; border-bottom: 1px solid #d9dce2; padding: 14px 20px; }
  h1 { margin: 0 0 8px; font-size: 17px; line-height: 1.3; }
  dl.meta { display: flex; flex-wrap: wrap; gap: 8px 22px; margin: 0; }
  .meta-item { display: flex; gap: 6px; align-items: baseline; }
  dt { margin: 0; font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: #6b7280; }
  dd { margin: 0; font-size: 12px; font-weight: 600; }
  main { flex: 1; min-height: 0; padding: 14px 20px; }
  .viewer { width: 100%; height: 100%; border: 1px solid #d9dce2; border-radius: 6px; background: #fff; }
  .fallback { background: #fff; border: 1px solid #d9dce2; border-radius: 6px; padding: 28px; text-align: center; }
  .download { display: inline-block; margin-top: 8px; padding: 9px 16px; border-radius: 6px;
              background: #030460; color: #fff; text-decoration: none; font-size: 14px; }
  footer { background: #fff; border-top: 1px solid #d9dce2; padding: 12px 20px;
           display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  #ack { padding: 9px 18px; border: 0; border-radius: 6px; background: #030460; color: #fff;
         font-size: 14px; cursor: pointer; }
  #ack[disabled] { background: #16a34a; cursor: default; }
  #status { font-size: 12px; color: #6b7280; }
</style>
</head>
<body>
<header>
  <h1>${esc(input.title)}</h1>
  <dl class="meta">
    ${metaRow("Document", input.documentNumber)}
    ${metaRow("Brand", input.brandName)}
    ${metaRow("Type", input.documentType)}
    ${metaRow("Approval code", input.approvalCode)}
    ${metaRow("Valid until", input.expiresAt)}
  </dl>
</header>
<main>${viewer}</main>
<footer>
  <span id="status">Mark this material as reviewed when you have finished.</span>
  <button id="ack" type="button">Mark as completed</button>
</footer>
<script>
(function () {
  var btn = document.getElementById("ack");
  var status = document.getElementById("status");
  btn.addEventListener("click", function () {
    var ok = window.SciagenSCORM && window.SciagenSCORM.complete();
    btn.disabled = true;
    btn.textContent = "Completed";
    // Say plainly when the result could not be recorded. A button that turns
    // green while the LMS heard nothing is worse than no button.
    status.textContent = ok
      ? "Completion reported to your LMS."
      : "Marked complete locally — no LMS connection was detected.";
  });
})();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Package assembly
// ---------------------------------------------------------------------------

/** Filename for the downloaded ZIP. */
export function scormPackageFileName(documentNumber: string): string {
  return `${safeEntryName(documentNumber) || "document"}-scorm12.zip`;
}

/**
 * Build the package for one approved document.
 *
 * Returns a discriminated result rather than throwing for the expected refusals
 * (not approved, no asset, watermark still pending), because each of those is a
 * distinct thing to tell the user and the route maps them to distinct status
 * codes. Genuinely exceptional failures — a broken storage driver, a ZIP that
 * will not finalize — still throw.
 */
export async function buildScormPackage(
  db: Db,
  tenantId: number,
  documentId: number,
): Promise<{ ok: true; result: ScormPackageResult } | { ok: false; error: ScormExportError }> {
  const tdb: TenantDb = getTenantDb(db, tenantId);

  const doc = await loadDistributionDocument(tdb, documentId);
  if (!doc) return { ok: false, error: "not_found" };
  // The shared definition — see the module header.
  if (!isDocumentEligible(doc)) return { ok: false, error: "DOCUMENT_NOT_APPROVED" };

  const asset = await tdb.get<AssetPick>(
    `SELECT a.id, a.file_name, a.file_path, a.mime_type, a.storage_provider,
            a.is_locked, a.watermarked_file_path, a.converted_pdf_path, a.conversion_status
       FROM assets a
      WHERE a.document_id = ?
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
           WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
      ORDER BY a.id DESC
      LIMIT 1`,
    [documentId],
  );
  if (!asset) return { ok: false, error: "NO_ASSET" };

  const pick = resolveExportFile(asset);
  if ("skip" in pick) {
    // The only skip reason resolveExportFile produces is watermark_pending, and
    // it is fail-closed by design: an approved asset whose watermark has not
    // been rendered yet ships nothing rather than its clean original.
    return { ok: false, error: pick.skip === "watermark_pending" ? "WATERMARK_PENDING" : "FILE_MISSING" };
  }

  let bytes: Buffer;
  try {
    const driver = await getDriverForAsset(tenantId, tdb, pick.provider);
    bytes = await driver.read(pick.relPath);
  } catch {
    return { ok: false, error: "FILE_MISSING" };
  }

  const entryName = safeEntryName(pick.entryName);
  const contentEntry = `${CONTENT_DIR}/${entryName}`;
  const isPdf = /\.pdf$/i.test(entryName) || asset.mime_type === "application/pdf";
  const identifier = toXmlId(`SCIAGEN-${doc.document_number}-${doc.id}`);

  const launchPage = buildScormLaunchPage({
    title: doc.title,
    documentNumber: doc.document_number,
    approvalCode: doc.approval_code,
    expiresAt: doc.expires_at,
    brandName: doc.brand_name,
    documentType: doc.document_type_label,
    contentHref: contentEntry,
    contentFileName: entryName,
    isPdf,
  });

  const manifestXml = buildScormManifest({
    identifier,
    title: doc.title,
    description: buildDescription(doc),
    version: "1.0",
    keywords: [doc.brand_name, doc.document_type_label, doc.approval_code].filter(
      (k): k is string => Boolean(k && k.trim()),
    ),
    // Order matters only for readability; completeness is what an importer
    // checks. Every entry written to the ZIP below appears here.
    files: [LAUNCH_ENTRY, API_ENTRY, contentEntry],
    launchHref: LAUNCH_ENTRY,
  });

  // Built entirely in memory. A SCORM package is one document's single asset
  // plus three small text files — unlike the DAM bulk export, which streams to
  // a temp file because it can be hundreds of assets. Spilling to disk here
  // would add cleanup and a failure mode for no benefit.
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    archive.on("data", (c: Buffer) => chunks.push(c));
    archive.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", reject);
  });
  finished.catch(() => undefined);

  // imsmanifest.xml must sit at the ROOT of the archive — not inside a folder.
  // A package whose manifest is one directory down is the single most common
  // reason an LMS rejects an otherwise correct ZIP.
  archive.append(manifestXml, { name: MANIFEST_ENTRY });
  archive.append(launchPage, { name: LAUNCH_ENTRY });
  archive.append(buildScormApiJs(), { name: API_ENTRY });
  archive.append(bytes, { name: contentEntry });
  await archive.finalize();
  const buffer = await finished;

  return {
    ok: true,
    result: {
      buffer,
      fileName: scormPackageFileName(doc.document_number),
      contentEntry,
      manifestXml,
      identifier,
    },
  };
}

/** One sentence of LOM description, assembled from what the document has. */
function buildDescription(doc: EligibleDocumentRow): string {
  const parts = [`${doc.document_number} — approved promotional material.`];
  if (doc.brand_name) parts.push(`Brand: ${doc.brand_name}.`);
  if (doc.approval_code) parts.push(`Approval code: ${doc.approval_code}.`);
  if (doc.expires_at) parts.push(`Valid until ${doc.expires_at}.`);
  return parts.join(" ");
}
