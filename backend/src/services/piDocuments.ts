export const MAX_IMPORT_SECTIONS = 60;
export const MAX_SECTION_CONTENT = 500_000;
import type { PiSectionContentBlocks } from "./piSectionContent.js";
import type { Request, Response } from "express";
import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  getUserRoleIds,
  isViewOnlyRole,
  getContentTypeScopeForUser,
  canAccessNonPromotional,
} from "./document.js";
export async function requireMedicalContentAccess(
  req: Request,
  res: Response,
): Promise<boolean> {
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (await isViewOnlyRole(req.tenantDb!, roleIds)) {
    res.status(403).json({ error: "view_only_role" });
    return false;
  }
  if (
    !canAccessNonPromotional(
      await getContentTypeScopeForUser(req.tenantDb!, req.session.userId!),
    )
  ) {
    res
      .status(403)
      .json({
        error: "content_type_not_permitted",
        detail:
          "Only medical users (non-promotional content access) can create or edit PI documents.",
      });
    return false;
  }
  return true;
}
export interface ReviewedPiSection {
  section_name: string;
  section_code: string | null;
  content: string | null;
  /** Structured body (owner contract, migration 195); validated by the caller. */
  content_blocks?: PiSectionContentBlocks;
}
// Caller owns the transaction; serialize on the parent PI row for append-only imports.
export async function importPiSections(
  tdb: TenantDb,
  id: number,
  items: ReviewedPiSection[],
) {
  const parent = await tdb.run(
    "UPDATE pi_documents SET version=version WHERE id=?",
    [id],
  );
  if (!parent.changes) throw new Error("PI document not found");
  const existing = await tdb.all<{ section_name: string; ordinal: number }>(
    "SELECT section_name,ordinal FROM pi_sections WHERE pi_document_id=?",
    [id],
  );
  const seen = new Set(
    existing.map((e) => e.section_name.trim().toLowerCase()),
  );
  const inRequest = new Set<string>();
  let ordinal =
    existing.reduce((m, e) => Math.max(m, Number(e.ordinal) || 0), -1) + 1;
  const created: {
    id: number;
    section_name: string;
    section_code: string | null;
    content: string | null;
    ordinal: number;
    content_block_count: number;
  }[] = [];
  const skipped: {
    section_name: string;
    reason: "already_exists" | "duplicate_in_request";
  }[] = [];
  for (const it of items) {
    const key = it.section_name.toLowerCase();
    if (inRequest.has(key)) {
      skipped.push({
        section_name: it.section_name,
        reason: "duplicate_in_request",
      });
      continue;
    }
    inRequest.add(key);
    if (seen.has(key)) {
      skipped.push({ section_name: it.section_name, reason: "already_exists" });
      continue;
    }
    const blocks = it.content_blocks ?? [];
    const r = await tdb.run(
      "INSERT INTO pi_sections(pi_document_id,section_name,section_code,content,content_blocks,ordinal) VALUES(?,?,?,?,?,?)",
      [id, it.section_name, it.section_code, it.content, JSON.stringify(blocks), ordinal],
    );
    created.push({
      id: Number(r.lastInsertRowid),
      section_name: it.section_name,
      section_code: it.section_code,
      content: it.content,
      ordinal,
      content_block_count: blocks.length,
    });
    seen.add(key);
    ordinal++;
  }
  return { requested: items.length, created, skipped };
}
