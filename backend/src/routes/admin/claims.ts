import { Router, type IRouter, type Request, type Response } from "express";
import { db, withTransaction } from "../../db/pg/index";
import { getTenantDb } from "../../db/pg/tenantDb";
import { verifySessionPassword } from "../../services/passwordVerification.js";
import { sendNotification, buildDocumentUrl } from "../../services/notifications.js";
import {
  ClaimLibraryValidationError,
  assertClaimScope,
  createClaimDraft,
  createClaimLocalization,
  flagClaimLocalizationsForSourceUpdate,
  hasClaimsLibraryWriteRole,
  listClaimLocalizations,
  listClaimTextVariations,
  loadClaimIndication,
  replaceClaimTextVariations,
  submitClaimForReview,
  transitionClaimLocalization,
  updateClaimLocalizationText,
  validatePairedClaims,
  validatePiSectionLinksForBrand,
  writeClaimRelations,
  type ClaimLocalizationStatus,
} from "../../services/claimLibrary.js";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// Claims Library (Step 13)
//
// Locked decisions:
//   * Approved/withdrawn/expired claims are IMMUTABLE — PUT returns 409.
//   * claim_approvals.approver_*_snapshot are captured at write time. Reads
//     NEVER join users for display name (mirrors esignatures pattern).
//   * Approve/Reject/Withdraw all require re-auth via shared verifySessionPassword
//     (same rate-limit bucket as document transitions — no oracle).
//   * Withdrawal cascades documents.needs_re_review=1 + re_review_reason inside
//     the same tx as the claim status change.
//
// Authorization policy (deliberate exception to the otherwise tenant-admin-only
// /api/admin/* surface):
//   * READ routes (GET) are intentionally open to any authenticated tenant
//     user. The document creation wizard's claims picker needs them for
//     non-admin authors (Therapy Lead Marketing, Country SPOC, etc.).
//   * WRITE routes (POST/PUT/DELETE, approve/reject/withdraw) require the
//     Medical Reviewer OR Tenant Admin role — enforced per-route below, not
//     via a router.use gate.
// ---------------------------------------------------------------------------

const CLAIM_TYPES = new Set([
  "efficacy", "safety", "mechanism", "patient_population", "comparative", "economic",
]);


interface ClaimRow {
  id: number;
  tenant_id: number;
  name: string | null;
  claim_text: string;
  claim_type: string;
  brand_id: number | null;
  molecule_id: number | null;
  approval_status: string;
  approved_at: string | null;
  approved_by: number | null;
  expires_at: string | null;
  withdrawn_at: string | null;
  withdrawn_by: number | null;
  withdrawn_reason: string | null;
  version: number;
  superseded_by_claim_id: number | null;
  indication_id: number | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface ClaimReferenceOut {
  id: number;
  ref_type: "document" | "pi_section";
  ref_document_id: number | null;
  ref_pi_section_id: number | null;
  version_label: string | null;
  sort_order: number;
  title: string | null;
  document_number: string | null;
  section_code: string | null;
}

async function loadClaimReferences(tdb: import("../../db/pg/tenantDb").TenantDb, claimId: number): Promise<ClaimReferenceOut[]> {
  return tdb.all<ClaimReferenceOut>(
    `SELECT cr.id, cr.ref_type, cr.ref_document_id, cr.ref_pi_section_id,
            cr.version_label, cr.sort_order,
            CASE cr.ref_type
              WHEN 'document'   THEN (SELECT d.title FROM documents d WHERE d.id = cr.ref_document_id)
              ELSE (SELECT ps.section_name FROM pi_sections ps WHERE ps.id = cr.ref_pi_section_id)
            END AS title,
            (SELECT d.document_number FROM documents d WHERE d.id = cr.ref_document_id) AS document_number,
            (SELECT ps.section_code FROM pi_sections ps WHERE ps.id = cr.ref_pi_section_id) AS section_code
       FROM claim_references cr
      WHERE cr.claim_id = ?
      ORDER BY cr.sort_order, cr.id`,
    [claimId],
  );
}

/** Thin request-shaped wrapper over the shared library-write role check. */
async function hasApproverRole(req: Request): Promise<boolean> {
  return hasClaimsLibraryWriteRole(req.tenantDb!, req.session.userId!);
}

/** CMS-274: the write gate this file's header promises, for the authoring
 *  routes (create, edit, submit, localisation create/edit/submit). Sends the
 *  403 itself; same error string as approve/withdraw/references. */
async function requireWriteRole(req: Request, res: Response): Promise<boolean> {
  if (await hasApproverRole(req)) return true;
  res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" });
  return false;
}

async function getActor(req: Request): Promise<{ name: string; email: string } | undefined> {
  return req.tenantDb!.get<{ name: string; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [req.session.userId!],
  );
}

/**
 * Roadmap #25: parse the `text_variations` request field.
 *
 * Accepts either an array of plain strings or an array of
 * `{ variant_text }` objects, because the claim detail page round-trips the
 * objects it was given by GET /:id and asking it to unwrap them before a save
 * would be a pointless client-side chore. `undefined` (field absent) is
 * distinguished from `[]` (explicitly cleared) by the CALLER, not here —
 * see the PUT handler.
 */
function parseTextVariations(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") { out.push(item); continue; }
    if (item && typeof item === "object" && typeof (item as { variant_text?: unknown }).variant_text === "string") {
      out.push((item as { variant_text: string }).variant_text);
    }
  }
  return out;
}

function addMonths(d: Date, months: number): Date {
  const out = new Date(d);
  const day = out.getDate();
  out.setMonth(out.getMonth() + months);
  if (out.getDate() < day) out.setDate(0); // clamp end-of-month overflow
  return out;
}

async function loadClaimRelations(
  req: Request,
  claimId: number,
): Promise<{
  pi_section_links: Array<{
    id: number;
    pi_section_id: number;
    section_name: string;
    section_code: string | null;
    pi_document_id: number;
    pi_document_version: string;
    brand_id: number | null;
    page_reference: string | null;
  }>;
  pairings: Array<{
    pairing_id: number;
    direction: "paired_safety" | "paired_efficacy";
    claim_id: number;
    claim_text: string;
    claim_type: string;
    approval_status: string;
  }>;
  references: ClaimReferenceOut[];
  // Roadmap #25 (migration 071).
  text_variations: Awaited<ReturnType<typeof listClaimTextVariations>>;
  localizations: Awaited<ReturnType<typeof listClaimLocalizations>>;
  indication_id: number | null;
  indication_code: string | null;
  indication_label: string | null;
}> {
  // Migration 052: claim_pi_sections holds both the library-level row
  // (document_id IS NULL) and a mirror row per document this claim is
  // anchored/linked to (Where-Used tracking) — exclude the mirrors here or
  // the claim detail page would show one link per linked document instead
  // of the claim's own PI linkage.
  const links = await req.tenantDb!.all<{
    id: number; pi_section_id: number; section_name: string; section_code: string | null;
    pi_document_id: number; pi_document_version: string; brand_id: number | null;
    page_reference: string | null;
  }>(
    `SELECT cps.id, cps.pi_section_id, ps.section_name, ps.section_code,
            ps.pi_document_id,
            (SELECT version FROM pi_documents pd WHERE pd.id = ps.pi_document_id) AS pi_document_version,
            (SELECT brand_id FROM pi_documents pd WHERE pd.id = ps.pi_document_id) AS brand_id,
            cps.page_reference
       FROM claim_pi_sections cps
       JOIN pi_sections ps ON ps.id = cps.pi_section_id
      WHERE cps.claim_id = ? AND cps.document_id IS NULL
      ORDER BY cps.id`,
    [claimId],
  );

  // Pairings — pull both directions and label.
  const eff = await req.tenantDb!.all<{
    pairing_id: number; claim_id: number; claim_text: string; claim_type: string; approval_status: string;
  }>(
    `SELECT cp.id AS pairing_id, c.id AS claim_id, c.claim_text, c.claim_type, c.approval_status
       FROM claim_pairings cp
       JOIN claims c ON c.id = cp.safety_claim_id
      WHERE cp.efficacy_claim_id = ?
      ORDER BY cp.id`,
    [claimId],
  );
  const saf = await req.tenantDb!.all<{
    pairing_id: number; claim_id: number; claim_text: string; claim_type: string; approval_status: string;
  }>(
    `SELECT cp.id AS pairing_id, c.id AS claim_id, c.claim_text, c.claim_type, c.approval_status
       FROM claim_pairings cp
       JOIN claims c ON c.id = cp.efficacy_claim_id
      WHERE cp.safety_claim_id = ?
      ORDER BY cp.id`,
    [claimId],
  );
  const references = await loadClaimReferences(req.tenantDb!, claimId);
  const text_variations = await listClaimTextVariations(req.tenantDb!, claimId);
  const localizations = await listClaimLocalizations(req.tenantDb!, claimId);
  const indication = await loadClaimIndication(req.tenantDb!, claimId);
  return {
    pi_section_links: links,
    pairings: [
      ...eff.map((r) => ({ ...r, direction: "paired_safety" as const })),
      ...saf.map((r) => ({ ...r, direction: "paired_efficacy" as const })),
    ],
    references,
    text_variations,
    localizations,
    ...indication,
  };
}

async function loadClaimDenorm(
  req: Request,
  claimId: number,
): Promise<{ brand_name: string | null; molecule_name: string | null; created_by_name: string | null; approved_by_name_snapshot: string | null }> {
  const row = await req.tenantDb!.get<{
    brand_name: string | null; molecule_name: string | null; created_by_name: string | null;
    approved_by_name_snapshot: string | null;
  }>(
    `SELECT
       (SELECT name FROM brands b WHERE b.id = c.brand_id) AS brand_name,
       (SELECT inn_name FROM molecules m WHERE m.id = c.molecule_id) AS molecule_name,
       (SELECT name FROM users u WHERE u.id = c.created_by) AS created_by_name,
       (SELECT approver_name_snapshot FROM claim_approvals ca
         WHERE ca.claim_id = c.id AND ca.intent = 'approve'
         ORDER BY ca.acted_at DESC LIMIT 1) AS approved_by_name_snapshot
       FROM claims c WHERE c.id = ?`,
    [claimId],
  );
  return row ?? { brand_name: null, molecule_name: null, created_by_name: null, approved_by_name_snapshot: null };
}

// Validate paired_claim_ids: same tenant, exist, opposite type, approved,
// same brand (null-tolerant). The rules live in services/claimLibrary.ts so the
// Harvest bulk path applies exactly the same ones.
async function validatePairings(
  req: Request,
  claimType: string,
  claimBrandId: number | null,
  pairedIds: number[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  return validatePairedClaims(req.tenantDb!, claimType, claimBrandId, pairedIds);
}

// Validate pi_section_links: sections exist in tenant, same brand as the claim
// (same null-tolerant rule). Shared with the Harvest bulk path.
async function validatePiSectionLinks(
  req: Request,
  claimBrandId: number | null,
  piLinks: Array<{ pi_section_id: number; page_reference?: string | null }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return validatePiSectionLinksForBrand(req.tenantDb!, claimBrandId, piLinks);
}

// ---------------------------------------------------------------------------
// POST /  — create draft claim
// ---------------------------------------------------------------------------
router.post("/", async (req: Request, res: Response) => {
  // CMS-132/CMS-274: view-only and other non-library roles can browse the
  // Claims Library but never author claims.
  if (!(await requireWriteRole(req, res))) return;
  const body = (req.body ?? {}) as {
    name?: string | null;
    claim_text?: string; claim_type?: string;
    brand_id?: number | null; molecule_id?: number | null;
    indication_id?: number | null;
    text_variations?: unknown;
    pi_section_links?: Array<{ pi_section_id: number; page_reference?: string | null }>;
    paired_claim_ids?: number[];
  };
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) || null : null;
  const claim_text = typeof body.claim_text === "string" ? body.claim_text.trim() : "";
  const claim_type = typeof body.claim_type === "string" ? body.claim_type : "";
  if (!claim_text) { res.status(400).json({ error: "claim_text is required" }); return; }
  if (!CLAIM_TYPES.has(claim_type)) {
    res.status(400).json({ error: "invalid claim_type", allowed: [...CLAIM_TYPES] }); return;
  }
  const piLinks = Array.isArray(body.pi_section_links) ? body.pi_section_links : [];
  if (piLinks.length === 0) {
    res.status(400).json({ error: "at least one pi_section_link is required" }); return;
  }
  const pairedIds = Array.isArray(body.paired_claim_ids) ? body.paired_claim_ids.map(Number).filter(Number.isFinite) : [];
  const claimBrandId = body.brand_id ?? null;

  const piCheck = await validatePiSectionLinks(req, claimBrandId, piLinks);
  if (!piCheck.ok) { res.status(400).json({ error: piCheck.error }); return; }

  const pairCheck = await validatePairings(req, claim_type, claimBrandId, pairedIds);
  if (!pairCheck.ok) { res.status(400).json({ error: pairCheck.error }); return; }

  // Roadmap #25 / CMS-274: brand, molecule and indication scope is checked by
  // assertClaimScope inside createClaimDraft (400 via the catch below).
  const indicationId = body.indication_id == null ? null : Number(body.indication_id);
  const variationTexts = parseTextVariations(body.text_variations);

  let id: number;
  try {
    id = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      // One creation path, shared with AI harvesting (Roadmap #29): the claim
      // row, its PI links, its pairings and its variations all land together,
      // and nothing here can produce anything but a draft.
      return createClaimDraft(tdb, {
        name,
        claimText: claim_text,
        claimType: claim_type,
        brandId: body.brand_id ?? null,
        moleculeId: body.molecule_id ?? null,
        indicationId,
        piLinks,
        pairedClaimIds: pairedIds,
        textVariations: variationTexts,
      }, req.session.userId!);
    });
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }

  const claim = (await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]))!;
  const rel = await loadClaimRelations(req, id);
  const denorm = await loadClaimDenorm(req, id);
  res.status(201).json({ ...claim, ...denorm, ...rel });
});

// ---------------------------------------------------------------------------
// PUT /:id  — edit draft or under_review only
// ---------------------------------------------------------------------------
router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireWriteRole(req, res))) return;
  const existing = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  if (existing.approval_status !== "draft" && existing.approval_status !== "under_review") {
    res.status(409).json({ error: `Cannot edit claim in ${existing.approval_status} status` });
    return;
  }

  const body = (req.body ?? {}) as {
    name?: string | null;
    claim_text?: string; claim_type?: string;
    brand_id?: number | null; molecule_id?: number | null;
    indication_id?: number | null;
    text_variations?: unknown;
    pi_section_links?: Array<{ pi_section_id: number; page_reference?: string | null }>;
    paired_claim_ids?: number[];
  };
  const name = body.name === undefined
    ? existing.name
    : typeof body.name === "string" ? body.name.trim().slice(0, 120) || null : null;
  const claim_text = typeof body.claim_text === "string" ? body.claim_text.trim() : existing.claim_text;
  const claim_type = typeof body.claim_type === "string" ? body.claim_type : existing.claim_type;
  if (!claim_text) { res.status(400).json({ error: "claim_text is required" }); return; }
  if (!CLAIM_TYPES.has(claim_type)) {
    res.status(400).json({ error: "invalid claim_type" }); return;
  }
  const piLinks = Array.isArray(body.pi_section_links) ? body.pi_section_links : [];
  if (piLinks.length === 0) {
    res.status(400).json({ error: "at least one pi_section_link is required" }); return;
  }
  const pairedIds = Array.isArray(body.paired_claim_ids) ? body.paired_claim_ids.map(Number).filter(Number.isFinite) : [];
  const claimBrandId = body.brand_id ?? null;

  const piCheck = await validatePiSectionLinks(req, claimBrandId, piLinks);
  if (!piCheck.ok) { res.status(400).json({ error: piCheck.error }); return; }

  const pairCheck = await validatePairings(req, claim_type, claimBrandId, pairedIds);
  if (!pairCheck.ok) { res.status(400).json({ error: pairCheck.error }); return; }

  // Roadmap #25. Both fields are PATCH-style: an absent key leaves the stored
  // value alone, so a client that predates this feature (or a partial save
  // from the pairing picker) can never silently wipe a claim's variations or
  // unset its indication. `text_variations: []` is still an explicit clear.
  const indicationId = body.indication_id === undefined
    ? existing.indication_id
    : body.indication_id == null ? null : Number(body.indication_id);
  const moleculeId = body.molecule_id ?? null;
  try {
    // CMS-274: only the scope ids being set or changed are validated.
    await assertClaimScope(
      req.tenantDb!,
      { brandId: body.brand_id ?? null, moleculeId, indicationId },
      { brandId: existing.brand_id, moleculeId: existing.molecule_id, indicationId: existing.indication_id },
    );
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }

  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      await tdb.run(
        `UPDATE claims
            SET name = ?, claim_text = ?, claim_type = ?, brand_id = ?, molecule_id = ?,
                indication_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [name, claim_text, claim_type, body.brand_id ?? null, moleculeId, indicationId, id],
      );
      await writeClaimRelations(tdb, id, claim_type, piLinks, pairedIds);
      let variationsChanged = false;
      if (body.text_variations !== undefined) {
        const texts = async () => (await listClaimTextVariations(tdb, id)).map((v) => v.variant_text).join("\n");
        const before = await texts();
        await replaceClaimTextVariations(tdb, id, parseTextVariations(body.text_variations));
        variationsChanged = (await texts()) !== before;
      }
      // CMS-274 D274-2: localisations written against the old wording are stale.
      if (claim_text !== existing.claim_text || variationsChanged) {
        await flagClaimLocalizationsForSourceUpdate(
          tdb, id,
          claim_text !== existing.claim_text ? "Source claim text changed." : "Source claim text variations changed.",
        );
      }
    });
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }

  const claim = (await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]))!;
  const rel = await loadClaimRelations(req, id);
  const denorm = await loadClaimDenorm(req, id);
  res.json({ ...claim, ...denorm, ...rel });
});

// ---------------------------------------------------------------------------
// POST /:id/submit  — draft -> under_review
// ---------------------------------------------------------------------------
router.post("/:id/submit", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireWriteRole(req, res))) return;
  // The PI-link and efficacy-pairing gates live in submitClaimForReview so the
  // Harvest bulk path cannot drift from this one.
  const result = await submitClaimForReview(req.tenantDb!, id);
  if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }
  res.json({ ok: true, claim_id: id, approval_status: result.approval_status });
});

// ---------------------------------------------------------------------------
// Helper: shared approve/reject/withdraw password + role enforcement
// ---------------------------------------------------------------------------
async function preAuth(
  req: Request,
  res: Response,
  passwordRaw: unknown,
): Promise<{ ok: true } | { ok: false }> {
  if (!(await hasApproverRole(req))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" });
    return { ok: false };
  }
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  const outcome = await verifySessionPassword(
    db, req.session.id, req.session.userId!, req.tenantId!, password,
  );
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return { ok: false };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// POST /:id/approve  — under_review -> approved (+ expires_at = +24mo)
// ---------------------------------------------------------------------------
router.post("/:id/approve", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { password?: unknown; comment?: unknown; intent?: unknown };

  const claim = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }
  if (claim.approval_status !== "under_review") {
    res.status(409).json({ error: `Cannot approve claim in ${claim.approval_status} status` }); return;
  }

  const auth = await preAuth(req, res, body.password);
  if (!auth.ok) return;

  const actor = await getActor(req);
  if (!actor) { res.status(401).json({ error: "actor not found" }); return; }
  const now = new Date();
  const expires = addMonths(now, 24);

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    await tdb.run(
      `UPDATE claims
          SET approval_status = 'approved', approved_at = ?, approved_by = ?,
              expires_at = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND approval_status = 'under_review'`,
      [now.toISOString(), req.session.userId!, expires.toISOString(), id],
    );
    await tdb.run(
      `INSERT INTO claim_approvals
         (claim_id, approver_user_id, approver_name_snapshot, approver_email_snapshot,
          intent, comment, password_verified, ip_address, user_agent, acted_at)
       VALUES (?, ?, ?, ?, 'approve', ?, 1, ?, ?, ?)`,
      [
        id, req.session.userId!, actor.name, actor.email,
        typeof body.comment === "string" ? body.comment : null,
        req.ip ?? null, req.get("user-agent") ?? null, now.toISOString(),
      ],
    );
  });

  res.json({ ok: true, claim_id: id, approval_status: "approved", approved_at: now.toISOString(), expires_at: expires.toISOString() });
});

// ---------------------------------------------------------------------------
// POST /:id/reject  — under_review -> draft (comment required)
// ---------------------------------------------------------------------------
router.post("/:id/reject", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { password?: unknown; comment?: unknown };
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  if (!comment) { res.status(400).json({ error: "comment is required for reject" }); return; }

  const claim = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }
  if (claim.approval_status !== "under_review") {
    res.status(409).json({ error: `Cannot reject claim in ${claim.approval_status} status` }); return;
  }

  const auth = await preAuth(req, res, body.password);
  if (!auth.ok) return;

  const actor = await getActor(req);
  if (!actor) { res.status(401).json({ error: "actor not found" }); return; }
  const now = new Date();

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    await tdb.run(
      `UPDATE claims SET approval_status = 'draft', updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND approval_status = 'under_review'`,
      [id],
    );
    await tdb.run(
      `INSERT INTO claim_approvals
         (claim_id, approver_user_id, approver_name_snapshot, approver_email_snapshot,
          intent, comment, password_verified, ip_address, user_agent, acted_at)
       VALUES (?, ?, ?, ?, 'reject', ?, 1, ?, ?, ?)`,
      [
        id, req.session.userId!, actor.name, actor.email,
        comment, req.ip ?? null, req.get("user-agent") ?? null, now.toISOString(),
      ],
    );
  });

  res.json({ ok: true, claim_id: id, approval_status: "draft" });
});

// ---------------------------------------------------------------------------
// POST /:id/withdraw  — approved -> withdrawn (cascades documents.needs_re_review)
// ---------------------------------------------------------------------------
router.post("/:id/withdraw", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { password?: unknown; reason?: unknown };
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) { res.status(400).json({ error: "reason is required for withdraw" }); return; }

  const claim = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }
  if (claim.approval_status !== "approved") {
    res.status(409).json({ error: `Cannot withdraw claim in ${claim.approval_status} status` }); return;
  }

  const auth = await preAuth(req, res, body.password);
  if (!auth.ok) return;

  const actor = await getActor(req);
  if (!actor) { res.status(401).json({ error: "actor not found" }); return; }
  const now = new Date();
  const truncated = claim.claim_text.length > 80 ? claim.claim_text.slice(0, 80) + "…" : claim.claim_text;
  const reReviewReason = `Claim '${truncated}' was withdrawn: ${reason}`;

  const affectedDocs = await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    await tdb.run(
      `UPDATE claims
          SET approval_status = 'withdrawn', withdrawn_at = ?, withdrawn_by = ?,
              withdrawn_reason = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND approval_status = 'approved'`,
      [now.toISOString(), req.session.userId!, reason, id],
    );
    await flagClaimLocalizationsForSourceUpdate(tdb, id, `Source claim was withdrawn: ${reason}`);
    await tdb.run(
      `INSERT INTO claim_approvals
         (claim_id, approver_user_id, approver_name_snapshot, approver_email_snapshot,
          intent, comment, password_verified, ip_address, user_agent, acted_at)
       VALUES (?, ?, ?, ?, 'withdraw', ?, 1, ?, ?, ?)`,
      [
        id, req.session.userId!, actor.name, actor.email,
        reason, req.ip ?? null, req.get("user-agent") ?? null, now.toISOString(),
      ],
    );
    // Cascade: every doc currently linking this claim flips needs_re_review.
    const docs = await tdb.all<{ id: number; document_number: string; title: string }>(
      `SELECT d.id, d.document_number, d.title
         FROM documents d
         JOIN document_claims dc ON dc.document_id = d.id
        WHERE dc.claim_id = ?`,
      [id],
    );
    if (docs.length > 0) {
      const placeholders = docs.map(() => "?").join(",");
      await tdb.run(
        `UPDATE documents
            SET needs_re_review = 1, re_review_reason = ?
          WHERE id IN (${placeholders})`,
        [reReviewReason, ...docs.map((d) => d.id)],
      );
    }
    return docs;
  });

  // Step 15 — fire claim_withdrawn_cascade to each affected document's creator.
  setImmediate(() => {
    (async () => {
      for (const d of affectedDocs) {
        const docRow = await req.tenantDb!.get<{
          id: number; document_number: string; title: string; created_by: number | null;
          current_stage_name: string | null;
        }>(
          `SELECT d.id, d.document_number, d.title, d.created_by,
                  (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name
             FROM documents d WHERE d.id = ?`,
          [d.id],
        );
        if (!docRow || !docRow.created_by) continue;
        sendNotification({
          tenant_id: req.tenantId!,
          event_type: "claim_withdrawn_cascade",
          document_id: docRow.id,
          recipient_user_ids: [docRow.created_by],
          context: {
            document_number: docRow.document_number,
            document_title: docRow.title,
            current_stage: docRow.current_stage_name ?? undefined,
            claim_text: claim.claim_text,
            withdrawn_by: actor.name,
            withdrawn_reason: reason,
            document_url: buildDocumentUrl(docRow.id),
          },
        }).catch((err: unknown) => req.log?.error({ err: (err as Error).message }, "claim-withdraw notification dispatch failed"));
      }
    })().catch((e: unknown) => {
      req.log?.error({ err: (e as Error).message }, "claim_withdrawn_cascade dispatch failed");
    });
  });

  res.json({ ok: true, claim_id: id, approval_status: "withdrawn", affected_documents: affectedDocs });
});

// ---------------------------------------------------------------------------
// GET /  — list with filters + denorm + counts
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const where: string[] = [];
  const params: unknown[] = [];
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const claim_type = typeof req.query.claim_type === "string" ? req.query.claim_type : "";
  const brand_id = typeof req.query.brand_id === "string" ? Number(req.query.brand_id) : NaN;
  const molecule_id = typeof req.query.molecule_id === "string" ? Number(req.query.molecule_id) : NaN;
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

  if (status) { where.push("c.approval_status = ?"); params.push(status); }
  if (claim_type) { where.push("c.claim_type = ?"); params.push(claim_type); }
  if (Number.isFinite(brand_id)) { where.push("c.brand_id = ?"); params.push(brand_id); }
  if (Number.isFinite(molecule_id)) { where.push("c.molecule_id = ?"); params.push(molecule_id); }
  if (search) { where.push("(c.claim_text ILIKE ? OR c.name ILIKE ?)"); params.push(`%${search}%`, `%${search}%`); }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  // CMS-163 — server-side pagination + sort, mirroring GET /api/documents:
  // callers that pass page/per_page get the paginated envelope
  // { claims, total, page, per_page }; callers that pass neither (the claim
  // pairing picker, the document-creation claims picker) keep getting the
  // bare array of every matching claim.
  const paginated = req.query.page !== undefined || req.query.per_page !== undefined;
  const PER_PAGE_OPTIONS = [25, 50, 100, 200];
  const perPageRaw = Number(req.query.per_page);
  const perPage = PER_PAGE_OPTIONS.includes(perPageRaw) ? perPageRaw : 25;
  const pageRaw = Number(req.query.page);
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const offset = (page - 1) * perPage;

  // Sort must be applied in SQL: ordering only the current page would be
  // wrong. usage/pi_links sort on the SELECT-list subquery aliases below.
  // `c.id` breaks ties so paging is stable when the sort key repeats.
  const SORTABLE: Record<string, string> = {
    approved_at: "c.approved_at",
    expires_at: "c.expires_at",
    claim_text: "c.claim_text",
    claim_type: "c.claim_type",
    status: "c.approval_status",
    brand_name: "brand_name",
    usage: "document_usage_count",
    pi_links: "pi_link_count",
  };
  const sortCol = SORTABLE[String(req.query.sort ?? "")] ?? "c.created_at";
  const sortDir = String(req.query.dir ?? "").toLowerCase() === "asc" ? "ASC" : "DESC";

  let total: number | undefined;
  if (paginated) {
    const countRow = await req.tenantDb!.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM claims c ${whereSql}`,
      params,
    );
    total = Number(countRow?.n ?? 0);
  }

  // LIMIT/OFFSET are inlined as integers because the tenantDb SQL parser
  // rejects parameterised LIMIT; both are validated numbers above.
  const rows = await req.tenantDb!.all<ClaimRow & {
    brand_name: string | null; molecule_name: string | null;
    pi_link_count: number; pairing_count: number; document_usage_count: number;
    approved_by_name: string | null;
  }>(
    `SELECT c.*,
            (SELECT name FROM brands b WHERE b.id = c.brand_id) AS brand_name,
            (SELECT inn_name FROM molecules m WHERE m.id = c.molecule_id) AS molecule_name,
            (SELECT COUNT(*) FROM claim_pi_sections cps WHERE cps.claim_id = c.id AND cps.document_id IS NULL) AS pi_link_count,
            (SELECT COUNT(*) FROM claim_pairings cp
              WHERE cp.efficacy_claim_id = c.id OR cp.safety_claim_id = c.id) AS pairing_count,
            (SELECT COUNT(*) FROM document_claims dc WHERE dc.claim_id = c.id) AS document_usage_count,
            (SELECT approver_name_snapshot FROM claim_approvals ca
              WHERE ca.claim_id = c.id AND ca.intent = 'approve'
              ORDER BY ca.acted_at DESC LIMIT 1) AS approved_by_name
       FROM claims c
       ${whereSql}
       ORDER BY ${sortCol} ${sortDir}, c.id DESC
       ${paginated ? `LIMIT ${perPage} OFFSET ${offset}` : ""}`,
    params,
  );
  res.json(paginated ? { claims: rows, total, page, per_page: perPage } : rows);
});

// ---------------------------------------------------------------------------
// GET /:id  — single claim with relations + history + usage
// ---------------------------------------------------------------------------
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const claim = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }

  const denorm = await loadClaimDenorm(req, id);
  const rel = await loadClaimRelations(req, id);

  const history = await req.tenantDb!.all(
    `SELECT id, approver_user_id, approver_name_snapshot, approver_email_snapshot,
            intent, comment, password_verified, ip_address, user_agent, acted_at
       FROM claim_approvals
      WHERE claim_id = ?
      ORDER BY acted_at DESC`,
    [id],
  );

  const usage = await req.tenantDb!.all(
    `SELECT d.id, d.document_number, d.title, d.current_stage_id,
            (SELECT name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name,
            dc.added_at,
            (SELECT name FROM users u WHERE u.id = dc.added_by) AS added_by_name
       FROM document_claims dc
       JOIN documents d ON d.id = dc.document_id
      WHERE dc.claim_id = ?
      ORDER BY dc.added_at DESC`,
    [id],
  );

  res.json({ ...claim, ...denorm, ...rel, history, usage });
});

// ---------------------------------------------------------------------------
// PUT /:id/references — replace the claim's reference-material list.
// References may be managed on claims in ANY status, including approved.
// Write gate: Medical Reviewer or Tenant Admin.
// ---------------------------------------------------------------------------
router.put("/:id/references", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await hasApproverRole(req))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" }); return;
  }
  const claim = await req.tenantDb!.get<ClaimRow>("SELECT * FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as { references?: unknown };
  if (!Array.isArray(body.references)) {
    res.status(400).json({ error: "references array is required" }); return;
  }
  if (body.references.length > 50) {
    res.status(400).json({ error: "too many references (max 50)" }); return;
  }

  type RefIn = { ref_type: "document" | "pi_section"; ref_document_id: number | null; ref_pi_section_id: number | null; version_label: string | null };
  const parsed: RefIn[] = [];
  for (const raw of body.references) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const refType = r.ref_type === "document" || r.ref_type === "pi_section" ? r.ref_type : null;
    if (!refType) { res.status(400).json({ error: "each reference needs ref_type 'document' or 'pi_section'" }); return; }
    const docId = refType === "document" ? Number(r.ref_document_id) : NaN;
    const secId = refType === "pi_section" ? Number(r.ref_pi_section_id) : NaN;
    if (refType === "document" && !Number.isFinite(docId)) {
      res.status(400).json({ error: "document reference needs ref_document_id" }); return;
    }
    if (refType === "pi_section" && !Number.isFinite(secId)) {
      res.status(400).json({ error: "pi_section reference needs ref_pi_section_id" }); return;
    }
    const label = typeof r.version_label === "string" ? r.version_label.trim().slice(0, 60) || null : null;
    parsed.push({
      ref_type: refType,
      ref_document_id: refType === "document" ? docId : null,
      ref_pi_section_id: refType === "pi_section" ? secId : null,
      version_label: label,
    });
  }

  // Validate doc / pi_section ids exist in this tenant.
  const docIds = [...new Set(parsed.filter((p) => p.ref_type === "document").map((p) => p.ref_document_id!))];
  if (docIds.length > 0) {
    const found = await req.tenantDb!.all<{ id: number }>(
      `SELECT id FROM documents WHERE id IN (${docIds.map(() => "?").join(",")})`, docIds,
    );
    if (found.length !== docIds.length) {
      res.status(400).json({ error: "one or more ref_document_id not found" }); return;
    }
  }
  const secIds = [...new Set(parsed.filter((p) => p.ref_type === "pi_section").map((p) => p.ref_pi_section_id!))];
  if (secIds.length > 0) {
    const found = await req.tenantDb!.all<{ id: number }>(
      `SELECT id FROM pi_sections WHERE id IN (${secIds.map(() => "?").join(",")})`, secIds,
    );
    if (found.length !== secIds.length) {
      res.status(400).json({ error: "one or more ref_pi_section_id not found" }); return;
    }
  }

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    await tdb.run("DELETE FROM claim_references WHERE claim_id = ?", [id]);
    for (let i = 0; i < parsed.length; i++) {
      const p = parsed[i];
      await tdb.run(
        `INSERT INTO claim_references (claim_id, ref_type, ref_document_id, ref_pi_section_id, version_label, sort_order)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, p.ref_type, p.ref_document_id, p.ref_pi_section_id, p.version_label, i],
      );
    }
  });

  res.json({ ok: true, claim_id: id, references: await loadClaimReferences(req.tenantDb!, id) });
});

// ---------------------------------------------------------------------------
// Claim localizations (Roadmap #25, migration 071)
//
// A localized claim version carries its OWN approval lifecycle, independent of
// the source claim's: approved in the US does not mean approved in Brazil.
// These routes therefore mirror the claim lifecycle routes above rather than
// deriving anything from the parent claim's status — including the re-auth
// requirement, because approving a claim for a market is the same regulatory
// act whichever language it is written in.
//
// Read routes follow the same deliberate exception the rest of this file makes
// (any authenticated tenant user), since the document authoring flow needs to
// show which markets a claim is cleared for.
// ---------------------------------------------------------------------------

/** Resolve :id/:locId and confirm the localization really belongs to that
 *  claim — without this a caller could address any localization id through any
 *  claim's URL, which would read as authorized but isn't. */
async function loadLocalizationFor(
  req: Request,
  res: Response,
): Promise<{ claimId: number; locId: number } | null> {
  const claimId = Number(req.params.id);
  const locId = Number(req.params.locId);
  if (!Number.isFinite(claimId) || !Number.isFinite(locId)) {
    res.status(400).json({ error: "invalid_id" }); return null;
  }
  const row = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM claim_localizations WHERE id = ? AND claim_id = ?",
    [locId, claimId],
  );
  if (!row) { res.status(404).json({ error: "not_found" }); return null; }
  return { claimId, locId };
}

router.get("/:id/localizations", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const claim = await req.tenantDb!.get<{ id: number }>("SELECT id FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ claim_id: id, localizations: await listClaimLocalizations(req.tenantDb!, id) });
});

router.post("/:id/localizations", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireWriteRole(req, res))) return;
  const claim =await req.tenantDb!.get<{ id: number }>("SELECT id FROM claims WHERE id = ?", [id]);
  if (!claim) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as {
    target_language_code?: unknown; target_language_label?: unknown;
    target_country_code?: unknown; localized_text?: unknown;
  };
  try {
    const locId = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      return createClaimLocalization(tdb, id, {
        targetLanguageCode: String(body.target_language_code ?? ""),
        targetLanguageLabel: String(body.target_language_label ?? ""),
        targetCountryCode: String(body.target_country_code ?? ""),
        localizedText: String(body.localized_text ?? ""),
      }, req.session.userId!);
    });
    const created = await req.tenantDb!.get(
      "SELECT * FROM claim_localizations WHERE id = ?", [locId],
    );
    res.status(201).json(created);
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }
});

router.put("/:id/localizations/:locId", async (req: Request, res: Response) => {
  const ids = await loadLocalizationFor(req, res);
  if (!ids) return;
  if (!(await requireWriteRole(req, res))) return;
  const body = (req.body ?? {}) as { localized_text?: unknown };
  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      await updateClaimLocalizationText(tdb, ids.locId, String(body.localized_text ?? ""));
    });
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) { res.status(400).json({ error: e.message }); return; }
    throw e;
  }
  res.json(await req.tenantDb!.get("SELECT * FROM claim_localizations WHERE id = ?", [ids.locId]));
});

/** submit needs the library write role (CMS-274), exactly as POST /:id/submit
 *  does for claims; it does not need the password re-entry approve does. */
router.post("/:id/localizations/:locId/submit", async (req: Request, res: Response) => {
  const ids = await loadLocalizationFor(req, res);
  if (!ids) return;
  if (!(await requireWriteRole(req, res))) return;
  await runLocalizationTransition(req, res, ids.locId, "under_review");
});

router.post("/:id/localizations/:locId/approve", async (req: Request, res: Response) => {
  const ids = await loadLocalizationFor(req, res);
  if (!ids) return;
  const auth = await preAuth(req, res, (req.body ?? {}).password);
  if (!auth.ok) return;
  await runLocalizationTransition(req, res, ids.locId, "approved");
});

router.post("/:id/localizations/:locId/reject", async (req: Request, res: Response) => {
  const ids = await loadLocalizationFor(req, res);
  if (!ids) return;
  const auth = await preAuth(req, res, (req.body ?? {}).password);
  if (!auth.ok) return;
  await runLocalizationTransition(req, res, ids.locId, "draft");
});

router.post("/:id/localizations/:locId/withdraw", async (req: Request, res: Response) => {
  const ids = await loadLocalizationFor(req, res);
  if (!ids) return;
  const body = (req.body ?? {}) as { password?: unknown; reason?: unknown };
  const auth = await preAuth(req, res, body.password);
  if (!auth.ok) return;
  await runLocalizationTransition(req, res, ids.locId, "withdrawn", String(body.reason ?? ""));
});

async function runLocalizationTransition(
  req: Request,
  res: Response,
  locId: number,
  to: ClaimLocalizationStatus,
  reason?: string,
): Promise<void> {
  try {
    const updated = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      return transitionClaimLocalization(tdb, locId, to, req.session.userId!, reason);
    });
    res.json(updated);
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) {
      // An illegal move is a state conflict, not bad input — same 409 the
      // claim lifecycle routes return for "Cannot approve claim in X status".
      const conflict = /^Cannot /.test(e.message);
      res.status(conflict ? 409 : 400).json({ error: e.message });
      return;
    }
    throw e;
  }
}

export default router;
