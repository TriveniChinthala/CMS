/**
 * Shared AWS SESv2 helpers for templated email delivery.
 *
 * Design:
 *   - One SESv2Client singleton, built from config (not process.env directly).
 *   - Template names are tenant-prefixed: `{tenantId}_{eventKey}` so tenants
 *     cannot overwrite each other's SES templates.
 *   - sendViaSesTemplate sends via SES Content.Template (TemplateName + TemplateData)
 *     — SES renders, substitutes, and delivers. The app does not render HTML.
 *   - buildTemplateData flattens NotificationContext + recipient to a flat
 *     Record<string, string> matching the {{token}} placeholders defined in
 *     TEMPLATE_TOKENS / DEFAULT_EDIT_TEMPLATES.
 */

import {
  SESv2Client,
  CreateEmailTemplateCommand,
  UpdateEmailTemplateCommand,
  DeleteEmailTemplateCommand,
  GetEmailTemplateCommand,
  SendEmailCommand,
  type GetEmailTemplateCommandOutput,
} from "@aws-sdk/client-sesv2";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import type { NotificationContext } from "./notifications.js";

// ---------------------------------------------------------------------------
// Singleton client
// ---------------------------------------------------------------------------

let _sesClient: SESv2Client | null = null;

export function getSESClient(): SESv2Client {
  if (!_sesClient) {
    const opts: {
      region: string;
      credentials?: { accessKeyId: string; secretAccessKey: string };
    } = { region: config.sesRegion! };
    // Prefer explicit keys when set; otherwise use default AWS credential
    // chain (EC2 instance role / ECS task role / env).
    if (config.sesAccessKeyId && config.sesSecretAccessKey) {
      opts.credentials = {
        accessKeyId: config.sesAccessKeyId,
        secretAccessKey: config.sesSecretAccessKey,
      };
    }
    _sesClient = new SESv2Client(opts);
  }
  return _sesClient;
}

export function isSesConfigured(): boolean {
  return Boolean(config.sesRegion && config.mailFrom);
}

// ---------------------------------------------------------------------------
// Name helper — keeps tenants isolated in the global SES template namespace
// ---------------------------------------------------------------------------

export function sesTemplateName(tenantId: number, eventKey: string): string {
  return `${tenantId}_${eventKey}`;
}

// ---------------------------------------------------------------------------
// Template lifecycle
// ---------------------------------------------------------------------------

export interface SesTemplateContent {
  subject: string;
  html: string;
}

/**
 * Create or update a SES email template.
 * On AlreadyExistsException, falls through to UpdateEmailTemplate.
 */
export async function upsertSesTemplate(
  tenantId: number,
  eventKey: string,
  content: SesTemplateContent,
): Promise<void> {
  const client = getSESClient();
  const templateName = sesTemplateName(tenantId, eventKey);

  try {
    await client.send(
      new CreateEmailTemplateCommand({
        TemplateName: templateName,
        TemplateContent: { Subject: content.subject, Html: content.html },
      }),
    );
    logger.info({ templateName }, "ses: template created");
  } catch (err: unknown) {
    const name = (err as { name?: string }).name ?? "";
    if (name === "AlreadyExistsException") {
      await client.send(
        new UpdateEmailTemplateCommand({
          TemplateName: templateName,
          TemplateContent: { Subject: content.subject, Html: content.html },
        }),
      );
      logger.info({ templateName }, "ses: template updated");
    } else {
      throw err;
    }
  }
}

export async function deleteSesTemplate(tenantId: number, eventKey: string): Promise<void> {
  const client = getSESClient();
  const templateName = sesTemplateName(tenantId, eventKey);
  try {
    await client.send(new DeleteEmailTemplateCommand({ TemplateName: templateName }));
    logger.info({ templateName }, "ses: template deleted");
  } catch (err: unknown) {
    const name = (err as { name?: string }).name ?? "";
    if (name === "NotFoundException") {
      // Already gone — treat as success.
      return;
    }
    throw err;
  }
}

export async function getSesTemplate(
  tenantId: number,
  eventKey: string,
): Promise<GetEmailTemplateCommandOutput | null> {
  const client = getSESClient();
  const templateName = sesTemplateName(tenantId, eventKey);
  try {
    return await client.send(new GetEmailTemplateCommand({ TemplateName: templateName }));
  } catch (err: unknown) {
    const name = (err as { name?: string }).name ?? "";
    if (name === "NotFoundException") return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

export interface SesTemplatedSendOpts {
  templateName: string;
  toEmail: string;
  toName: string;
  templateData: Record<string, string>;
}

/**
 * Send one email via SES templated send.
 * SES substitutes {{token}} placeholders from templateData, then delivers.
 */
export async function sendViaSesTemplate(opts: SesTemplatedSendOpts): Promise<void> {
  if (!config.mailFrom) {
    throw new Error("ses: MAIL_FROM is not configured — cannot send");
  }
  const client = getSESClient();
  await client.send(
    new SendEmailCommand({
      FromEmailAddress: config.mailFrom,
      Destination: { ToAddresses: [`"${opts.toName}" <${opts.toEmail}>`] },      
      Content: {
        Template: {
          TemplateName: opts.templateName,
          TemplateData: JSON.stringify(opts.templateData),
        },
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// TemplateData builder
// ---------------------------------------------------------------------------

/**
 * Flatten a NotificationContext + recipient_name into a flat string map that
 * matches the {{token}} placeholders used in DEFAULT_EDIT_TEMPLATES /
 * TEMPLATE_TOKENS. SES requires all values to be strings.
 */
export function buildTemplateData(
  recipientName: string,
  ctx: NotificationContext,
): Record<string, string> {
  const str = (v: string | number | boolean | null | undefined): string =>
    v === null || v === undefined ? "" : `${v}`;
  return {
    recipient_name: recipientName,
    document_number: str(ctx.document_number),
    document_title: str(ctx.document_title),
    document_url: str(ctx.document_url),
    from_stage: str(ctx.from_stage),
    to_stage: str(ctx.to_stage),
    current_stage: str(ctx.current_stage),
    actor_name: str(ctx.actor_name),
    actor_role: str(ctx.actor_role),
    comment: str(ctx.comment),
    approval_code: str(ctx.approval_code),
    approval_issued_at: str(ctx.approval_issued_at),
    expiry_date: str(ctx.expiry_date),
    due_date: str(ctx.due_date),
    claim_text: str(ctx.claim_text),
    withdrawn_by: str(ctx.withdrawn_by),
    withdrawn_reason: str(ctx.withdrawn_reason),
    delegator_name: str(ctx.delegator_name),
    delegate_name: str(ctx.delegate_name),
    start_date: str(ctx.start_date),
    end_date: str(ctx.end_date),
    reason: str(ctx.reason),
    requester_name: str(ctx.requester_name),
    denial_reason: str(ctx.denial_reason),
    expires_at: str(ctx.expires_at),
    days_remaining: str(ctx.days_remaining),
    changed_at: str(ctx.changed_at),
    ip_address: str(ctx.ip_address),
    user_agent: str(ctx.user_agent),
    new_version_number: str(ctx.new_version_number),
    new_document_url: str(ctx.new_document_url),
    sla_days: str(ctx.sla_days),
    sla_overdue_days: str(ctx.sla_overdue_days),
    comment_body: str(ctx.comment_body),
    download_reason: str(ctx.download_reason),
  };
}
