import { randomUUID } from "node:crypto";
import { requireMedicalContentAccess, importPiSections, MAX_IMPORT_SECTIONS, MAX_SECTION_CONTENT } from '../../../services/piDocuments.js';
import { parsePiSectionContentBlocks, InvalidPiSectionContentError, type PiSectionContentBlocks } from '../../../services/piSectionContent.js';
import { Router, type IRouter, type Request, type Response } from "express";
import {
  uploadToTempWithTenantLimit as uploadPdfWithTenantLimit,
  detectFileExt,
  writeUploadedFile,
} from "../../../services/uploadedFile";
import { db, withTransaction } from "../../../db/pg/index";
import { getTenantDb, type TenantDb } from "../../../db/pg/tenantDb";
import { extFromName } from "../../../services/assetStorage";
import { getStorageDriver, getDriverForAsset, fetchToLocal } from "../../../services/storageConfig";
import { proposePiSectionsFromPdf, type Granularity } from "../../../services/piSectionSplitter";
import { assertPiFeatureReady, piFeatureIntegration } from "../../../services/agentStudio/featureBridge.js";
import { hasAgentAccess, studioErrors } from "../../../services/agentStudio/http.js";
import { AgentStudioError } from "../../../services/agentStudio/agents.js";
import { preflightPiAgentAttachment } from "../../../services/agentStudio/jobs.js";
import { writeRequiredAgentAudit } from "../../../services/agentStudio/agentDb.js";
import { writeAudit } from "../../../services/audit";
import {
  canAccessNonPromotional,
  getContentTypeScopeForUser,
  getUserRoleIds,
  isViewOnlyRole,
} from "../../../services/document";
// Roadmap #22 — a PI change cascades a re-review flag + notification onto every
// promotional document that declared a dependency on it. See the header comment
// in services/piPropagation.ts for why this is its own EventType.
import { propagatePiChange } from "../../../services/piPropagation";

const router: IRouter = Router();

// Reads are open to any authenticated tenant user (claims / document flows
// need to look up PI). Writes are medical-only: the caller's role content
// access must include non-promotional (or 'both' / tenant-admin).
// Promotional-only users cannot create or maintain PI documents (CMS-119).

/** Reject write requests from promotional-only (non-medical) or view-only users. */

interface PiDocRow {
  id: number;
  tenant_id: number;
  brand_id: number | null;
  country_code: string | null;
  version: string;
  effective_date: string | null;
  source_url: string | null;
  supersedes_pi_id: number | null;
  status: string;
  created_at: string;
  brand_name?: string | null;
  // CMS-80: optional attached PDF.
  file_name: string | null;
  file_size: number | null;
  storage_provider?: string;
}

interface SectionRow {
  id: number;
  pi_document_id: number;
  section_name: string;
  section_code: string | null;
  content: string | null;
  content_blocks?: PiSectionContentBlocks;
  ordinal: number;
}

interface SectionInput {
  id?: number;
  name?: string;
  section_name?: string;
  /** Legacy alias used by some claim/PI UIs before field rename. */
  section_title?: string;
  section_code?: string | null;
  content?: string | null;
  content_blocks?: unknown;
  ordinal?: number;
}

async function loadSectionsFor(tenantId: number, docIds: number[]): Promise<Map<number, SectionRow[]>> {
  const map = new Map<number, SectionRow[]>();
  if (docIds.length === 0) return map;
  const placeholders = docIds.map(() => "?").join(",");
  const rows = (await db.all(
    `SELECT id, pi_document_id, section_name, section_code, content, content_blocks, ordinal
       FROM pi_sections
      WHERE tenant_id = ? AND pi_document_id IN (${placeholders})
      ORDER BY pi_document_id, ordinal, id`,
    [tenantId, ...docIds],
  )) as SectionRow[];
  for (const r of rows) {
    if (!map.has(r.pi_document_id)) map.set(r.pi_document_id, []);
    map.get(r.pi_document_id)!.push(r);
  }
  return map;
}

function shape(row: PiDocRow, sections: SectionRow[] | undefined) {
  return { ...row, sections: sections ?? [] };
}

/** Sync PI sections without delete-all. claim_pi_sections references
 *  pi_sections with ON DELETE RESTRICT, so wiping the table on every save
 *  fails as soon as any section is linked to a claim — including when the
 *  user is only trying to append a new section. Update in place by id,
 *  insert new rows, and only delete rows the client actually removed. */
function assertNoDuplicateSectionNames(normalized: Array<{ name: string }>): void {
  const seenNames = new Set<string>();
  for (const s of normalized) {
    const key = s.name.toLowerCase();
    if (seenNames.has(key)) {
      const err = new Error("duplicate_section_name") as Error & { code: string };
      err.code = "DUPLICATE_SECTION_NAME";
      throw err;
    }
    seenNames.add(key);
  }
}

async function deleteSectionsNotIn(
  tdb: TenantDb,
  existing: SectionRow[],
  keepIds: Set<number>,
  piDocId: number,
): Promise<void> {
  for (const row of existing) {
    if (keepIds.has(row.id)) continue;
    try {
      await tdb.run("DELETE FROM pi_sections WHERE id = ? AND pi_document_id = ?", [row.id, piDocId]);
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      // 23503 = foreign_key_violation, 23001 = restrict_violation (PG)
      if (code === "23503" || code === "23001") {
        const err = new Error("pi_section_in_use") as Error & { code: string; sectionName?: string };
        err.code = "PI_SECTION_IN_USE";
        err.sectionName = row.section_name;
        throw err;
      }
      throw e;
    }
  }
}

async function replaceSections(
  tdb: TenantDb,
  piDocId: number,
  sectionsIn: SectionInput[],
): Promise<void> {
  const existing = await tdb.all<SectionRow>(
    `SELECT id, pi_document_id, section_name, section_code, content, ordinal
       FROM pi_sections WHERE pi_document_id = ?`,
    [piDocId],
  );
  const existingById = new Map(existing.map((r) => [r.id, r]));

  const normalized = sectionsIn
    .map((s, i) => ({
      id: typeof s.id === "number" && Number.isFinite(s.id) ? s.id : undefined,
      name: (s.section_name ?? s.name ?? s.section_title ?? "").trim(),
      section_code: s.section_code ?? null,
      content: s.content ?? null,
      content_blocks: s.content_blocks !== undefined ? parsePiSectionContentBlocks(s.content_blocks) : undefined,
      ordinal: s.ordinal ?? i,
    }))
    .filter((s) => s.name.length > 0);

  assertNoDuplicateSectionNames(normalized);

  const keepIds = new Set<number>();
  for (const s of normalized) {
    if (s.id != null && existingById.has(s.id)) {
      if (s.content_blocks !== undefined) {
        await tdb.run(
          `UPDATE pi_sections
              SET section_name = ?, section_code = ?, content = ?, content_blocks = ?, ordinal = ?
            WHERE id = ? AND pi_document_id = ?`,
          [s.name, s.section_code, s.content, JSON.stringify(s.content_blocks), s.ordinal, s.id, piDocId],
        );
      } else {
        await tdb.run(
          `UPDATE pi_sections
              SET section_name = ?, section_code = ?, content = ?, ordinal = ?
            WHERE id = ? AND pi_document_id = ?`,
          [s.name, s.section_code, s.content, s.ordinal, s.id, piDocId],
        );
      }
      keepIds.add(s.id);
    } else {
      const blocks = s.content_blocks ?? [];
      const result = await tdb.run(
        `INSERT INTO pi_sections (pi_document_id, section_name, section_code, content, content_blocks, ordinal)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [piDocId, s.name, s.section_code, s.content, JSON.stringify(blocks), s.ordinal],
      );
      keepIds.add(Number(result.lastInsertRowid));
    }
  }

  await deleteSectionsNotIn(tdb, existing, keepIds, piDocId);
}

function piSectionSyncError(res: Response, e: unknown): boolean {
  if (e instanceof InvalidPiSectionContentError) {
    res.status(400).json({ error: "invalid_section_content", detail: e.message });
    return true;
  }
  const err = e as { code?: string; sectionName?: string; message?: string } | null;
  if (err?.code === "DUPLICATE_SECTION_NAME" || err?.message === "duplicate_section_name") {
    res.status(409).json({
      error: "duplicate_section_name",
      detail: "Each section name must be unique within a PI document.",
    });
    return true;
  }
  if (err?.code === "PI_SECTION_IN_USE" || err?.message === "pi_section_in_use") {
    res.status(409).json({
      error: "pi_section_in_use",
      detail: err.sectionName
        ? `Section "${err.sectionName}" is linked to one or more claims and cannot be removed.`
        : "One or more PI sections are linked to claims and cannot be removed.",
    });
    return true;
  }
  // Unique violation from the DB constraint (race / case variants).
  if (err?.code === "23505") {
    res.status(409).json({
      error: "duplicate_section_name",
      detail: "Each section name must be unique within a PI document.",
    });
    return true;
  }
  return false;
}

router.get("/", async (req: Request, res: Response) => {
  // brands fetched via scalar subquery, not LEFT JOIN — see replit.md
  // "tenantDb LEFT JOIN constraint" for why.
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const where = ["p.tenant_id = ?"];
  const params: unknown[] = [req.tenantId];
  if (search) {
    where.push(`(
      (SELECT b.name FROM brands b WHERE b.id = p.brand_id AND b.tenant_id = p.tenant_id) ILIKE ?
      OR p.country_code ILIKE ? OR p.version ILIKE ? OR p.status ILIKE ?
    )`);
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;

  // CMS-163 — server-side pagination + sort, mirroring GET /api/documents:
  // callers that pass page/per_page get the paginated envelope
  // { pi_documents, total, page, per_page }; callers that pass neither (the
  // claims picker's PI section lookups) keep getting the bare array.
  const paginated = req.query.page !== undefined || req.query.per_page !== undefined;
  const PER_PAGE_OPTIONS = [25, 50, 100, 200];
  const perPageRaw = Number(req.query.per_page);
  const perPage = PER_PAGE_OPTIONS.includes(perPageRaw) ? perPageRaw : 25;
  const pageRaw = Number(req.query.page);
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const offset = (page - 1) * perPage;

  // Sort must be applied in SQL: ordering only the current page would be
  // wrong. brand_name sorts on the SELECT-list subquery alias below.
  // `p.id` breaks ties so paging is stable when the sort key repeats.
  const SORTABLE: Record<string, string> = {
    brand_name: "brand_name",
    country_code: "p.country_code",
    version: "p.version",
    effective_date: "p.effective_date",
    status: "p.status",
  };
  const sortCol = SORTABLE[String(req.query.sort ?? "")] ?? "p.id";
  const sortDir = String(req.query.dir ?? "").toLowerCase() === "asc" ? "ASC" : "DESC";

  let total: number | undefined;
  if (paginated) {
    const countRow = (await db.get(
      `SELECT COUNT(*) AS n FROM pi_documents p ${whereSql}`,
      params,
    )) as { n: number } | undefined;
    total = Number(countRow?.n ?? 0);
  }

  // LIMIT/OFFSET are inlined as integers because the tenantDb SQL parser
  // rejects parameterised LIMIT; both are validated numbers above.
  const rows = (await db.all(
    `SELECT p.id, p.tenant_id, p.brand_id, p.country_code, p.version,
            p.effective_date, p.source_url, p.supersedes_pi_id, p.status, p.created_at,
            p.file_name, p.file_size, p.storage_provider,
            (SELECT b.name FROM brands b WHERE b.id = p.brand_id AND b.tenant_id = p.tenant_id) AS brand_name
       FROM pi_documents p
       ${whereSql}
       ORDER BY ${sortCol} ${sortDir}, p.id DESC
       ${paginated ? `LIMIT ${perPage} OFFSET ${offset}` : ""}`,
    params,
  )) as PiDocRow[];
  const sectionsMap = await loadSectionsFor(req.tenantId!, rows.map((r) => r.id));
  const shaped = rows.map((r) => shape(r, sectionsMap.get(r.id)));
  res.json(paginated ? { pi_documents: shaped, total, page, per_page: perPage } : shaped);
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = (await db.get(
    `SELECT p.id, p.tenant_id, p.brand_id, p.country_code, p.version,
            p.effective_date, p.source_url, p.supersedes_pi_id, p.status, p.created_at,
            p.file_name, p.file_size, p.storage_provider,
            (SELECT b.name FROM brands b WHERE b.id = p.brand_id AND b.tenant_id = p.tenant_id) AS brand_name
       FROM pi_documents p
      WHERE p.id = ? AND p.tenant_id = ?`,
    [id, req.tenantId],
  )) as PiDocRow | undefined;
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  const sectionsMap = await loadSectionsFor(req.tenantId!, [id]);
  res.json(shape(row, sectionsMap.get(id)));
});

router.post("/", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const {
    brand_id, country_code, version, effective_date,
    sections = [], source_url, supersedes_pi_id, status = "active",
  } = req.body ?? {};
  if (!version || typeof version !== "string" || !version.trim()) {
    res.status(400).json({ error: "version is required" }); return;
  }
  let newId: number;
  try {
    newId = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      const result = await tdb.run(
        `INSERT INTO pi_documents (brand_id, country_code, version, effective_date, source_url, supersedes_pi_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          brand_id ?? null, country_code ?? null, version.trim(),
          effective_date ?? null, source_url ?? null,
          supersedes_pi_id ?? null, status || "active",
        ],
      );
      const createdId = Number(result.lastInsertRowid);
      if (Array.isArray(sections)) await replaceSections(tdb, createdId, sections as SectionInput[]);
      return createdId;
    });
  } catch (e) {
    if (piSectionSyncError(res, e)) return;
    throw e;
  }
  const row = (await db.get(
    `SELECT p.id, p.tenant_id, p.brand_id, p.country_code, p.version,
              p.effective_date, p.source_url, p.supersedes_pi_id, p.status, p.created_at,
            p.file_name, p.file_size, p.storage_provider,
              b.name AS brand_name
         FROM pi_documents p
         LEFT JOIN brands b ON p.brand_id = b.id
        WHERE p.id = ?`,
    [newId],
  )) as PiDocRow;
  const sectionsMap = await loadSectionsFor(req.tenantId!, [newId]);

  // A new PI that SUPERSEDES an existing one is one of the two genuine "the
  // label moved" events. A brand-new PI that supersedes nothing is not: no
  // document can be relying on a row that did not exist a moment ago, so
  // nothing is flagged and nothing is sent.
  const supersedesId = Number(supersedes_pi_id);
  if (Number.isFinite(supersedesId) && supersedesId > 0) {
    // Fire-and-forget, matching the claim-withdrawal cascade: the PI write is
    // already committed and must not be rolled back by a mail transport
    // failure. The flag itself is written inside propagatePiChange and is the
    // durable record.
    setImmediate(() => {
      void propagatePiChange(db, req.tenantId!, {
        piDocumentId: newId,
        supersededPiId: supersedesId,
        trigger: "superseded",
        actorUserId: req.session.userId ?? null,
      }).catch((e: unknown) => {
        req.log?.error({ err: (e as Error).message }, "pi supersede propagation failed");
      });
    });
  }

  res.status(201).json(shape(row, sectionsMap.get(newId)));
});

router.put("/:id", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM pi_documents WHERE id = ?", [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const {
    brand_id, country_code, version, effective_date,
    sections = [], source_url, supersedes_pi_id, status = "active",
  } = req.body ?? {};
  if (!version || typeof version !== "string" || !version.trim()) {
    res.status(400).json({ error: "version is required" }); return;
  }
  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      await tdb.run(
        `UPDATE pi_documents SET brand_id = ?, country_code = ?, version = ?, effective_date = ?,
                source_url = ?, supersedes_pi_id = ?, status = ? WHERE id = ?`,
        [
          brand_id ?? null, country_code ?? null, version.trim(),
          effective_date ?? null, source_url ?? null,
          supersedes_pi_id ?? null, status || "active", id,
        ],
      );
      if (Array.isArray(sections)) await replaceSections(tdb, id, sections as SectionInput[]);
    });
  } catch (e) {
    if (piSectionSyncError(res, e)) return;
    throw e;
  }
  const row = (await db.get(
    `SELECT p.id, p.tenant_id, p.brand_id, p.country_code, p.version,
            p.effective_date, p.source_url, p.supersedes_pi_id, p.status, p.created_at,
            p.file_name, p.file_size, p.storage_provider,
            b.name AS brand_name
       FROM pi_documents p
       LEFT JOIN brands b ON p.brand_id = b.id
      WHERE p.id = ?`,
    [id],
  )) as PiDocRow;
  const sectionsMap = await loadSectionsFor(req.tenantId!, [id]);

  // An in-place edit is the second genuine "the label moved" event. Every edit
  // counts: version, effective date, status and the section bodies are all
  // reachable from this handler, and any of them can change what the material
  // was fair-balanced against. Deciding here which edits are "substantive"
  // would be guessing at a medical judgement — the cascade flags, and a human
  // decides.
  setImmediate(() => {
    void propagatePiChange(db, req.tenantId!, {
      piDocumentId: id,
      trigger: "edited",
      actorUserId: req.session.userId ?? null,
    }).catch((e: unknown) => {
      req.log?.error({ err: (e as Error).message }, "pi edit propagation failed");
    });
  });

  res.json(shape(row, sectionsMap.get(id)));
});

router.delete("/:id", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; file_path: string | null; storage_provider: string }>(
    "SELECT id, file_path, storage_provider FROM pi_documents WHERE id = ?", [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  if (existing.file_path) {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, existing.storage_provider);
    try { await driver.delete(existing.file_path); } catch { /* ignore */ }
  }
  // pi_sections cascade via FK ON DELETE CASCADE; explicit delete first for clarity + tenant scoping.
  try {
    await req.tenantDb!.run("DELETE FROM pi_sections WHERE pi_document_id = ?", [id]);
    await req.tenantDb!.run("DELETE FROM pi_documents WHERE id = ?", [id]);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23503") {
      res.status(409).json({ error: "pi_document_in_use", detail: "One or more PI sections are referenced by approved claims." });
      return;
    }
    throw err;
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// CMS-80: attach/replace/remove/serve a single PDF on a PI document.
// Mirrors the assets.ts upload pattern (per-tenant size limit, magic-byte
// sniff) but scoped to pi_documents' own file_path/file_name/file_size/
// storage_provider columns -- PI attachments are a single reference file, not
// a versioned workflow asset, so they don't need the assets table at all.
// ---------------------------------------------------------------------------
function relativePiAttachmentPath(tenantId: number, piDocId: number): string {
  // New uploads never reuse the previous attachment key; old rows stay readable.
  return `pi-attachments/${tenantId}/${piDocId}-${randomUUID()}.pdf`;
}

router.post("/:id/attachment", uploadPdfWithTenantLimit, async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; file_path: string | null; storage_provider: string }>(
    "SELECT id, file_path, storage_provider FROM pi_documents WHERE id = ?", [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }
  const declaredExt = extFromName(file.originalname);
  if (declaredExt !== "pdf") {
    res.status(415).json({ error: "only PDF attachments are supported" }); return;
  }
  if ((await detectFileExt(file)) !== "pdf") {
    res.status(415).json({ error: "File content does not match a PDF" }); return;
  }

  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);
  const relPath = relativePiAttachmentPath(req.tenantId!, id);
  await writeUploadedFile(driver, relPath, file);
  const oldPathCondition = existing.file_path === null ? "file_path IS NULL" : "file_path = ?";
  const replacement = await req.tenantDb!.get<{ id: number }>(
    `UPDATE pi_documents SET file_path = ?, file_name = ?, file_size = ?, storage_provider = ?
     WHERE id = ? AND ${oldPathCondition} AND storage_provider = ? RETURNING id`,
    [relPath, file.originalname, file.size, driver.provider, id,
      ...(existing.file_path === null ? [] : [existing.file_path]), existing.storage_provider],
  );
  if (!replacement) {
    await driver.delete(relPath).catch(() => undefined);
    res.status(409).json({ error: "attachment_changed", message: "The attachment changed while uploading. Reload the PI document and retry." });
    return;
  }
  if (existing.file_path) {
    try {
      const oldDriver = await getDriverForAsset(req.tenantId!, req.tenantDb!, existing.storage_provider);
      await oldDriver.delete(existing.file_path);
    } catch { /* The new attachment is already saved. */ }
  }

  const row = (await db.get(
    `SELECT p.id, p.tenant_id, p.brand_id, p.country_code, p.version,
            p.effective_date, p.source_url, p.supersedes_pi_id, p.status, p.created_at,
            p.file_name, p.file_size, p.storage_provider,
            b.name AS brand_name
       FROM pi_documents p
       LEFT JOIN brands b ON p.brand_id = b.id
      WHERE p.id = ?`,
    [id],
  )) as PiDocRow;
  const sectionsMap = await loadSectionsFor(req.tenantId!, [id]);
  res.status(201).json(shape(row, sectionsMap.get(id)));
});

router.delete("/:id/attachment", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; file_path: string | null; storage_provider: string }>(
    "SELECT id, file_path, storage_provider FROM pi_documents WHERE id = ?", [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  if (existing.file_path) {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, existing.storage_provider);
    try { await driver.delete(existing.file_path); } catch { /* ignore */ }
  }
  await req.tenantDb!.run(
    "UPDATE pi_documents SET file_path = NULL, file_name = NULL, file_size = NULL WHERE id = ?",
    [id],
  );
  res.json({ ok: true });
});

router.get("/:id/file", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<{ file_path: string | null; file_name: string | null; storage_provider: string }>(
    "SELECT file_path, file_name, storage_provider FROM pi_documents WHERE id = ?", [id],
  );
  if (!row || !row.file_path) { res.status(404).json({ error: "not_found" }); return; }
  const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, row.storage_provider);
  const buf = await driver.read(row.file_path);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${(row.file_name ?? "pi-document.pdf").replace(/"/g, "")}"`);
  res.send(buf);
});

// ---------------------------------------------------------------------------
// Create sections from the attached PI PDF.
//
//   POST /:id/sections/propose   read the PDF, return PROPOSED sections. Writes nothing.
//   POST /:id/sections/import    save the sections a person reviewed. Append-only.
//
// Splitting is rule-based (services/piSectionSplitter.ts), not AI. The import
// never edits or deletes an existing section, so it cannot disturb the claim
// links that point at them (claim_pi_sections restricts deletes): a proposed
// section whose name already exists in this PI is skipped and reported.
// ---------------------------------------------------------------------------



async function requireMappedPiAccess(req: Request) {
  if (!(await hasAgentAccess(req.tenantDb!, req.session.userId!, "agents.run")))
    throw new AgentStudioError(403, "forbidden", "Running the mapped PI workflow requires Agent execution permission.");
}

router.get("/:id/extraction-readiness", async (req, res) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const feature = await piFeatureIntegration(req.tenantId!);
  if (!feature.binding) {
    res.json({ mode: "legacy" });
    return;
  }
  await requireMappedPiAccess(req);
  assertPiFeatureReady(feature);
  await preflightPiAgentAttachment(req.tenantDb!, id);
  res.json({ mode: "agent", feature });
});

router.post("/:id/sections/propose", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const feature = await piFeatureIntegration(req.tenantId!);
  if (feature.binding) {
    await requireMappedPiAccess(req);
    assertPiFeatureReady(feature);
    res.status(409).json({
      error: "pi_agent_mapped",
      detail: "An agent is mapped to PI extraction. Reopen Create from PDF to run the mapped workflow.",
    });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<{ file_path: string | null; file_name: string | null; storage_provider: string }>(
    "SELECT file_path, file_name, storage_provider FROM pi_documents WHERE id = ?", [id],
  );
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  if (!row.file_path) {
    res.status(409).json({ error: "no_attachment", detail: "Attach the PI PDF to this PI document first." });
    return;
  }
  const g = String(req.body?.granularity ?? "auto");
  const granularity: Granularity = g === "top" || g === "sub" ? g : "auto";

  let result;
  const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, row.storage_provider);
  const local = await fetchToLocal(driver, row.file_path);
  try {
    result = await proposePiSectionsFromPdf(local.absPath, granularity);
  } catch (e) {
    req.log?.warn({ err: (e as Error).message, piDocId: id }, "pi sections: PDF could not be read");
    res.status(422).json({ error: "pdf_unreadable", detail: "The attached PDF could not be read. It may be damaged or password-protected." });
    return;
  } finally {
    local.cleanup();
  }

  const existing = await req.tenantDb!.all<{ section_name: string }>(
    "SELECT section_name FROM pi_sections WHERE pi_document_id = ?", [id],
  );
  const have = new Set(existing.map((e) => e.section_name.trim().toLowerCase()));
  res.json({
    file_name: row.file_name,
    layout: result.layout,
    used_subsections: result.used_subsections,
    page_count: result.page_count,
    notes: result.notes,
    existing_section_count: existing.length,
    sections: result.sections.map((s) => ({ ...s, already_exists: have.has(s.section_name.trim().toLowerCase()) })),
  });
});

router.post("/:id/sections/import", async (req: Request, res: Response) => {
  if (!(await requireMedicalContentAccess(req, res))) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const exists = await req.tenantDb!.get<{ id: number; version: string }>("SELECT id, version FROM pi_documents WHERE id = ?", [id]);
  if (!exists) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as { sections?: unknown; confirm_count?: unknown };
  if (!Array.isArray(body.sections) || body.sections.length === 0) {
    res.status(400).json({ error: "sections_required" }); return;
  }
  if (body.sections.length > MAX_IMPORT_SECTIONS) {
    res.status(400).json({ error: "too_many_sections", detail: `At most ${MAX_IMPORT_SECTIONS} sections can be added at once.` }); return;
  }
  // Same safeguard as the claim harvest: the caller states how many it means
  // to add, so a stale or mangled list cannot write a different set silently.
  if (Number(body.confirm_count) !== body.sections.length) {
    res.status(400).json({ error: "confirm_count_mismatch" }); return;
  }
  const items: { section_name: string; section_code: string | null; content: string | null }[] = [];
  for (const raw of body.sections as SectionInput[]) {
    const name = String(raw?.section_name ?? raw?.name ?? "").trim();
    if (!name || name.length > 200) { res.status(400).json({ error: "invalid_section", detail: "Each section needs a name of up to 200 characters." }); return; }
    const code = raw?.section_code != null && String(raw.section_code).trim() ? String(raw.section_code).trim() : null;
    if (code && code.length > 40) { res.status(400).json({ error: "invalid_section", detail: "A section code can be at most 40 characters." }); return; }
    const content = raw?.content != null ? String(raw.content) : null;
    if (content && content.length > MAX_SECTION_CONTENT) { res.status(400).json({ error: "invalid_section", detail: "A section's text is too long." }); return; }
    items.push({ section_name: name, section_code: code, content: content && content.trim() ? content : null });
  }

  const created: { id: number; section_name: string; section_code: string | null; content: string | null; ordinal: number }[] = [];
  const skipped: { section_name: string; reason: "already_exists" | "duplicate_in_request" }[] = [];
  // Two imports of the same name can race past the "already exists" check and
  // hit the unique (PI, lower(name)) index. The loser rolls back; run it once
  // more so it sees the winner's rows and reports them as skipped, not a 500.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await withTransaction(async (tx) => {
        const tdb = getTenantDb(tx, req.tenantId!);
        const imported = await importPiSections(tdb, id, items);
        if (imported.created.length > 0) {
          await writeRequiredAgentAudit(tx, {
            actorId: req.session.userId ?? null,
            actorType: "user",
            action: "pi_section.imported_from_pdf",
            tenantId: req.tenantId,
            module: "pi_documents",
            entityType: "pi_document",
            entityId: String(id),
            entityLabel: `PI v${exists.version}`,
            after: {
              pi_document_id: id,
              created: imported.created.map((section) => ({ section_id: section.id, name: section.section_name })),
              skipped: imported.skipped.length,
            },
            reason: "sections created from a reviewed split of the attached PI PDF",
            source: "ui",
            ipAddress: req.ip ?? null,
            userAgent: req.get("user-agent") ?? null,
          }).catch(() => {
            throw new AgentStudioError(500, "pi_import_audit_failed", "Import stopped while saving its audit record. Retry or contact your administrator.");
          });
        }
        return imported;
      });
      created.push(...result.created);
      skipped.push(...result.skipped);
      break;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === "23505" && attempt === 0) continue;
      throw err;
    }
  }

  res.status(created.length > 0 ? 201 : 200).json({ requested: items.length, created, skipped });
});

router.use(studioErrors);
export default router;
