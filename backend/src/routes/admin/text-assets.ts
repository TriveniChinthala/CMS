import { Router, type IRouter, type Request, type Response } from "express";
import { db, withTransaction } from "../../db/pg/index";
import { getTenantDb } from "../../db/pg/tenantDb";
import { verifySessionPassword } from "../../services/passwordVerification.js";
import {
  canModifyDocumentClaims,
  getUserRoleIds,
  isDocumentLocked,
  isViewOnlyRole,
  type DocumentRow,
} from "../../services/document.js";
import { hasClaimsLibraryWriteRole } from "../../services/claimLibrary.js";
import { writeAudit } from "../../services/audit.js";
import {
  ModularContentError,
  listDocumentsAffectedByModule,
  pushToAssemblies,
} from "../../services/modularContent.js";
import {
  DEFAULT_MODULE_SIGNATURE_MEANING,
  applyModuleApprovalCeremony,
  chainModuleEsignature,
  getModuleApprovalSettings,
  type CaptureModuleSignatureInput,
  type ModuleApprovalCeremonyResult,
} from "../../services/moduleApproval.js";
import {
  TEXT_ASSET_TYPES,
  TextAssetConflictError,
  TextAssetValidationError,
  createNewVersion,
  createTextAsset,
  createTextAssetLocalization,
  deleteTextAsset,
  deleteTextAssetLocalization,
  getTextAsset,
  getVersionHistory,
  listApprovedLocalizationsForCountry,
  listTextAssetLocalizations,
  listTextAssetUsages,
  listTextAssets,
  recordTextAssetUsage,
  transitionTextAsset,
  transitionTextAssetLocalization,
  updateTextAsset,
  updateTextAssetLocalization,
  type TextAssetStatus,
} from "../../services/textAssets.js";

// ---------------------------------------------------------------------------
// Reusable Text Assets (Roadmap #27)
//
// Route shape mirrors routes/admin/claims.ts deliberately — same lifecycle
// endpoints under the same names, same authorization split, same
// re-authentication on the deciding transitions. Two approvable libraries that
// behaved differently would be a usability defect and, in a regulated system,
// a training one.
//
// Authorization, matching claims.ts's documented exception to the otherwise
// tenant-admin-only /api/admin/* surface:
//   * READ routes are open to any authenticated tenant user, because the
//     design editor's text-asset picker needs them for non-admin authors.
//   * WRITE routes require Medical Reviewer OR Tenant Admin, enforced
//     per-route rather than by a router.use gate.
//   * approve / reject / withdraw additionally require password re-entry via
//     the shared verifySessionPassword — same rate-limit bucket, no oracle.
// ---------------------------------------------------------------------------

const router: IRouter = Router();

/** The same library-write roles the Claims Library uses, through the one
 *  shared check — the two libraries must not drift apart on who may write. */
async function hasApproverRole(req: Request): Promise<boolean> {
  return hasClaimsLibraryWriteRole(req.tenantDb!, req.session.userId!);
}

/** Shared approve/reject/withdraw role + password enforcement. Identical to
 *  claims.ts's preAuth, including returning the verifier's own status code. */
async function preAuth(
  req: Request,
  res: Response,
  passwordRaw: unknown,
): Promise<boolean> {
  if (!(await hasApproverRole(req))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" });
    return false;
  }
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  const outcome = await verifySessionPassword(
    db, req.session.id, req.session.userId!, req.tenantId!, password,
  );
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return false;
  }
  return true;
}

/** Authoring gate for create / edit / submit / delete: not view-only, and
 *  holding one of the approver roles (the Claims Library uses the same pair
 *  for its writes). */
async function canWrite(req: Request, res: Response): Promise<boolean> {
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (await isViewOnlyRole(req.tenantDb!, roleIds)) {
    res.status(403).json({ error: "view_only_role" });
    return false;
  }
  if (!(await hasApproverRole(req))) {
    res.status(403).json({ error: "user lacks Medical Reviewer or Tenant Admin role" });
    return false;
  }
  return true;
}

/** Map a service error onto the same status codes claims.ts uses: a bad value
 *  is 400, an illegal state change is 409. */
function sendServiceError(res: Response, e: unknown): boolean {
  if (e instanceof TextAssetConflictError) {
    res.status(409).json({ error: e.message });
    return true;
  }
  if (e instanceof TextAssetValidationError) {
    const notFound = /not found\.$/.test(e.message);
    res.status(notFound ? 404 : 400).json({ error: e.message });
    return true;
  }
  // push-to-assemblies reaches into services/modularContent.ts, so its error
  // class has to land on a status here too. Same mapping the assembly router
  // uses, so the refusal for "that version is not approved" reads the same
  // whichever surface provoked it.
  if (e instanceof ModularContentError) {
    const status =
      e.code === "document_not_found" || e.code === "module_not_found" ? 404
        : e.code === "too_many_modules" ? 409
          : 400;
    res.status(status).json({ error: e.message, code: e.code });
    return true;
  }
  return false;
}

function idOf(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  return id;
}

// ---------------------------------------------------------------------------
// Reads — open to any authenticated tenant user
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  const brandIdRaw = Number(req.query.brand_id);
  const assets = await listTextAssets(req.tenantDb!, {
    status: typeof req.query.status === "string" ? req.query.status : undefined,
    assetType: typeof req.query.asset_type === "string" ? req.query.asset_type : undefined,
    brandId: Number.isFinite(brandIdRaw) ? brandIdRaw : null,
    search: typeof req.query.search === "string" ? req.query.search.trim() || undefined : undefined,
  });
  res.json(assets);
});

router.get("/types", (_req: Request, res: Response) => {
  res.json({ asset_types: TEXT_ASSET_TYPES });
});

/**
 * Whether THIS tenant requires the optional approval ceremony (migration 096).
 *
 * The approve dialog asks before it renders, so that a tenant which has not
 * opted in never sees a signature-meaning field — the point of the switches is
 * that the flow is unchanged for them. The default meaning is returned with it
 * so the UI displays exactly the sentence the server will store rather than its
 * own copy of it, which would be free to drift.
 */
router.get("/approval-settings", async (req: Request, res: Response) => {
  const settings = await getModuleApprovalSettings(req.tenantDb!);
  res.json({
    module_esignature_required: settings.esignatureRequired,
    module_approval_code_required: settings.approvalCodeRequired,
    default_signature_meaning: DEFAULT_MODULE_SIGNATURE_MEANING,
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const asset = await getTextAsset(req.tenantDb!, id);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ ...asset, usages: await listTextAssetUsages(req.tenantDb!, id) });
});

router.get("/:id/usages", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const asset = await getTextAsset(req.tenantDb!, id);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ text_asset_id: id, usages: await listTextAssetUsages(req.tenantDb!, id) });
});

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

router.post("/", async (req: Request, res: Response) => {
  if (!(await canWrite(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const id = await withTransaction(async (tx) =>
      createTextAsset(getTenantDb(tx, req.tenantId!), {
        name: String(body.name ?? ""),
        assetType: String(body.asset_type ?? ""),
        content: String(body.content ?? ""),
        brandId: body.brand_id == null ? null : Number(body.brand_id),
        moleculeId: body.molecule_id == null ? null : Number(body.molecule_id),
        // Roadmap #97 — required for `image` / `claim_block`, refused for the
        // four plain-copy types. Validated in services/textAssets.ts, which
        // throws the same error classes sendServiceError already maps.
        modulePayload: body.module_payload,
      }, req.session.userId!),
    );
    res.status(201).json(await getTextAsset(req.tenantDb!, id));
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await canWrite(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    await withTransaction(async (tx) =>
      updateTextAsset(getTenantDb(tx, req.tenantId!), id, {
        ...(body.name === undefined ? {} : { name: String(body.name) }),
        ...(body.asset_type === undefined ? {} : { assetType: String(body.asset_type) }),
        ...(body.content === undefined ? {} : { content: String(body.content) }),
        ...(body.brand_id === undefined ? {} : { brandId: body.brand_id == null ? null : Number(body.brand_id) }),
        ...(body.molecule_id === undefined ? {} : { moleculeId: body.molecule_id == null ? null : Number(body.molecule_id) }),
        ...(body.module_payload === undefined ? {} : { modulePayload: body.module_payload }),
      }),
    );
    res.json(await getTextAsset(req.tenantDb!, id));
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await canWrite(req, res))) return;
  try {
    await withTransaction(async (tx) => deleteTextAsset(getTenantDb(tx, req.tenantId!), id));
    res.json({ ok: true });
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// Versioning (migration 094)
// ---------------------------------------------------------------------------

/** Every version of this module's family, oldest first. A READ, so open to any
 *  authenticated tenant user like the other reads above — the picker and the
 *  document view both need to show which version a document carries. */
router.get("/:id/versions", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  try {
    res.json({ versions: await getVersionHistory(req.tenantDb!, id) });
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

/**
 * Mint the next version. The new row is a DRAFT, so this is authoring, and it
 * takes the authoring gate (`canWrite`) rather than the deciding one — no
 * password. Nothing is approved here and no document changes; the password
 * comes later, on the new version's own approval.
 */
router.post("/:id/new-version", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await canWrite(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const newId = await withTransaction(async (tx) =>
      createNewVersion(getTenantDb(tx, req.tenantId!), id, req.session.userId!, {
        ...(body.content === undefined ? {} : { content: String(body.content) }),
        ...(body.module_payload === undefined ? {} : { modulePayload: body.module_payload }),
        ...(body.version_notes === undefined
          ? {} : { versionNotes: body.version_notes == null ? null : String(body.version_notes) }),
      }),
    );
    const created = await getTextAsset(req.tenantDb!, newId);
    await writeAudit(db, {
      ...auditCtx(req),
      action: "module_version_created",
      targetType: "text_asset",
      targetId: newId,
      entityType: "text_asset",
      entityId: newId,
      entityLabel: created?.name ?? null,
      after: {
        text_asset_id: newId,
        version: created?.version ?? null,
        supersedes_text_asset_id: id,
        version_notes: created?.version_notes ?? null,
      },
    });
    res.status(201).json(created);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

/**
 * Move documents assembled from :id onto `target_version_id`.
 *
 * TWO GATES, and both are load-bearing:
 *
 *   1. The LIBRARY gate (`preAuth`) — role plus password re-entry. This
 *      rewrites the content of documents in bulk, which is a heavier act than
 *      approving a single module, so it takes at least the same ceremony as
 *      the deciding transitions rather than the lighter authoring one.
 *
 *   2. The DOCUMENT gate, per document. `canModifyDocumentClaims` is the same
 *      check routes/document-modules.ts applies to every composition write,
 *      and it is what makes an approved document's composition unrewritable
 *      without a minor amendment. Holding a library role does not grant the
 *      right to edit somebody else's locked material, so documents that fail
 *      it are left alone and reported back as `skipped` — never silently
 *      dropped, because "4 of these 7 documents still carry the old copy" is a
 *      fact the pusher has to be told.
 */
router.post("/:id/push-to-assemblies", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!(await preAuth(req, res, body.password))) return;

  const targetVersionId = Number(body.target_version_id);
  if (!Number.isInteger(targetVersionId) || targetVersionId <= 0) {
    res.status(400).json({ error: "target_version_id is required" });
    return;
  }

  try {
    // Resolve the permitted set with the DOCUMENT's own gate before touching
    // anything. See PushToAssembliesOptions in services/modularContent.ts for
    // why the service refuses to make this decision itself.
    const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
    const affected = await listDocumentsAffectedByModule(req.tenantDb!, id);
    const permitted: number[] = [];
    for (const a of affected) {
      const doc = await req.tenantDb!.get<DocumentRow>(
        "SELECT * FROM documents WHERE id = ?", [a.document_id],
      );
      if (!doc) continue;
      if (await canModifyDocumentClaims(req.tenantDb!, doc, req.session.userId!, roleIds)) {
        permitted.push(Number(a.document_id));
      }
    }

    const result = await pushToAssemblies(
      db, req.tenantId!, id, targetVersionId, req.session.userId!,
      { documentIds: permitted },
    );
    res.json(result);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// Localization (migration 095)
//
// Route shape mirrors this router's own module routes rather than inventing a
// second convention: reads open to any authenticated tenant user (the picker
// needs them), authoring behind `canWrite`, and the two DECIDING transitions —
// approve and withdraw — behind `preAuth`'s role check plus password re-entry.
// A localization is separately approved copy for a market, so approving one is
// an approval act and takes the same ceremony as approving the source.
// ---------------------------------------------------------------------------

function locIdOf(req: Request, res: Response): number | null {
  const id = Number(req.params.locId);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  return id;
}

/**
 * Every APPROVED localization for one market, across the whole library.
 *
 * The module picker's read. It is one call rather than one per module because
 * the picker is already listing modules and only needs to know which of them
 * have market-approved copy — N+1 requests to answer "is there a Brazilian
 * version of this?" would make opening the picker quadratic in library size.
 *
 * Two segments, so it cannot be swallowed by the single-segment `/:id` route
 * above regardless of registration order.
 */
router.get("/localizations/by-country", async (req: Request, res: Response) => {
  const country = typeof req.query.country === "string" ? req.query.country : "";
  if (!country.trim()) {
    res.status(400).json({ error: "country is required" });
    return;
  }
  res.json({
    country: country.trim().toUpperCase(),
    localizations: await listApprovedLocalizationsForCountry(req.tenantDb!, country),
  });
});

router.get("/:id/localizations", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const asset = await getTextAsset(req.tenantDb!, id);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  res.json({
    text_asset_id: id,
    localizations: await listTextAssetLocalizations(req.tenantDb!, id),
  });
});

router.post("/:id/localizations", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await canWrite(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const locId = await withTransaction(async (tx) =>
      createTextAssetLocalization(getTenantDb(tx, req.tenantId!), id, {
        targetLanguageCode: String(body.target_language_code ?? ""),
        targetLanguageLabel: String(body.target_language_label ?? ""),
        targetCountryCode: String(body.target_country_code ?? ""),
        localizedName: String(body.localized_name ?? ""),
        localizedContent: String(body.localized_content ?? ""),
        localizedPayload: body.localized_payload,
      }, req.session.userId!),
    );
    const localizations = await listTextAssetLocalizations(req.tenantDb!, id);
    res.status(201).json(localizations.find((l) => l.id === locId) ?? null);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

router.patch("/:id/localizations/:locId", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  if (!(await canWrite(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    await withTransaction(async (tx) =>
      updateTextAssetLocalization(getTenantDb(tx, req.tenantId!), locId, {
        ...(body.localized_name === undefined ? {} : { localizedName: String(body.localized_name) }),
        ...(body.localized_content === undefined
          ? {} : { localizedContent: String(body.localized_content) }),
        ...(body.localized_payload === undefined
          ? {} : { localizedPayload: body.localized_payload }),
      }),
    );
    const localizations = await listTextAssetLocalizations(req.tenantDb!, id);
    res.json(localizations.find((l) => l.id === locId) ?? null);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

router.delete("/:id/localizations/:locId", async (req: Request, res: Response) => {
  if (idOf(req, res) === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  if (!(await canWrite(req, res))) return;
  try {
    await withTransaction(async (tx) =>
      deleteTextAssetLocalization(getTenantDb(tx, req.tenantId!), locId));
    res.json({ ok: true });
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

async function runLocalizationTransition(
  req: Request,
  res: Response,
  locId: number,
  to: TextAssetStatus,
  reason?: string,
): Promise<void> {
  try {
    const updated = await withTransaction(async (tx) =>
      transitionTextAssetLocalization(
        getTenantDb(tx, req.tenantId!), locId, to, req.session.userId!, reason,
      ),
    );
    await writeAudit(db, {
      ...auditCtx(req),
      action: to === "approved" ? "module_localization_approved"
        : to === "withdrawn" ? "module_localization_withdrawn"
          : to === "draft" ? "module_localization_returned_to_draft"
            : "module_localization_submitted",
      targetType: "text_asset_localization",
      targetId: locId,
      entityType: "text_asset_localization",
      entityId: locId,
      entityLabel: updated.localized_name,
      reason: (reason ?? "").trim() || null,
      after: {
        approval_status: updated.approval_status,
        source_asset_id: updated.source_asset_id,
        target_language_code: updated.target_language_code,
        target_country_code: updated.target_country_code,
      },
    });
    res.json(updated);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
}

/** The author hands their own translation over. No password — matching the
 *  source module's own submit, which is not a decision about content. */
router.post("/:id/localizations/:locId/submit", async (req: Request, res: Response) => {
  if (idOf(req, res) === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  if (!(await canWrite(req, res))) return;
  await runLocalizationTransition(req, res, locId, "under_review");
});

router.post("/:id/localizations/:locId/approve", async (req: Request, res: Response) => {
  if (idOf(req, res) === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  if (!(await preAuth(req, res, (req.body ?? {}).password))) return;
  await runLocalizationTransition(req, res, locId, "approved");
});

router.post("/:id/localizations/:locId/reject", async (req: Request, res: Response) => {
  if (idOf(req, res) === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  if (!(await preAuth(req, res, (req.body ?? {}).password))) return;
  await runLocalizationTransition(req, res, locId, "draft");
});

router.post("/:id/localizations/:locId/withdraw", async (req: Request, res: Response) => {
  if (idOf(req, res) === null) return;
  const locId = locIdOf(req, res);
  if (locId === null) return;
  const body = (req.body ?? {}) as { password?: unknown; reason?: unknown };
  if (!(await preAuth(req, res, body.password))) return;
  await runLocalizationTransition(req, res, locId, "withdrawn", String(body.reason ?? ""));
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Shared audit context, identical in shape to routes/document-modules.ts's.
 * `module: "content"` puts a module decision in the same audit stream as the
 * assembly decisions that consume it, which is where a reviewer looks.
 */
function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "content",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/**
 * The audit `action` for each deciding transition.
 *
 * `under_review -> draft` is REJECTION. It is not a fourth status and never was
 * — TRANSITIONS in services/textAssets.ts sends a rejected module back to
 * 'draft' so its author can edit it, exactly as the Claims Library does. The
 * action is named `module_returned_to_draft` rather than `module_rejected`
 * because that is what the row records: a status change to draft. "Rejected" is
 * the reviewer's word for it and lives in the UI; the audit log should say what
 * happened to the data, so that a reader who does not know this lifecycle can
 * still reconstruct it.
 *
 * 'under_review' (submit) is deliberately absent: it is the author handing over
 * their own draft, requires no approver role and no re-authentication, and is
 * not a decision about the content. The three here are the transitions that
 * require a password, which is the same line routes/admin/claims.ts draws.
 */
const TRANSITION_AUDIT_ACTIONS: Partial<Record<TextAssetStatus, string>> = {
  approved: "module_approved",
  draft: "module_returned_to_draft",
  withdrawn: "module_withdrawn",
};

interface TransitionExtras {
  /** Signature meaning + intent, used only when the tenant requires one. */
  ceremony?: CaptureModuleSignatureInput;
}

async function runTransition(
  req: Request,
  res: Response,
  id: number,
  to: TextAssetStatus,
  reason?: string,
  extras: TransitionExtras = {},
): Promise<void> {
  try {
    const before = await getTextAsset(req.tenantDb!, id);
    let ceremony: ModuleApprovalCeremonyResult = { esignatureId: null, approvalCode: null };

    const updated = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      const asset = await transitionTextAsset(tdb, id, to, req.session.userId!, reason);

      // OPTIONAL AND TENANT-GATED (migration 096). With both switches off —
      // which is every tenant that has not deliberately opted in — this reads
      // two integers and returns, so the approve flow is exactly the one that
      // shipped before. In the SAME transaction as the transition, because a
      // module recorded as approved without the signature its tenant requires
      // is precisely the state the switch exists to prevent.
      if (to === "approved") {
        ceremony = await applyModuleApprovalCeremony(
          tdb, asset, req.session.userId!, extras.ceremony ?? {},
        );
      }
      return asset;
    });

    // AFTER the commit: chainRow takes a per-table advisory lock and reads the
    // previous row's hash, so doing it inside the transaction above would
    // serialise every concurrent module approval in the tenant behind this one.
    if (ceremony.esignatureId !== null) {
      await chainModuleEsignature(db, ceremony.esignatureId);
    }

    const action = TRANSITION_AUDIT_ACTIONS[to];
    if (action) {
      // AFTER the transaction commits, not inside it — the same ordering
      // routes/document-modules.ts uses for document_modules_assembled. An
      // audit row for a decision that was then rolled back would be worse than
      // none, because it would read as having happened.
      const brand = updated.brand_id == null ? null : await req.tenantDb!.get<{ name: string }>(
        "SELECT name FROM brands WHERE id = ?", [updated.brand_id],
      );
      await writeAudit(db, {
        ...auditCtx(req),
        action,
        targetType: "text_asset",
        targetId: id,
        entityType: "text_asset",
        entityId: id,
        entityLabel: updated.name,
        reason: (reason ?? "").trim() || null,
        before: { approval_status: before?.approval_status ?? null },
        after: {
          approval_status: updated.approval_status,
          module_name: updated.name,
          module_type: updated.asset_type,
          brand_id: updated.brand_id,
          brand_name: brand?.name ?? null,
          // NULL for every tenant that has not opted in (migration 096), which
          // is what an audit reader should see: the ceremony did not happen
          // because this tenant does not require it.
          esignature_id: ceremony.esignatureId,
          approval_code: ceremony.approvalCode,
        },
      });

      // A WITHDRAWAL IS NOT ONLY A LIBRARY EVENT. Every document currently
      // assembled from this module keeps rendering it — services/
      // modularContent.ts flags rather than removes, and deliberately so — and
      // each of those documents is now carrying copy that is no longer
      // approved. One audit row against the library would leave that fact
      // discoverable only by someone who already knew to go looking, so the
      // affected documents get their own entries, against the DOCUMENT, where
      // a document's own audit trail will show them.
      //
      // listDocumentsAffectedByModule is the existing answer to exactly this
      // question ("this module was just withdrawn; which documents carry
      // it?"), so it is reused rather than re-queried here.
      if (to === "withdrawn") {
        const affected = await listDocumentsAffectedByModule(req.tenantDb!, id);
        for (const d of affected) {
          await writeAudit(db, {
            ...auditCtx(req),
            action: "module_withdrawn_from_assembly",
            targetType: "document",
            targetId: d.document_id,
            entityType: "document",
            entityId: d.document_id,
            entityLabel: d.title,
            reason: (reason ?? "").trim() || null,
            after: {
              text_asset_id: id,
              module_name: updated.name,
              module_type: updated.asset_type,
              document_id: d.document_id,
              document_number: d.document_number,
              document_title: d.title,
              positions: Number(d.positions),
              withdrawn_reason: updated.withdrawn_reason,
            },
          });
        }
      }
    }

    // Re-read rather than returning `updated`: the ceremony may have written
    // approval_code / esignature_id onto the row after transitionTextAsset
    // returned it, and the client needs the code it is about to display.
    res.json(await getTextAsset(req.tenantDb!, id) ?? updated);
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
}

/** The author hands their own draft over — no approver role, matching
 *  POST /api/admin/claims/:id/submit. */
router.post("/:id/submit", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await canWrite(req, res))) return;
  await runTransition(req, res, id, "under_review");
});

router.post("/:id/approve", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!(await preAuth(req, res, body.password))) return;
  await runTransition(req, res, id, "approved", undefined, {
    // Read unconditionally and IGNORED unless the tenant requires a signature
    // (migration 096). The meaning stored is whatever the client actually
    // displayed to the signer — a signature whose recorded assertion is not
    // the sentence the person read is not a signature — which is why the
    // default lives in the service and is applied there, not substituted here.
    ceremony: {
      meaning: typeof body.meaning === "string" ? body.meaning : null,
      intent: typeof body.intent === "string" ? body.intent : null,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    },
  });
});

router.post("/:id/reject", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  if (!(await preAuth(req, res, (req.body ?? {}).password))) return;
  await runTransition(req, res, id, "draft");
});

router.post("/:id/withdraw", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as { password?: unknown; reason?: unknown };
  if (!(await preAuth(req, res, body.password))) return;
  await runTransition(req, res, id, "withdrawn", String(body.reason ?? ""));
});

// ---------------------------------------------------------------------------
// Usage recording
// ---------------------------------------------------------------------------
//
// Called by the design editor at the moment a snippet is actually inserted
// into a document, mirroring how placing a DAM library asset on the canvas
// already POSTs /api/dam/assets/:id/usage. Every call appends a row: the same
// snippet used twice really is two uses.
//
// The gate is the DOCUMENT's edit gate, not the text library's: inserting
// copy into a document is authoring that document, and a Medical Reviewer's
// library-write role has nothing to do with whether they may edit this
// particular piece of material.
router.post("/:id/usage", async (req: Request, res: Response) => {
  const id = idOf(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as { document_id?: unknown; usage_context?: unknown };
  const documentId = Number(body.document_id);
  if (!Number.isInteger(documentId) || documentId <= 0) {
    res.status(400).json({ error: "document_id is required" }); return;
  }
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (await isViewOnlyRole(req.tenantDb!, roleIds)) {
    res.status(403).json({ error: "view_only_role" }); return;
  }
  // CMS-276: the claim-link gate (POST /documents/:id/claims) — lock first,
  // then creator or canEdit on the current stage. Same rule as the design
  // editor's own save (design-instances.ts canWriteDesign). A missing document
  // falls through to the service's "Document not found." 400.
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (doc) {
    if (await isDocumentLocked(req.tenantDb!, doc)) {
      res.status(403).json({ error: "document_locked" }); return;
    }
    if (!(await canModifyDocumentClaims(req.tenantDb!, doc, req.session.userId!, roleIds))) {
      res.status(403).json({ error: "forbidden" }); return;
    }
  }
  try {
    const usage = await withTransaction(async (tx) =>
      recordTextAssetUsage(getTenantDb(tx, req.tenantId!), {
        textAssetId: id,
        documentId,
        usageContext: typeof body.usage_context === "string" ? body.usage_context : null,
      }, req.session.userId!),
    );
    res.status(201).json({ usage });
  } catch (e) {
    if (!sendServiceError(res, e)) throw e;
  }
});

export default router;
