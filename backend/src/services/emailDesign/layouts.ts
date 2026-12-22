/**
 * Email layouts (migration 168): the library records behind the visual builder.
 *
 * Versioning rule: a layout has at most ONE open draft version — the highest version number, status 'draft' —
 * which autosave updates under a revision guard (two tabs cannot silently overwrite each other). Publish
 * validates, compiles and freezes that version; a published version is never written again. The next edit clones
 * the published design into a new draft version. Tenant-scoped via the TenantDb like every other service here.
 */
import crypto from "node:crypto";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  isStarterKey, parseDesign, starterDesignFor, validateDesign,
  type DesignIssue, type EmailDesign,
} from "./design.js";
import { COMPILER_VERSION, compileDesign } from "./compile.js";
import { isDocumentEligible, loadDistributionDocument } from "../crmDistribution.js";

export interface EmailLayoutRow {
  id: number;
  tenant_id: number;
  name: string;
  description: string | null;
  brand_id: number | null;
  language: string | null;
  status: "draft" | "published" | "retired";
  current_version_id: number | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface EmailLayoutVersionRow {
  id: number;
  tenant_id: number;
  layout_id: number;
  version: number;
  status: "draft" | "published" | "retired";
  design_json: string;
  compiled_html: string | null;
  compiled_text: string | null;
  compiler_version: string | null;
  content_hash: string | null;
  revision: number;
  published_by: number | null;
  published_at: string | null;
  created_by: number | null;
  /** Migration 181: why this version was published again (required for every publish after the first). */
  change_note?: string | null;
  /** Migration 188 (P1-3): the MLR-approved document this version was published on. */
  approval_document_id?: number | null;
}

export class EmailLayoutError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "name_taken"
      | "invalid_design"
      | "stale_revision"
      | "design_has_blockers"
      | "nothing_to_publish"
      | "change_note_required"
      // P1-3: publishing needs the approved, current document holding the layout's MLR approval.
      | "approval_document_required",
    message: string,
    public readonly issues?: DesignIssue[],
  ) {
    super(message);
    this.name = "EmailLayoutError";
  }
}

export const layoutErrorStatus = (code: EmailLayoutError["code"]): number =>
  code === "not_found" ? 404 : code === "name_taken" || code === "stale_revision" ? 409 : 422;

const sha256 = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");

export async function listEmailLayouts(tdb: TenantDb, opts: { brandId?: number | null } = {}): Promise<Array<EmailLayoutRow & { latest_version: number; draft_open: boolean }>> {
  const rows = await tdb.all<EmailLayoutRow & { latest_version: number; latest_status: string }>(
    `SELECT l.*, v.version AS latest_version, v.status AS latest_status
       FROM email_layouts l
       JOIN email_layout_versions v
         ON v.layout_id = l.id
        AND v.version = (SELECT MAX(version) FROM email_layout_versions WHERE layout_id = l.id)
      ORDER BY l.updated_at DESC, l.id DESC`,
  );
  return rows
    .filter((r) => opts.brandId == null || r.brand_id == null || r.brand_id === opts.brandId)
    .map(({ latest_status, ...r }) => ({ ...r, draft_open: latest_status === "draft" }));
}

export interface EmailLayoutDetail {
  layout: EmailLayoutRow;
  /** The open draft version, or — when everything is published — the published one. */
  version: EmailLayoutVersionRow;
  design: EmailDesign;
  issues: DesignIssue[];
}

async function latestVersion(tdb: TenantDb, layoutId: number): Promise<EmailLayoutVersionRow | undefined> {
  return tdb.get<EmailLayoutVersionRow>(
    "SELECT * FROM email_layout_versions WHERE layout_id = ? ORDER BY version DESC LIMIT 1",
    [layoutId],
  );
}

export async function getEmailLayout(tdb: TenantDb, id: number): Promise<EmailLayoutDetail> {
  const layout = await tdb.get<EmailLayoutRow>("SELECT * FROM email_layouts WHERE id = ?", [id]);
  if (!layout) throw new EmailLayoutError("not_found", "Layout not found.");
  const version = await latestVersion(tdb, id);
  if (!version) throw new EmailLayoutError("not_found", "The layout has no versions.");
  const design = parseDesign(version.design_json);
  return { layout, version, design, issues: validateDesign(design) };
}

export async function createEmailLayout(
  tdb: TenantDb,
  opts: { name: string; brandId?: number | null; language?: string | null; description?: string | null; createdBy: number; design?: unknown; starter?: string | null },
): Promise<EmailLayoutDetail> {
  const name = opts.name.trim();
  if (!name) throw new EmailLayoutError("invalid_design", "Give the layout a name.");
  const design = opts.design
    ? parse(opts.design)
    : starterDesignFor(isStarterKey(opts.starter) ? opts.starter : "branded");
  try {
    const ins = await tdb.run(
      `INSERT INTO email_layouts (name, description, brand_id, language, status, created_by)
       VALUES (?, ?, ?, ?, 'draft', ?)`,
      [name, opts.description ?? null, opts.brandId ?? null, opts.language ?? null, opts.createdBy],
    );
    const layoutId = Number(ins.lastInsertRowid);
    await tdb.run(
      `INSERT INTO email_layout_versions (layout_id, version, status, design_json, created_by)
       VALUES (?, 1, 'draft', ?, ?)`,
      [layoutId, JSON.stringify(design), opts.createdBy],
    );
    return getEmailLayout(tdb, layoutId);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new EmailLayoutError("name_taken", `A layout called "${name}" already exists.`);
    }
    throw err;
  }
}

function parse(raw: unknown): EmailDesign {
  try {
    return parseDesign(raw);
  } catch (err) {
    throw new EmailLayoutError("invalid_design", err instanceof Error ? err.message : "The design could not be read.");
  }
}

/**
 * Autosave the open draft. `revision` is the one the client loaded; a mismatch means another tab (or person)
 * saved meanwhile, and nothing is written. When the latest version is published, the save opens a new draft
 * version first — editing never touches a published artefact.
 */
export async function saveEmailLayoutDesign(
  tdb: TenantDb,
  opts: { layoutId: number; design: unknown; revision: number; actorId: number },
): Promise<{ detail: EmailLayoutDetail; issues: DesignIssue[] }> {
  const design = parse(opts.design);
  const layout = await tdb.get<EmailLayoutRow>("SELECT * FROM email_layouts WHERE id = ?", [opts.layoutId]);
  if (!layout) throw new EmailLayoutError("not_found", "Layout not found.");
  const latest = await latestVersion(tdb, opts.layoutId);
  if (!latest) throw new EmailLayoutError("not_found", "The layout has no versions.");

  if (latest.status === "draft") {
    const res = await tdb.run(
      `UPDATE email_layout_versions
          SET design_json = ?, revision = revision + 1, updated_at = NOW()
        WHERE id = ? AND revision = ?`,
      [JSON.stringify(design), latest.id, opts.revision],
    );
    if (res.changes === 0) {
      throw new EmailLayoutError("stale_revision", "Someone else saved this layout meanwhile. Reload to pick up their changes.");
    }
  } else {
    // Published (or retired) tip: open the next draft version with this save as its content.
    await tdb.run(
      `INSERT INTO email_layout_versions (layout_id, version, status, design_json, created_by)
       VALUES (?, ?, 'draft', ?, ?)`,
      [opts.layoutId, latest.version + 1, JSON.stringify(design), opts.actorId],
    );
  }
  await tdb.run("UPDATE email_layouts SET updated_at = NOW() WHERE id = ?", [opts.layoutId]);
  const detail = await getEmailLayout(tdb, opts.layoutId);
  return { detail, issues: detail.issues };
}

/** Validate, compile and freeze the open draft. Refused while the design has blocking issues. */
/** Has this layout been published before? Then a new publish is a RE-publish and must say what changed. */
export async function hasBeenPublished(tdb: TenantDb, layoutId: number): Promise<boolean> {
  const row = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM email_layout_versions WHERE layout_id = ? AND published_at IS NOT NULL",
    [layoutId],
  );
  return Number(row?.n ?? 0) > 0;
}

export async function publishEmailLayout(
  tdb: TenantDb,
  opts: {
    layoutId: number; actorId: number; assetBaseUrl?: string | null; note?: string | null;
    /** P1-3: the document number of the MLR approval this version is published on (approved and current). */
    approvalDocumentNumber?: string | null;
  },
): Promise<EmailLayoutDetail> {
  const layout = await tdb.get<EmailLayoutRow>("SELECT * FROM email_layouts WHERE id = ?", [opts.layoutId]);
  if (!layout) throw new EmailLayoutError("not_found", "Layout not found.");
  const latest = await latestVersion(tdb, opts.layoutId);
  if (!latest) throw new EmailLayoutError("not_found", "The layout has no versions.");
  if (latest.status !== "draft") throw new EmailLayoutError("nothing_to_publish", "There is no open draft — the latest version is already published. Change something first: the next edit opens a new draft.");
  // A re-publish changes what templates built on the layout start from: it must say what changed.
  const note = (opts.note ?? "").trim().slice(0, 1000);
  if (!note && (await hasBeenPublished(tdb, opts.layoutId))) {
    throw new EmailLayoutError("change_note_required", "This layout was published before: say what changed in this version.");
  }

  // An MLR approval document is optional when publishing a layout; if supplied, verify it is approved and current.
  const approvalNumber = (opts.approvalDocumentNumber ?? "").trim();
  let approvalDocumentId: number | null = null;
  if (approvalNumber) {
    const approval = await tdb.get<{ id: number }>("SELECT id FROM documents WHERE document_number = ?", [approvalNumber]);
    const approvalDoc = approval ? await loadDistributionDocument(tdb, Number(approval.id)) : null;
    if (!approvalDoc || !isDocumentEligible(approvalDoc)) {
      throw new EmailLayoutError(
        "approval_document_required",
        `${approvalNumber} is not an approved, current document. Clear it or pick an approved document.`,
      );
    }
    approvalDocumentId = Number(approval!.id);
  }

  const design = parse(latest.design_json);
  const issues = validateDesign(design);
  // Pictures stay as CMS paths in the frozen artefact; the CRM phase substitutes the public origin at publish.
  const compiled = compileDesign(design);
  const all = [...issues, ...compiled.issues];
  const blockers = all.filter((i) => i.level === "block");
  if (blockers.length > 0) {
    throw new EmailLayoutError("design_has_blockers", `Fix these before publishing: ${blockers.map((b) => b.message).join(" ")}`, all);
  }
  await tdb.run(
    `UPDATE email_layout_versions
        SET status = 'published', compiled_html = ?, compiled_text = ?, compiler_version = ?, content_hash = ?,
            published_by = ?, published_at = NOW(), change_note = ?, approval_document_id = ?, updated_at = NOW()
      WHERE id = ? AND status = 'draft'`,
    [compiled.html, compiled.text, COMPILER_VERSION, sha256(compiled.html), opts.actorId, note || null, approvalDocumentId, latest.id],
  );
  await tdb.run(
    "UPDATE email_layouts SET status = 'published', current_version_id = ?, updated_at = NOW() WHERE id = ?",
    [latest.id, opts.layoutId],
  );
  return getEmailLayout(tdb, opts.layoutId);
}

export async function duplicateEmailLayout(
  tdb: TenantDb,
  opts: { layoutId: number; name: string; actorId: number },
): Promise<EmailLayoutDetail> {
  const source = await getEmailLayout(tdb, opts.layoutId);
  return createEmailLayout(tdb, {
    name: opts.name,
    brandId: source.layout.brand_id,
    language: source.layout.language,
    description: source.layout.description,
    createdBy: opts.actorId,
    design: source.design,
  });
}

export async function retireEmailLayout(tdb: TenantDb, layoutId: number): Promise<void> {
  const res = await tdb.run("UPDATE email_layouts SET status = 'retired', updated_at = NOW() WHERE id = ?", [layoutId]);
  if (res.changes === 0) throw new EmailLayoutError("not_found", "Layout not found.");
}
