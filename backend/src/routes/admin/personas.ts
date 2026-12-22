/**
 * HCP persona registry (F10). Mounted at /api/admin/personas behind
 * requireTenantAdmin.
 *
 * Tenant-admin rather than any-user, unlike campaigns: `ai_instructions` is
 * injected into the system prompt of every generation for that audience, so
 * editing a persona changes how regulated copy gets drafted across the whole
 * tenant. That is configuration of the same weight as brand voice guidelines and
 * terminology rules, both of which are admin-only here.
 *
 * READ is deliberately wider — see routes/briefs.ts, which serves the active
 * persona list to the brief wizard so authors can PICK one without being able
 * to change what it says.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  CLINICAL_DEPTHS,
  PREFERRED_TONES,
  PersonaValidationError,
  TERMINOLOGY_LEVELS,
  createPersona,
  deactivatePersona,
  getPersona,
  listPersonas,
  previewPersonaInjection,
  updatePersona,
} from "../../services/ai/personas.js";

const router: IRouter = Router();

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "settings",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/** The enums the form's selects offer, served from the service's constants. */
router.get("/vocabulary", (_req: Request, res: Response) => {
  res.json({
    clinical_depths: CLINICAL_DEPTHS,
    preferred_tones: PREFERRED_TONES,
    terminology_levels: TERMINOLOGY_LEVELS,
  });
});

router.get("/", async (req: Request, res: Response) => {
  const activeOnly = req.query.active === "1" || req.query.active === "true";
  res.json({ personas: await listPersonas(req.tenantDb!, { activeOnly }) });
});

/**
 * The admin screen's test panel: shows the EXACT system-prompt fragment a
 * persona would contribute, assembled by the same function the generation
 * surfaces call. It deliberately does not call the model — the question this
 * answers is "what will this persona tell the AI?", which is a question about
 * the prompt, not about a completion.
 */
router.post("/:id/preview", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const persona = await getPersona(req.tenantDb!, id);
  if (!persona) { res.status(404).json({ error: "not_found" }); return; }
  const sample = typeof (req.body ?? {}).sample_text === "string" ? req.body.sample_text : "";
  res.json(previewPersonaInjection(persona, sample));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const persona = await getPersona(req.tenantDb!, id);
  if (!persona) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ persona });
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const persona = await createPersona(req.tenantDb!, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "hcp_persona.create",
      entityType: "hcp_persona",
      entityId: String(persona.id),
      entityLabel: persona.persona_name,
      targetType: "hcp_persona",
      targetId: persona.id,
      after: { persona_code: persona.persona_code, persona_name: persona.persona_name },
    }).catch(() => undefined);
    res.status(201).json({ persona });
  } catch (e) {
    if (e instanceof PersonaValidationError) {
      res.status(400).json({ error: "invalid_persona", message: e.message }); return;
    }
    throw e;
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getPersona(req.tenantDb!, id);
  try {
    const persona = await updatePersona(req.tenantDb!, id, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "hcp_persona.update",
      entityType: "hcp_persona",
      entityId: String(id),
      entityLabel: persona.persona_name,
      targetType: "hcp_persona",
      targetId: id,
      // The instructions themselves are audited because changing them changes
      // how every future generation for this audience is drafted.
      before: before ? { ai_instructions: before.ai_instructions, is_active: before.is_active } : undefined,
      after: { ai_instructions: persona.ai_instructions, is_active: persona.is_active },
    }).catch(() => undefined);
    res.json({ persona });
  } catch (e) {
    if (e instanceof PersonaValidationError) {
      const status = /not found/.test(e.message) ? 404 : 400;
      res.status(status).json({ error: "invalid_persona", message: e.message }); return;
    }
    throw e;
  }
});

/** SOFT delete — see deactivatePersona for why the row is kept. */
router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getPersona(req.tenantDb!, id);
  try {
    await deactivatePersona(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "hcp_persona.deactivate",
      entityType: "hcp_persona",
      entityId: String(id),
      entityLabel: before?.persona_name ?? String(id),
      targetType: "hcp_persona",
      targetId: id,
      before: before ? { is_active: before.is_active } : undefined,
      after: { is_active: false },
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof PersonaValidationError) {
      res.status(404).json({ error: "not_found", message: e.message }); return;
    }
    throw e;
  }
});

export default router;
