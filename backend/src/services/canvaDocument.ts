// ---------------------------------------------------------------------------
// Mapping CMS document content onto a Canva Brand Template's autofill fields.
// Roadmap #50 — the "seeded with the document's actual content" half of
// "Open in Canva".
//
// Every value produced here comes from a REAL row read through the EXISTING
// read path — services/ai/document-context.ts's buildDocumentContext, which is
// already the grounded reader used by the document Q&A chat and the reviewer
// summary. Nothing in this file invents placeholder copy, and nothing falls
// back to lorem text when a field has no match: an unmatched field is reported
// as unmatched and left empty.
//
// ---------------------------------------------------------------------------
// THE ONE REAL DESIGN CHOICE: unmatched fields stay EMPTY
// ---------------------------------------------------------------------------
// A Canva brand template's autofill fields are named by whoever built the
// template, so there is no schema to join against — only names like
// `headline`, `body_copy`, `footer_disclaimer`, `claim_1`. The tempting
// behaviour is to fill whatever is left over in order, so the design "looks
// populated".
//
// That is the wrong behaviour in an MLR system, and deliberately not what
// happens below. Dropping an arbitrary approved claim into a field called
// `footer_disclaimer`, or a promotional claim into one called `safety`, would
// produce a piece of promotional material whose regulated content is in the
// wrong place — and it would do so silently, in the artifact a reviewer then
// approves. Fair-balance placement is exactly the kind of thing this product
// exists to control.
//
// So the mapping is CONSERVATIVE and EXPLICIT: a field is filled only when its
// name matches a known role, or matches a field slug on the document's own
// object type. Everything else comes back in `unmatched`, and the API surfaces
// that list so the user is told which parts of their template they still have
// to fill in by hand.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";
import { buildDocumentContext, type DocumentContext } from "./ai/document-context.js";
import { getDriverForAsset } from "./storageConfig.js";
import type {
  CanvaAutofillValue,
  CanvaBrandTemplateDataset,
  CanvaDatasetFieldType,
} from "./canvaApi.js";

/**
 * Claim types this schema treats as SAFETY content rather than promotional
 * claims. `claims.claim_type` is a free-ish text column; these are the values
 * the rest of the codebase uses for safety/ISI content (see
 * services/isiPiLinkage.ts and services/fairBalance.ts).
 */
const SAFETY_CLAIM_TYPES = new Set(["safety", "isi", "important_safety_information"]);

/** Normalise a template field key or a CMS field slug to a comparable form. */
export function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Canonical roles a template field name can play, and the aliases accepted for
 * each. Matched on the normalised key, so `Brand Name`, `brand_name` and
 * `brandName` all resolve to the same role.
 */
const ROLE_ALIASES: Record<string, string[]> = {
  title: ["title", "documenttitle", "headline", "header", "name"],
  documentNumber: ["documentnumber", "docnumber", "documentcode", "jobcode", "reference"],
  brand: ["brand", "brandname", "product", "productname"],
  molecule: ["molecule", "inn", "genericname", "activeingredient"],
  therapyArea: ["therapyarea", "therapeuticarea", "indicationarea"],
  documentType: ["documenttype", "contenttype", "assettype", "materialtype"],
  version: ["version", "versionnumber"],
  countries: ["country", "countries", "market", "markets", "targetcountry"],
  safety: [
    "safety",
    "safetyinformation",
    "importantsafetyinformation",
    "isi",
    "safetytext",
    "adverseevents",
  ],
  claims: ["claims", "allclaims", "claimtext", "keyclaims", "messages"],
  references: ["references", "citations", "substantiation", "pisections"],
};

const ROLE_BY_ALIAS = new Map<string, string>();
for (const [role, aliases] of Object.entries(ROLE_ALIASES)) {
  for (const alias of aliases) ROLE_BY_ALIAS.set(alias, role);
}

/** `claim_1`, `claim-2`, `Claim3` -> 1, 2, 3. Returns null when not indexed. */
export function indexedClaimNumber(key: string): number | null {
  const m = /^claim(\d+)$/.exec(normaliseKey(key));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export interface CanvaFieldFill {
  /** The template's own field key, unmodified. */
  key: string;
  type: CanvaDatasetFieldType;
  /** Where the value came from, for the "what was filled" report. */
  source: string;
}

export interface CanvaAutofillPlan {
  data: Record<string, CanvaAutofillValue>;
  filled: CanvaFieldFill[];
  /** Fields left empty, with the reason — surfaced to the user verbatim. */
  unmatched: { key: string; type: CanvaDatasetFieldType; reason: string }[];
  /** A suggested design title: the document number and title. */
  title: string;
}

export interface DocumentImageAsset {
  assetId: number;
  fileName: string;
  bytes: Buffer;
}

/**
 * The slice of DocumentContext that seeding actually reads.
 *
 * Narrowed with Pick rather than taking the whole DocumentContext so the
 * mapping cannot quietly start depending on the precheck findings or the
 * workflow history — and so a test can build a fixture without standing up
 * terminology rules and MLR checklists that have no bearing on it.
 */
export type CanvaSeedContent = Pick<
  DocumentContext,
  "document" | "claims" | "pi_sections" | "text"
>;

/**
 * Turn a template dataset + a document's real content into an autofill payload.
 *
 * `imageAssets` is whatever the caller managed to upload into Canva, already
 * keyed by Canva asset_id. It is passed in rather than fetched here so this
 * function stays pure and fully testable without network or storage.
 */
export function buildAutofillPlan(
  dataset: CanvaBrandTemplateDataset["dataset"],
  ctx: CanvaSeedContent,
  imageAssets: { canvaAssetId: string; label: string }[] = [],
): CanvaAutofillPlan {
  const data: Record<string, CanvaAutofillValue> = {};
  const filled: CanvaFieldFill[] = [];
  const unmatched: CanvaAutofillPlan["unmatched"] = [];

  const doc = ctx.document;

  const safetyClaims = ctx.claims.filter((c) => SAFETY_CLAIM_TYPES.has(c.claim_type.toLowerCase()));
  const promoClaims = ctx.claims.filter((c) => !SAFETY_CLAIM_TYPES.has(c.claim_type.toLowerCase()));

  // Free-text fields from the document's own object type, keyed by their slug.
  // These come from document_versions.data_json via gatherDocumentText's
  // [DESCRIPTION:<slug>] segments — the same values the AI agents read.
  const fieldSegments = new Map<string, string>();
  for (const seg of ctx.text.segments) {
    if (seg.source !== "field") continue;
    const slug = /^\[DESCRIPTION:(.+)\]$/.exec(seg.marker)?.[1];
    if (slug) fieldSegments.set(normaliseKey(slug), seg.text);
  }

  const roleValue = (role: string): string | null => {
    switch (role) {
      case "title":
        return doc.title || null;
      case "documentNumber":
        return doc.document_number || null;
      case "brand":
        return doc.brand_name;
      case "molecule":
        return doc.molecule_name;
      case "therapyArea":
        return doc.therapy_area_name;
      case "documentType":
        return doc.document_type ?? doc.content_type ?? null;
      case "version":
        return doc.version_number != null ? String(doc.version_number) : null;
      case "countries":
        return doc.countries.length ? doc.countries.join(", ") : null;
      case "safety":
        return safetyClaims.length ? safetyClaims.map((c) => c.claim_text).join("\n\n") : null;
      case "claims":
        return promoClaims.length ? promoClaims.map((c) => c.claim_text).join("\n\n") : null;
      case "references":
        return ctx.pi_sections.length
          ? ctx.pi_sections.map((s) => s.section_name).join("; ")
          : null;
      default:
        return null;
    }
  };

  let imageCursor = 0;

  for (const [key, def] of Object.entries(dataset)) {
    if (def.type === "image") {
      const next = imageAssets[imageCursor];
      if (next) {
        data[key] = { type: "image", asset_id: next.canvaAssetId };
        filled.push({ key, type: "image", source: `Asset "${next.label}"` });
        imageCursor += 1;
      } else {
        unmatched.push({
          key,
          type: "image",
          reason:
            imageAssets.length > 0
              ? "no remaining CMS image asset for this field"
              : "this document has no image asset to place here",
        });
      }
      continue;
    }

    if (def.type === "chart") {
      // Canva's chart autofill takes tabular column/row data. This CMS has no
      // document-level tabular content to source it from, so a chart field is
      // reported rather than guessed at.
      unmatched.push({
        key,
        type: "chart",
        reason: "chart fields are not populated from CMS content",
      });
      continue;
    }

    // --- text fields ------------------------------------------------------
    const norm = normaliseKey(key);

    const claimNo = indexedClaimNumber(key);
    if (claimNo !== null) {
      const claim = promoClaims[claimNo - 1];
      if (claim) {
        data[key] = { type: "text", text: claim.claim_text };
        filled.push({ key, type: "text", source: `Claim #${claim.id} (${claim.claim_type})` });
      } else {
        unmatched.push({
          key,
          type: "text",
          reason: `this document has fewer than ${claimNo} approved claims`,
        });
      }
      continue;
    }

    const role = ROLE_BY_ALIAS.get(norm);
    if (role) {
      const value = roleValue(role);
      if (value) {
        data[key] = { type: "text", text: value };
        filled.push({ key, type: "text", source: roleSourceLabel(role) });
      } else {
        unmatched.push({ key, type: "text", reason: `no ${roleSourceLabel(role)} on this document` });
      }
      continue;
    }

    const fieldText = fieldSegments.get(norm);
    if (fieldText) {
      data[key] = { type: "text", text: fieldText };
      filled.push({ key, type: "text", source: `Document field "${key}"` });
      continue;
    }

    // See the module header: deliberately NOT filled with leftover content.
    unmatched.push({
      key,
      type: "text",
      reason: "no CMS field matches this template field name",
    });
  }

  return {
    data,
    filled,
    unmatched,
    title: `${doc.document_number} — ${doc.title}`.slice(0, 255),
  };
}

function roleSourceLabel(role: string): string {
  switch (role) {
    case "title":
      return "document title";
    case "documentNumber":
      return "document number";
    case "brand":
      return "brand";
    case "molecule":
      return "molecule";
    case "therapyArea":
      return "therapy area";
    case "documentType":
      return "document type";
    case "version":
      return "version";
    case "countries":
      return "target countries";
    case "safety":
      return "safety claims";
    case "claims":
      return "approved claims";
    case "references":
      return "PI sections";
    default:
      return role;
  }
}

/**
 * The document's real content, read through the existing grounded reader.
 *
 * `includeAssets: false` is deliberate: gatherDocumentText's asset pass runs
 * pdfjs over every page of the attached file with a 20-second budget, which is
 * the right trade for an AI review pass and the wrong one for a button the user
 * is waiting on. The content that seeds a design is the title, the object
 * type's own fields and the linked claims — all of which come from rows, not
 * from PDF text extraction.
 */
export async function loadDocumentContentForCanva(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
): Promise<DocumentContext> {
  return buildDocumentContext(tdb, tenantId, documentId, { includeAssets: false });
}

/** Extensions Canva's asset upload accepts as images. */
const CANVA_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"]);

export function isCanvaUploadableImage(fileName: string, mimeType: string | null): boolean {
  if (mimeType?.startsWith("image/")) return true;
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return CANVA_IMAGE_EXTENSIONS.has(ext);
}

/**
 * The document's image asset bytes, if it has one.
 *
 * Reads through the tenant's configured storage driver, exactly as the asset
 * download route does — this never touches the filesystem directly, so it works
 * the same for a tenant on S3 as for one on local disk. Returns an empty array
 * rather than throwing when the document has no image: "no image to place" is a
 * normal state that buildAutofillPlan already reports.
 */
export async function loadDocumentImageAssets(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  opts: { maxAssets?: number; maxBytes?: number } = {},
): Promise<DocumentImageAsset[]> {
  const maxAssets = opts.maxAssets ?? 1;
  const maxBytes = opts.maxBytes ?? 25 * 1024 * 1024;

  const rows = await tdb.all<{
    id: number;
    file_name: string;
    file_path: string;
    mime_type: string | null;
    file_size: number | null;
    storage_provider: string | null;
  }>(
    // Latest version of each asset lineage, the same rule
    // services/ai/document-content.ts uses.
    `SELECT a.id, a.file_name, a.file_path, a.mime_type, a.file_size, a.storage_provider
       FROM assets a
      WHERE a.document_id = ?
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
           WHERE v.document_id = a.document_id
             AND COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
      ORDER BY a.id`,
    [documentId],
  );

  const out: DocumentImageAsset[] = [];
  for (const row of rows) {
    if (out.length >= maxAssets) break;
    if (!isCanvaUploadableImage(row.file_name, row.mime_type)) continue;
    if (row.file_size != null && row.file_size > maxBytes) continue;
    try {
      const driver = await getDriverForAsset(tenantId, tdb, row.storage_provider ?? "local");
      const bytes = await driver.read(row.file_path);
      if (bytes.byteLength > maxBytes) continue;
      out.push({ assetId: row.id, fileName: row.file_name, bytes });
    } catch {
      // An unreadable asset must never fail "Open in Canva" — the design is
      // still worth creating with its text content.
    }
  }
  return out;
}

/**
 * The file name a Canva export is attached to the document under.
 *
 * Kept deterministic and descriptive so an MLR reviewer opening the document's
 * files can see at a glance that this artifact came back from Canva rather than
 * being the author's original upload.
 */
export function canvaExportFileName(
  documentNumber: string,
  format: string,
  at: Date = new Date(),
): string {
  const stamp = at.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const safeNumber = documentNumber.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeNumber}-canva-${stamp}.${format}`;
}
