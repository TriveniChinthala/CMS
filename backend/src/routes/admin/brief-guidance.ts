/**
 * Brief type guidance admin CRUD — Roadmap #59.
 *
 * Mounted at /api/admin/brief-guidance (see admin/index.ts).
 *
 * READS are open to any authenticated tenant user, WRITES are tenant-admin
 * only — the same split routes/admin/controlled-vocabularies.ts uses, and for
 * the same reason. Every author who opens the Smart Brief Wizard has to read
 * this configuration in order to be shown the right fields; deciding WHICH
 * fields a content type demands is the administrative act, and that is what
 * the gate protects. A read-gated version would simply mean the wizard could
 * not run for anyone but an admin.
 *
 * `content_type_code` is the route parameter rather than a numeric id because
 * that is the table's real key (see the migration's note on why it is not an
 * FK to content_taxonomy.id).
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { writeAudit } from "../../services/audit.js";
import {
  BRIEF_FIELD_KEYS,
  BRIEF_FIELD_STEP,
  BriefGuidanceError,
  deleteBriefTypeGuidance,
  getBriefTypeGuidance,
  listBriefTypeGuidance,
  upsertBriefTypeGuidance,
} from "../../services/briefTypeGuidance.js";

const router: IRouter = Router();

/**
 * Express 5 types a route parameter as `string | string[]` (a pattern can bind
 * repeats). This one never repeats, so collapse it — the same flattening
 * controlled-vocabularies.ts gets for free by declaring parseId(raw: unknown).
 */
function paramString(raw: unknown): string {
  return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
}

/** Map a BriefGuidanceError onto an HTTP status, as controlled-vocabularies.ts does. */
function sendGuidanceError(res: Response, e: BriefGuidanceError): void {
  const status = e.code === "guidance_not_found" ? 404 : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "admin",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

// ---------------------------------------------------------------------------
// Reads — any authenticated tenant user.
// ---------------------------------------------------------------------------

/**
 * The field vocabulary itself, so the admin editor can render the three lists
 * from the server's definition rather than from a duplicated frontend constant
 * that would drift the first time a field is added.
 *
 * Mounted BEFORE /:contentTypeCode so "fields" is not parsed as a code.
 */
router.get("/fields", (_req: Request, res: Response) => {
  res.json({
    fields: BRIEF_FIELD_KEYS.map((key) => ({ key, step: BRIEF_FIELD_STEP[key] })),
  });
});

router.get("/", async (req: Request, res: Response) => {
  res.json({ guidance: await listBriefTypeGuidance(req.tenantDb!) });
});

router.get("/:contentTypeCode", async (req: Request, res: Response) => {
  const row = await getBriefTypeGuidance(req.tenantDb!, paramString(req.params.contentTypeCode));
  if (!row) {
    // 404 rather than an empty default: "no row" is a real and meaningful
    // state (the type falls back to every field optional, see
    // getEffectiveFieldRequirements) and the admin editor has to be able to
    // tell "not configured" from "configured as empty".
    res.status(404).json({ error: "guidance_not_found" });
    return;
  }
  res.json({ guidance: row });
});

// ---------------------------------------------------------------------------
// Writes — tenant admin only.
// ---------------------------------------------------------------------------

/**
 * PUT rather than POST/PATCH: the resource is identified by its content type
 * code, there is exactly one per type, and the editor submits the whole
 * configuration. Create and update are the same act here.
 */
router.put("/:contentTypeCode", requireTenantAdmin, async (req: Request, res: Response) => {
  const code = paramString(req.params.contentTypeCode);
  const before = await getBriefTypeGuidance(req.tenantDb!, code);
  try {
    const row = await upsertBriefTypeGuidance(req.tenantDb!, code, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: before ? "brief_type_guidance.update" : "brief_type_guidance.create",
      entityType: "brief_type_guidance",
      entityId: String(row.id),
      entityLabel: row.content_type_code,
      targetType: "brief_type_guidance",
      targetId: row.id,
      before: before
        ? {
            required_fields: before.required_fields,
            optional_fields: before.optional_fields,
            hidden_fields: before.hidden_fields,
            format_defaults: before.format_defaults,
          }
        : undefined,
      after: {
        required_fields: row.required_fields,
        optional_fields: row.optional_fields,
        hidden_fields: row.hidden_fields,
        format_defaults: row.format_defaults,
      },
    }).catch(() => undefined);
    res.status(before ? 200 : 201).json({ guidance: row });
  } catch (e) {
    if (e instanceof BriefGuidanceError) { sendGuidanceError(res, e); return; }
    throw e;
  }
});

router.delete("/:contentTypeCode", requireTenantAdmin, async (req: Request, res: Response) => {
  const code = paramString(req.params.contentTypeCode);
  const before = await getBriefTypeGuidance(req.tenantDb!, code);
  try {
    await deleteBriefTypeGuidance(req.tenantDb!, code);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "brief_type_guidance.delete",
      entityType: "brief_type_guidance",
      entityId: before ? String(before.id) : code,
      entityLabel: code,
      targetType: "brief_type_guidance",
      targetId: before?.id ?? null,
      before: before
        ? {
            required_fields: before.required_fields,
            optional_fields: before.optional_fields,
            hidden_fields: before.hidden_fields,
            format_defaults: before.format_defaults,
          }
        : undefined,
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof BriefGuidanceError) { sendGuidanceError(res, e); return; }
    throw e;
  }
});

export default router;
