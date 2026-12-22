// ---------------------------------------------------------------------------
// Configurable email templates — tenant-admin CRUD + live preview + custom
// templates (admin-created event keys, sent on demand).
//
// GET    /api/admin/email-templates              — list built-in events + custom templates
// POST   /api/admin/email-templates              — create a custom template
// GET    /api/admin/email-templates/:eventType   — override / default / custom
// PUT    /api/admin/email-templates/:eventType   — upsert override or edit custom (audited)
// DELETE /api/admin/email-templates/:eventType   — revert built-in / delete custom (audited)
// POST   /api/admin/email-templates/:eventType/preview — render, never send
// POST   /api/admin/email-templates/:eventType/send    — send custom template (audited)
//
// Mounted behind requireTenantAdmin in routes/admin/index.ts.
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import {
  PutEmailTemplateBody,
  PreviewEmailTemplateBody,
  CreateEmailTemplateBody,
  SendEmailTemplateBody,
} from "@workspace/api-zod";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import { latestLifecycleUnderReview } from "../../services/crmEmailTemplates.js";
import { isCrmEmailFeatureEnabled } from "../../services/crmOAuth.js";
import {
  TEMPLATE_TOKENS,
  DEFAULT_EDIT_TEMPLATES,
  sampleContext,
  getTemplateOverride,
  getCustomTemplate,
  getCustomTemplates,
  findUnknownTokens,
  extractTokens,
  isKnownEventType,
  isValidCustomEventKey,
  type EmailTemplateRow,
} from "../../services/emailTemplates.js";
import {
  TEMPLATE_REGISTRY,
  renderEmailForPreview,
  renderCustomEmail,
  sendCustomTemplate,
  type EventType,
} from "../../services/notifications.js";

const router: IRouter = Router();

async function updatedByName(row: EmailTemplateRow | null, req: Request): Promise<string | null> {
  if (!row?.updated_by) return null;
  const u = await req.tenantDb!.get<{ name: string | null; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [row.updated_by],
  );
  return u ? u.name || u.email : null;
}

/** Token defs for a custom template: whatever {{tokens}} its text uses. */
function customTokens(row: EmailTemplateRow) {
  return extractTokens([
    row.subject_template,
    row.body_html_template,
    row.headline_template,
    row.preheader_template,
  ]).map((t) => ({
    token: t,
    label: t === "recipient_name" ? "Recipient name (auto-filled)" : t.replace(/_/g, " "),
    example: t === "recipient_name" ? "Dr. Anjali Deshpande" : `[${t}]`,
  }));
}

/** Sample token values for previewing a custom template. */
function customSampleValues(templates: Array<string | null | undefined>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const t of extractTokens(templates)) values[t] = `[${t}]`;
  return values;
}

// ---------------------------------------------------------------------------
// GET / — list (built-in events first, then custom templates)
// ---------------------------------------------------------------------------
// With Approved Email off, its templates do not exist for the tenant through this generic route either.
router.param("eventType", async (req: Request, res: Response, next, eventType: string) => {
  if (!isKnownEventType(eventType)) {
    const row = await getCustomTemplate(req.tenantDb!, eventType);
    if ((row as { is_crm?: number } | undefined)?.is_crm && !(await isCrmEmailFeatureEnabled(req.tenantDb!))) {
      res.status(404).json({ error: "unknown_event_type" });
      return;
    }
  }
  next();
});

router.get("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const rows = await tdb.all<EmailTemplateRow>("SELECT * FROM email_templates WHERE is_custom = 0", []);
  const byEvent = new Map(rows.map((r) => [r.event_type, r]));

  const builtin = await Promise.all(TEMPLATE_REGISTRY.map(async (meta) => {
    const row = byEvent.get(meta.key) ?? null;
    return {
      eventType: meta.key,
      label: meta.label,
      accent: meta.accent,
      triggerSummary: meta.triggerSummary,
      recipientSummary: meta.recipientSummary,
      overridden: !!row,
      enabled: row ? row.enabled === 1 : true,
      isCustom: false,
      updatedAt: row?.updated_at ?? null,
      updatedByName: await updatedByName(row, req),
      tokens: TEMPLATE_TOKENS[meta.key],
    };
  }));

  // CRM templates live in the CRM Email workspace, not in this list.
  const customRows = (await getCustomTemplates(tdb)).filter((r) => !(r as { is_crm?: number }).is_crm);
  const custom = await Promise.all(customRows.map(async (row) => ({
    eventType: row.event_type,
    label: row.label ?? row.event_type,
    accent: "#030460",
    triggerSummary: "Sent manually by a tenant admin",
    recipientSummary: "Users selected at send time",
    overridden: true,
    enabled: row.enabled === 1,
    isCustom: true,
    updatedAt: row.updated_at,
    updatedByName: await updatedByName(row, req),
    tokens: customTokens(row),
  })));

  res.json({ templates: [...builtin, ...custom] });
});

// ---------------------------------------------------------------------------
// POST / — create a custom template
// ---------------------------------------------------------------------------
router.post("/", async (req: Request, res: Response) => {
  const parsed = CreateEmailTemplateBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body" }); return;
  }
  const b = parsed.data;
  if (!isValidCustomEventKey(b.eventKey)) {
    res.status(400).json({ error: "invalid_event_key" }); return;
  }
  const tdb = req.tenantDb!;
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM email_templates WHERE event_type = ?",
    [b.eventKey],
  );
  if (existing) {
    res.status(409).json({ error: "event_key_exists" }); return;
  }
  const userId = req.session.userId!;
  const now = new Date().toISOString();
  await tdb.run(
    `INSERT INTO email_templates
       (event_type, enabled, subject_template, body_html_template,
        headline_template, preheader_template, cta_label, is_custom, label,
        updated_by, updated_at)
     VALUES (?, 1, ?, ?, ?, ?, NULL, 1, ?, ?, ?)`,
    [
      b.eventKey,
      b.subjectTemplate,
      b.bodyHtmlTemplate,
      b.headlineTemplate ?? null,
      b.preheaderTemplate ?? null,
      b.label,
      userId,
      now,
    ],
  );
  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "email_template.custom_created",
    targetType: "email_template",
    targetId: null,
    after: { tenant_id: req.tenantId, event_type: b.eventKey, label: b.label },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /:eventType — override, editable default, or custom template
// ---------------------------------------------------------------------------
router.get("/:eventType", async (req: Request, res: Response) => {
  const eventType = req.params.eventType as string;
  const tdb = req.tenantDb!;

  if (!isKnownEventType(eventType)) {
    const row = await getCustomTemplate(tdb, eventType);
    if (!row) { res.status(404).json({ error: "unknown_event_type" }); return; }
    res.json({
      eventType,
      label: row.label ?? eventType,
      overridden: true,
      enabled: row.enabled === 1,
      isCustom: true,
      subjectTemplate: row.subject_template,
      bodyHtmlTemplate: row.body_html_template,
      headlineTemplate: row.headline_template,
      preheaderTemplate: row.preheader_template,
      ctaLabel: null,
      updatedAt: row.updated_at,
      updatedByName: await updatedByName(row, req),
      tokens: customTokens(row),
    });
    return;
  }

  const meta = TEMPLATE_REGISTRY.find((t) => t.key === eventType)!;
  const row = await getTemplateOverride(tdb, eventType);
  if (row) {
    res.json({
      eventType,
      label: meta.label,
      overridden: true,
      enabled: row.enabled === 1,
      isCustom: false,
      subjectTemplate: row.subject_template,
      bodyHtmlTemplate: row.body_html_template,
      headlineTemplate: row.headline_template,
      preheaderTemplate: row.preheader_template,
      ctaLabel: row.cta_label,
      updatedAt: row.updated_at,
      updatedByName: await updatedByName(row, req),
      tokens: TEMPLATE_TOKENS[eventType],
    });
    return;
  }
  const d = DEFAULT_EDIT_TEMPLATES[eventType];
  res.json({
    eventType,
    label: meta.label,
    overridden: false,
    enabled: true,
    isCustom: false,
    subjectTemplate: d.subjectTemplate,
    bodyHtmlTemplate: d.bodyHtmlTemplate,
    headlineTemplate: d.headlineTemplate,
    preheaderTemplate: d.preheaderTemplate,
    ctaLabel: d.ctaLabel,
    updatedAt: null,
    updatedByName: null,
    tokens: TEMPLATE_TOKENS[eventType],
  });
});

// ---------------------------------------------------------------------------
// PUT /:eventType — upsert built-in override, or edit a custom template
// ---------------------------------------------------------------------------
router.put("/:eventType", async (req: Request, res: Response) => {
  const eventType = req.params.eventType as string;
  const parsed = PutEmailTemplateBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body" }); return;
  }
  const b = parsed.data;
  const tdb = req.tenantDb!;
  const userId = req.session.userId!;
  const now = new Date().toISOString();

  if (!isKnownEventType(eventType)) {
    // Custom template edit — must already exist (creation goes through POST /).
    const existing = await getCustomTemplate(tdb, eventType);
    if (!existing) { res.status(404).json({ error: "unknown_event_type" }); return; }
    // The review lock (CRM templates): a draft under an active review is a standing target and may not change —
    // this generic route is how the CRM editor saves subject and body, so it must hold the same line.
    if ((existing as { is_crm?: number }).is_crm === 1 && (await latestLifecycleUnderReview(tdb, eventType))) {
      res.status(409).json({ error: "under_review", message: "This template is in review. Editing is locked until a reviewer approves it, rejects it or sends it back." });
      return;
    }
    await tdb.run(
      `UPDATE email_templates
          SET enabled = ?, subject_template = ?, body_html_template = ?,
              headline_template = ?, preheader_template = ?,
              updated_by = ?, updated_at = ?
        WHERE event_type = ? AND is_custom = 1`,
      [
        b.enabled ? 1 : 0,
        b.subjectTemplate,
        b.bodyHtmlTemplate,
        b.headlineTemplate ?? null,
        b.preheaderTemplate ?? null,
        userId,
        now,
        eventType,
      ],
    );
    await writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "email_template.updated",
      targetType: "email_template",
      targetId: existing.id,
      after: { tenant_id: req.tenantId, event_type: eventType, is_custom: 1, enabled: b.enabled ? 1 : 0 },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    // Custom templates have no fixed allowlist — every token is filled at
    // send time, so there are no unknown-token warnings here.
    res.json({ ok: true, warnings: [] });
    return;
  }

  const warnings = findUnknownTokens(eventType, [
    b.subjectTemplate,
    b.bodyHtmlTemplate,
    b.headlineTemplate,
    b.preheaderTemplate,
  ]).map((t) => `Unknown token {{${t}}} — it will be stripped from sent emails.`);

  const existing = await getTemplateOverride(tdb, eventType);

  if (existing) {
    await tdb.run(
      `UPDATE email_templates
          SET enabled = ?, subject_template = ?, body_html_template = ?,
              headline_template = ?, preheader_template = ?, cta_label = ?,
              updated_by = ?, updated_at = ?
        WHERE event_type = ?`,
      [
        b.enabled ? 1 : 0,
        b.subjectTemplate,
        b.bodyHtmlTemplate,
        b.headlineTemplate ?? null,
        b.preheaderTemplate ?? null,
        b.ctaLabel ?? null,
        userId,
        now,
        eventType,
      ],
    );
  } else {
    await tdb.run(
      `INSERT INTO email_templates
         (event_type, enabled, subject_template, body_html_template,
          headline_template, preheader_template, cta_label, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        eventType,
        b.enabled ? 1 : 0,
        b.subjectTemplate,
        b.bodyHtmlTemplate,
        b.headlineTemplate ?? null,
        b.preheaderTemplate ?? null,
        b.ctaLabel ?? null,
        userId,
        now,
      ],
    );
  }

  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "email_template.updated",
    targetType: "email_template",
    targetId: null,
    before: existing
      ? { event_type: eventType, enabled: existing.enabled, subject_template: existing.subject_template }
      : null,
    after: { tenant_id: req.tenantId, event_type: eventType, enabled: b.enabled ? 1 : 0 },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  res.json({ ok: true, warnings });
});

// ---------------------------------------------------------------------------
// DELETE /:eventType — revert built-in to default, or delete custom template
// ---------------------------------------------------------------------------
router.delete("/:eventType", async (req: Request, res: Response) => {
  const eventType = req.params.eventType as string;
  const tdb = req.tenantDb!;

  if (!isKnownEventType(eventType)) {
    const existing = await getCustomTemplate(tdb, eventType);
    if (!existing) { res.status(404).json({ error: "unknown_event_type" }); return; }
    if ((existing as { is_crm?: number }).is_crm === 1 && (await latestLifecycleUnderReview(tdb, eventType))) {
      res.status(409).json({ error: "under_review", message: "This template is in review. It cannot be deleted until a reviewer approves it, rejects it or sends it back." });
      return;
    }
    await tdb.run("DELETE FROM email_templates WHERE event_type = ? AND is_custom = 1", [eventType]);
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null,
      actorType: "user",
      action: "email_template.custom_deleted",
      targetType: "email_template",
      targetId: existing.id,
      before: { tenant_id: req.tenantId, event_type: eventType, label: existing.label },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    res.json({ ok: true });
    return;
  }

  const existing = await getTemplateOverride(tdb, eventType);
  if (existing) {
    await tdb.run("DELETE FROM email_templates WHERE event_type = ?", [eventType]);
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null,
      actorType: "user",
      action: "email_template.reverted",
      targetType: "email_template",
      targetId: existing.id,
      before: { tenant_id: req.tenantId, event_type: eventType },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /:eventType/preview — pure render against sample context
// ---------------------------------------------------------------------------
router.post("/:eventType/preview", async (req: Request, res: Response) => {
  const eventType = req.params.eventType as string;
  const parsed = PreviewEmailTemplateBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body" }); return;
  }
  const draft = parsed.data.draft ?? null;
  const tdb = req.tenantDb!;

  if (!isKnownEventType(eventType)) {
    // Custom template preview — draft or stored row, sample values per token.
    const row = await getCustomTemplate(tdb, eventType);
    if (!row && !draft) { res.status(404).json({ error: "unknown_event_type" }); return; }
    const fields = draft
      ? {
          eventKey: eventType,
          label: row?.label ?? null,
          subjectTemplate: draft.subjectTemplate,
          bodyHtmlTemplate: draft.bodyHtmlTemplate,
          headlineTemplate: draft.headlineTemplate ?? null,
          preheaderTemplate: draft.preheaderTemplate ?? null,
        }
      : {
          eventKey: eventType,
          label: row!.label,
          subjectTemplate: row!.subject_template,
          bodyHtmlTemplate: row!.body_html_template,
          headlineTemplate: row!.headline_template,
          preheaderTemplate: row!.preheader_template,
        };
    const sampleValues = customSampleValues([
      fields.subjectTemplate,
      fields.bodyHtmlTemplate,
      fields.headlineTemplate,
      fields.preheaderTemplate,
    ]);
    const r = await renderCustomEmail({
      tenantId: req.tenantId!,
      fields,
      tokenValues: sampleValues,
      recipientName: "Preview Recipient",
    });
    res.json({ subject: r.subject, html: r.html, warnings: [] });
    return;
  }

  let effectiveDraft = draft;
  if (!effectiveDraft) {
    const row = await getTemplateOverride(tdb, eventType);
    if (row && row.enabled === 1) {
      effectiveDraft = {
        subjectTemplate: row.subject_template,
        bodyHtmlTemplate: row.body_html_template,
        headlineTemplate: row.headline_template,
        preheaderTemplate: row.preheader_template,
        ctaLabel: row.cta_label,
      };
    }
  }

  const r = await renderEmailForPreview({
    tenantId: req.tenantId!,
    event: eventType as EventType,
    ctx: sampleContext(eventType),
    recipientName: "Preview Recipient",
    draft: effectiveDraft,
  });
  res.json({
    subject: r.subject,
    html: r.html,
    warnings: r.unknownTokens.map(
      (t) => `Unknown token {{${t}}} — it will be stripped from sent emails.`,
    ),
  });
});

// ---------------------------------------------------------------------------
// POST /:eventType/send — send a custom template to selected users
// ---------------------------------------------------------------------------
router.post("/:eventType/send", async (req: Request, res: Response) => {
  const eventType = req.params.eventType as string;
  if (isKnownEventType(eventType)) {
    // Built-in events are sent by the system when the event happens.
    res.status(400).json({ error: "builtin_events_send_automatically" }); return;
  }
  const tdb = req.tenantDb!;
  const row = await getCustomTemplate(tdb, eventType);
  if (!row) { res.status(404).json({ error: "unknown_event_type" }); return; }
  if ((row as { is_crm?: number }).is_crm) {
    // The CMS never sends approved emails: Salesforce / the iPad do.
    res.status(400).json({ error: "crm_template_not_sendable" }); return;
  }
  const parsed = SendEmailTemplateBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body" }); return;
  }
  const b = parsed.data;

  // Only users of THIS tenant can be recipients (tenantDb-scoped lookup).
  const placeholders = b.recipientUserIds.map(() => "?").join(",");
  const validIds = (await tdb
    .all<{ id: number }>(`SELECT id FROM users WHERE id IN (${placeholders})`, b.recipientUserIds)
  ).map((u) => u.id);
  if (validIds.length === 0) {
    res.status(400).json({ error: "no_valid_recipients" }); return;
  }

  const result = await sendCustomTemplate({
    tenant_id: req.tenantId!,
    fields: {
      eventKey: row.event_type,
      label: row.label,
      subjectTemplate: row.subject_template,
      bodyHtmlTemplate: row.body_html_template,
      headlineTemplate: row.headline_template,
      preheaderTemplate: row.preheader_template,
    },
    recipient_user_ids: validIds,
    tokenValues: b.tokenValues,
  });

  await writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "email_template.custom_sent",
    targetType: "email_template",
    targetId: row.id,
    after: {
      tenant_id: req.tenantId,
      event_type: eventType,
      recipients: validIds.length,
      sent: result.sent,
      failed: result.failed,
      skipped: result.skipped + (b.recipientUserIds.length - validIds.length),
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  res.json({
    sent: result.sent,
    failed: result.failed,
    skipped: result.skipped + (b.recipientUserIds.length - validIds.length),
    warnings: result.missingTokens.map(
      (t) => `No value was provided for {{${t}}} — it was left blank in the sent email.`,
    ),
  });
});

export default router;