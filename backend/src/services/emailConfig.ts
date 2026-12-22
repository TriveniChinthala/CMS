// Per-tenant email configuration: SES, generic SMTP, or Microsoft Graph.
//
// Design mirrors services/storageConfig.ts:
//   - email_provider on tenant_settings picks the active transport.
//   - tenant_email_*_settings hold credentials (secrets encrypted at rest).
//   - Secrets are AES-256-GCM encrypted with a key derived from SESSION_SECRET
//     using salts that are DISTINCT from the S3 and SSO salts.
//   - When tenant provider is file-drop (`none`) or incomplete, Super Admin
//     platform mail from .env is used (SUP_ADMIN_EMAIL = ses|smtp|microsoft).
//     No UI for that fallback — server/.env only.
//
// Provider notes:
//   - smtp: username/password relays (SendGrid, SES SMTP, Mailgun, …)
//   - microsoft_graph: Outlook / Microsoft 365 OAuth client-credentials
//     (SMTP basic auth is commonly blocked on M365 tenants)

import crypto from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import {
  SESv2Client,
  SendEmailCommand,
  GetAccountCommand,
} from "@aws-sdk/client-sesv2";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";

// ---------------------------------------------------------------------------
// Secret encryption — MUST use different salts from S3 / SSO / each other
// ---------------------------------------------------------------------------

const SES_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-ses-secret-v1",
  32,
);
const SMTP_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-smtp-secret-v1",
  32,
);
const MS_GRAPH_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-ms-graph-secret-v1",
  32,
);

function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function decryptSecret(stored: string, key: Buffer): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function encryptSesSecret(plain: string): string {
  return encryptSecret(plain, SES_ENC_KEY);
}
export function decryptSesSecret(stored: string): string {
  return decryptSecret(stored, SES_ENC_KEY);
}
export function encryptSmtpPassword(plain: string): string {
  return encryptSecret(plain, SMTP_ENC_KEY);
}
export function decryptSmtpPassword(stored: string): string {
  return decryptSecret(stored, SMTP_ENC_KEY);
}
export function encryptMsGraphSecret(plain: string): string {
  return encryptSecret(plain, MS_GRAPH_ENC_KEY);
}
export function decryptMsGraphSecret(stored: string): string {
  return decryptSecret(stored, MS_GRAPH_ENC_KEY);
}

/** Extract bare address from `"Name" <user@host>` or plain `user@host`. */
export function extractEmailAddress(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  if (m?.[1]) return m[1].trim();
  return raw.trim();
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export type EmailProvider = "none" | "ses" | "smtp" | "microsoft_graph";

export interface TenantEmailSettings {
  email_provider: EmailProvider;
  mail_from: string | null;
  support_request_email: string | null;
}

export interface SesSettingsRow {
  tenant_id: number;
  region: string | null;
  access_key_id: string | null;
  secret_access_key_enc: string | null;
  enabled: number;
  updated_at: string | null;
}

export interface SmtpSettingsRow {
  tenant_id: number;
  host: string | null;
  port: number | null;
  secure: number;
  username: string | null;
  password_enc: string | null;
  enabled: number;
  updated_at: string | null;
}

export interface MsGraphSettingsRow {
  tenant_id: number;
  azure_tenant_id: string | null;
  client_id: string | null;
  client_secret_enc: string | null;
  enabled: number;
  updated_at: string | null;
}

// ---------------------------------------------------------------------------
// DB accessors
// ---------------------------------------------------------------------------

export async function getTenantEmailSettings(
  tdb: TenantDb,
): Promise<TenantEmailSettings> {
  const row = await tdb.get<{
    email_provider: string | null;
    mail_from: string | null;
    support_request_email: string | null;
  }>(
    "SELECT email_provider, mail_from, support_request_email FROM tenant_settings",
    [],
  );
  const provider = row?.email_provider;
  return {
    email_provider:
      provider === "ses" ||
      provider === "smtp" ||
      provider === "microsoft_graph"
        ? provider
        : "none",
    mail_from: row?.mail_from ?? null,
    support_request_email: row?.support_request_email ?? null,
  };
}

export async function getSesSettings(
  tdb: TenantDb,
): Promise<SesSettingsRow | null> {
  return (
    (await tdb.get<SesSettingsRow>(
      "SELECT * FROM tenant_email_ses_settings",
      [],
    )) ?? null
  );
}

export async function getSmtpSettings(
  tdb: TenantDb,
): Promise<SmtpSettingsRow | null> {
  return (
    (await tdb.get<SmtpSettingsRow>(
      "SELECT * FROM tenant_email_smtp_settings",
      [],
    )) ?? null
  );
}

export async function getMsGraphSettings(
  tdb: TenantDb,
): Promise<MsGraphSettingsRow | null> {
  return (
    (await tdb.get<MsGraphSettingsRow>(
      "SELECT * FROM tenant_email_ms_graph_settings",
      [],
    )) ?? null
  );
}

export function isSesComplete(row: SesSettingsRow | null): boolean {
  return Boolean(
    row &&
      row.enabled === 1 &&
      row.region &&
      row.access_key_id &&
      row.secret_access_key_enc,
  );
}

export function isSmtpComplete(row: SmtpSettingsRow | null): boolean {
  return Boolean(
    row && row.enabled === 1 && row.host && row.username && row.password_enc,
  );
}

export function isMsGraphComplete(row: MsGraphSettingsRow | null): boolean {
  return Boolean(
    row &&
      row.enabled === 1 &&
      row.azure_tenant_id &&
      row.client_id &&
      row.client_secret_enc,
  );
}

// ---------------------------------------------------------------------------
// Public shapes returned by API (secrets never included)
// ---------------------------------------------------------------------------

export function toPublicSes(row: SesSettingsRow | null) {
  if (!row) return null;
  return {
    region: row.region ?? "",
    has_access_key_id: Boolean(row.access_key_id),
    has_secret_access_key: Boolean(row.secret_access_key_enc),
    enabled: row.enabled === 1,
    updated_at: row.updated_at ?? null,
  };
}

export function toPublicSmtp(row: SmtpSettingsRow | null) {
  if (!row) return null;
  return {
    host: row.host ?? "",
    port: row.port ?? 587,
    secure: row.secure === 1,
    has_username: Boolean(row.username),
    has_password: Boolean(row.password_enc),
    enabled: row.enabled === 1,
    updated_at: row.updated_at ?? null,
  };
}

export function toPublicMsGraph(row: MsGraphSettingsRow | null) {
  if (!row) return null;
  return {
    has_azure_tenant_id: Boolean(row.azure_tenant_id),
    has_client_id: Boolean(row.client_id),
    has_client_secret: Boolean(row.client_secret_enc),
    enabled: row.enabled === 1,
    updated_at: row.updated_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Transport resolver
// ---------------------------------------------------------------------------

export type SendResult = { sent: boolean; error?: string };

export type EmailTransportMode =
  | "ses"
  | "smtp"
  | "microsoft_graph"
  | "env-ses"
  | "env-smtp"
  | "env-microsoft_graph"
  | "filedrop-only";

export interface EmailTransport {
  mode: EmailTransportMode;
  mailFrom: string | null;
  sendHtml(opts: {
    to: string;
    subject: string;
    html: string;
    fromName?: string;
    attachments?: Array<{
      filename: string;
      content: Buffer;
      contentType?: string;
    }>;
  }): Promise<SendResult>;
}

function sesTransport(
  sesRow: SesSettingsRow,
  mailFrom: string,
): EmailTransport {
  const secretKey = decryptSesSecret(sesRow.secret_access_key_enc!);
  const client = new SESv2Client({
    region: sesRow.region!,
    credentials: {
      accessKeyId: sesRow.access_key_id!,
      secretAccessKey: secretKey,
    },
  });
  return {
    mode: "ses",
    mailFrom,
    async sendHtml({ to, subject, html, fromName }) {
      try {
        const fromAddr = fromName ? `"${fromName}" <${mailFrom}>` : mailFrom;
        await client.send(
          new SendEmailCommand({
            FromEmailAddress: fromAddr,
            Destination: { ToAddresses: [extractEmailAddress(to)] },
            Content: {
              Simple: {
                Subject: { Data: subject, Charset: "UTF-8" },
                Body: { Html: { Data: html, Charset: "UTF-8" } },
              },
            },
          }),
        );
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error({ err: error, to }, "emailConfig: SES send failed");
        return { sent: false, error };
      }
    },
  };
}

function smtpTransport(
  smtpRow: SmtpSettingsRow,
  mailFrom: string,
): EmailTransport {
  const password = decryptSmtpPassword(smtpRow.password_enc!);
  const transporter: Transporter = nodemailer.createTransport({
    host: smtpRow.host!,
    port: smtpRow.port ?? (smtpRow.secure === 1 ? 465 : 587),
    secure: smtpRow.secure === 1,
    auth: { user: smtpRow.username!, pass: password },
  });
  return {
    mode: "smtp",
    mailFrom,
    async sendHtml({ to, subject, html, fromName, attachments }) {
      try {
        const fromAddr = fromName ? `"${fromName}" <${mailFrom}>` : mailFrom;
        await transporter.sendMail({
          from: fromAddr,
          to,
          subject,
          html,
          ...(attachments?.length ? { attachments } : {}),
        });
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error({ err: error, to }, "emailConfig: SMTP send failed");
        return { sent: false, error };
      }
    },
  };
}

const _msTokenCache = new Map<
  string,
  { accessToken: string; expiresAtMs: number }
>();

async function fetchMsGraphToken(opts: {
  azureTenantId: string;
  clientId: string;
  clientSecret: string;
}): Promise<string> {
  const cacheKey = `${opts.azureTenantId}:${opts.clientId}`;
  const cached = _msTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(opts.azureTenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    scope: "https://graph.microsoft.com/.default",
  });

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !json.access_token) {
    throw new Error(
      json.error_description || json.error || `token_http_${res.status}`,
    );
  }
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 3600;
  _msTokenCache.set(cacheKey, {
    accessToken: json.access_token,
    expiresAtMs: Date.now() + expiresIn * 1000,
  });
  return json.access_token;
}

function msGraphTransport(
  row: MsGraphSettingsRow,
  mailFrom: string,
): EmailTransport {
  const clientSecret = decryptMsGraphSecret(row.client_secret_enc!);
  const azureTenantId = row.azure_tenant_id!;
  const clientId = row.client_id!;

  return {
    mode: "microsoft_graph",
    mailFrom,
    async sendHtml({ to, subject, html, fromName, attachments }) {
      try {
        const token = await fetchMsGraphToken({
          azureTenantId,
          clientId,
          clientSecret,
        });
        const toAddr = extractEmailAddress(to);
        const payload: Record<string, unknown> = {
          message: {
            subject,
            body: { contentType: "HTML", content: html },
            toRecipients: [{ emailAddress: { address: toAddr } }],
            from: {
              emailAddress: {
                address: mailFrom,
                ...(fromName ? { name: fromName } : {}),
              },
            },
            ...(attachments?.length
              ? {
                  attachments: attachments.map((a) => ({
                    "@odata.type": "#microsoft.graph.fileAttachment",
                    name: a.filename,
                    contentType: a.contentType ?? "application/octet-stream",
                    contentBytes: a.content.toString("base64"),
                  })),
                }
              : {}),
          },
          saveToSentItems: true,
        };

        const sendUrl = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailFrom)}/sendMail`;
        const res = await fetch(sendUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(errText || `graph_send_http_${res.status}`);
        }
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error(
          { err: error, to },
          "emailConfig: Microsoft Graph send failed",
        );
        return { sent: false, error };
      }
    },
  };
}

let _envSmtpTransporter: Transporter | null = null;

function getEnvSmtpTransporter(): Transporter | null {
  const host = config.smtpHost;
  const user = config.smtpUser;
  const pass = config.smtpPass;
  const port = config.smtpPort;
  if (!host || !user || !pass || typeof port !== "number") return null;
  if (_envSmtpTransporter) return _envSmtpTransporter;
  _envSmtpTransporter = nodemailer.createTransport({
    host,
    port,
    secure: Boolean(config.smtpSecure),
    auth: { user, pass },
  });
  return _envSmtpTransporter;
}

function filedropOnlyTransport(): EmailTransport {
  return {
    mode: "filedrop-only",
    mailFrom: null,
    async sendHtml() {
      return { sent: false, error: "no_transport_configured" };
    },
  };
}

function isEnvSesReady(mailFrom: string): boolean {
  // Region + MAIL_FROM required. Access keys optional — on AWS EC2 the SDK
  // default credential chain (instance role / task role) is used when unset.
  return Boolean(mailFrom && config.sesRegion);
}

function isEnvSmtpReady(): boolean {
  return Boolean(
    config.smtpHost &&
      config.smtpUser &&
      config.smtpPass &&
      typeof config.smtpPort === "number",
  );
}

function isEnvMsGraphReady(mailFrom: string): boolean {
  return Boolean(
    mailFrom &&
      config.azureTenantId &&
      config.azureClientId &&
      config.azureSecretId,
  );
}

function buildEnvSesClient(): SESv2Client {
  const opts: {
    region: string;
    credentials?: { accessKeyId: string; secretAccessKey: string };
  } = { region: config.sesRegion! };
  if (config.sesAccessKeyId && config.sesSecretAccessKey) {
    opts.credentials = {
      accessKeyId: config.sesAccessKeyId,
      secretAccessKey: config.sesSecretAccessKey,
    };
  }
  return new SESv2Client(opts);
}

function envSesTransport(mailFrom: string): EmailTransport {
  const client = buildEnvSesClient();
  return {
    mode: "env-ses",
    mailFrom,
    async sendHtml({ to, subject, html, fromName }) {
      try {
        const fromAddr = fromName ? `"${fromName}" <${mailFrom}>` : mailFrom;
        await client.send(
          new SendEmailCommand({
            FromEmailAddress: fromAddr,
            Destination: { ToAddresses: [extractEmailAddress(to)] },
            Content: {
              Simple: {
                Subject: { Data: subject, Charset: "UTF-8" },
                Body: { Html: { Data: html, Charset: "UTF-8" } },
              },
            },
          }),
        );
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error({ err: error, to }, "emailConfig: env-ses send failed");
        return { sent: false, error };
      }
    },
  };
}

function envSmtpTransport(mailFrom: string): EmailTransport {
  const transport = getEnvSmtpTransporter()!;
  return {
    mode: "env-smtp",
    mailFrom,
    async sendHtml({ to, subject, html, fromName, attachments }) {
      try {
        const fromAddr = fromName ? `"${fromName}" <${mailFrom}>` : mailFrom;
        await transport.sendMail({
          from: fromAddr,
          to,
          subject,
          html,
          ...(attachments?.length ? { attachments } : {}),
        });
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error({ err: error, to }, "emailConfig: env-smtp send failed");
        return { sent: false, error };
      }
    },
  };
}

function envMsGraphTransport(mailFrom: string): EmailTransport {
  const azureTenantId = config.azureTenantId!;
  const clientId = config.azureClientId!;
  const clientSecret = config.azureSecretId!;
  return {
    mode: "env-microsoft_graph",
    mailFrom,
    async sendHtml({ to, subject, html, fromName, attachments }) {
      try {
        const token = await fetchMsGraphToken({
          azureTenantId,
          clientId,
          clientSecret,
        });
        const toAddr = extractEmailAddress(to);
        const payload: Record<string, unknown> = {
          message: {
            subject,
            body: { contentType: "HTML", content: html },
            toRecipients: [{ emailAddress: { address: toAddr } }],
            from: {
              emailAddress: {
                address: mailFrom,
                ...(fromName ? { name: fromName } : {}),
              },
            },
            ...(attachments?.length
              ? {
                  attachments: attachments.map((a) => ({
                    "@odata.type": "#microsoft.graph.fileAttachment",
                    name: a.filename,
                    contentType: a.contentType ?? "application/octet-stream",
                    contentBytes: a.content.toString("base64"),
                  })),
                }
              : {}),
          },
          saveToSentItems: true,
        };

        const sendUrl = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailFrom)}/sendMail`;
        const res = await fetch(sendUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(errText || `graph_send_http_${res.status}`);
        }
        return { sent: true };
      } catch (e) {
        const error = (e as Error).message;
        logger.error(
          { err: error, to },
          "emailConfig: env-microsoft_graph send failed",
        );
        return { sent: false, error };
      }
    },
  };
}

/**
 * Log Super Admin env mail readiness at boot (no secrets).
 * Helps confirm AWS Secrets Manager keys match local .env behaviour.
 */
export function logSuperAdminEmailConfigStatus(): void {
  const provider = config.supAdminEmail;
  const mailFromSet = Boolean(config.mailFrom?.trim());
  if (!provider) {
    logger.warn(
      "emailConfig: Super Admin fallback inactive — set SUP_ADMIN_EMAIL (ses|smtp|microsoft) in env/Secrets Manager",
    );
    return;
  }
  const transport = superAdminEnvTransportFallback();
  logger.info(
    {
      provider,
      mode: transport.mode,
      mailFromConfigured: mailFromSet,
      smtpReady: isEnvSmtpReady(),
      sesRegionConfigured: Boolean(config.sesRegion),
      sesExplicitKeys: Boolean(
        config.sesAccessKeyId && config.sesSecretAccessKey,
      ),
      msGraphReady: isEnvMsGraphReady(config.mailFrom?.trim() || ""),
    },
    "emailConfig: Super Admin env fallback status",
  );
}

/**
 * Resolve the From display name from .env — no hardcoded brand string.
 * - override wins when provided
 * - else "{tenant} via {MAIL_BRAND_NAME}" when both set
 * - else MAIL_FROM_NAME
 * - else tenant display name alone
 */
export function resolveMailFromName(opts?: {
  tenantDisplayName?: string | null;
  override?: string | null;
}): string | undefined {
  const override = opts?.override?.trim();
  if (override) return override;

  const tenant = opts?.tenantDisplayName?.trim();
  const brand = config.mailBrandName?.trim();
  if (tenant && brand) return `${tenant} via ${brand}`;

  const fromName = config.mailFromName?.trim();
  if (fromName) return fromName;
  if (tenant) return tenant;
  return undefined;
}

/**
 * Super Admin platform email from .env.
 * Used when the tenant is on file-drop (`email_provider = none`) or its
 * chosen provider is incomplete. No UI — configure via SUP_ADMIN_EMAIL +
 * provider credentials in .env.
 */
function superAdminEnvTransportFallback(): EmailTransport {
  const provider = config.supAdminEmail;
  const mailFrom = config.mailFrom?.trim() || null;

  if (!provider) {
    logger.warn(
      "emailConfig: SUP_ADMIN_EMAIL unset — filedrop-only (set ses|smtp|microsoft in .env)",
    );
    return filedropOnlyTransport();
  }

  if (!mailFrom) {
    logger.warn(
      "emailConfig: MAIL_FROM unset — filedrop-only (required for Super Admin env mail)",
    );
    return filedropOnlyTransport();
  }

  if (provider === "ses") {
    if (!isEnvSesReady(mailFrom)) {
      logger.warn(
        "emailConfig: SUP_ADMIN_EMAIL=ses but AWS_REGION / MAIL_FROM incomplete — filedrop-only",
      );
      return filedropOnlyTransport();
    }
    return envSesTransport(mailFrom);
  }

  if (provider === "microsoft") {
    if (!isEnvMsGraphReady(mailFrom)) {
      logger.warn(
        "emailConfig: SUP_ADMIN_EMAIL=microsoft but AZURE_* / MAIL_FROM incomplete — filedrop-only",
      );
      return filedropOnlyTransport();
    }
    return envMsGraphTransport(mailFrom);
  }

  // smtp
  if (!isEnvSmtpReady()) {
    logger.warn(
      "emailConfig: SUP_ADMIN_EMAIL=smtp but SMTP_* incomplete (need HOST/PORT/USER/PASS) — filedrop-only",
    );
    return filedropOnlyTransport();
  }
  return envSmtpTransport(mailFrom);
}

/**
 * Resolve the active email transport for a tenant.
 * Priority: tenant SES / SMTP / Microsoft Graph (when complete)
 *        → Super Admin .env (SUP_ADMIN_EMAIL) when file-drop / incomplete
 *        → filedrop-only.
 */
export async function resolveEmailTransport(
  tdb: TenantDb,
): Promise<EmailTransport> {
  try {
    const settings = await getTenantEmailSettings(tdb);
    const mailFrom = settings.mail_from?.trim() || null;

    if (settings.email_provider === "ses") {
      const sesRow = await getSesSettings(tdb);
      if (isSesComplete(sesRow) && mailFrom) {
        return sesTransport(sesRow!, mailFrom);
      }
      logger.warn(
        "emailConfig: SES is active provider but config is incomplete — falling back to Super Admin env",
      );
    }

    if (settings.email_provider === "smtp") {
      const smtpRow = await getSmtpSettings(tdb);
      if (isSmtpComplete(smtpRow) && mailFrom) {
        return smtpTransport(smtpRow!, mailFrom);
      }
      logger.warn(
        "emailConfig: SMTP is active provider but config is incomplete — falling back to Super Admin env",
      );
    }

    if (settings.email_provider === "microsoft_graph") {
      const graphRow = await getMsGraphSettings(tdb);
      if (isMsGraphComplete(graphRow) && mailFrom) {
        return msGraphTransport(graphRow!, mailFrom);
      }
      logger.warn(
        "emailConfig: Microsoft Graph is active provider but config is incomplete — falling back to Super Admin env",
      );
    }
  } catch (e) {
    logger.error(
      { err: (e as Error).message },
      "emailConfig: failed to resolve tenant transport — falling back to Super Admin env",
    );
  }

  return superAdminEnvTransportFallback();
}

// ---------------------------------------------------------------------------
// Connection testers
// ---------------------------------------------------------------------------

export async function testSesConnection(opts: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const client = new SESv2Client({
      region: opts.region,
      credentials: {
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
      },
    });
    await client.send(new GetAccountCommand({}));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function testSmtpConnection(opts: {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
}): Promise<{ ok: boolean; error?: string }> {
  let transporter: Transporter | null = null;
  try {
    transporter = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      auth: { user: opts.username, pass: opts.password },
    });
    await transporter.verify();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    transporter?.close?.();
  }
}

export async function testMsGraphConnection(opts: {
  azureTenantId: string;
  clientId: string;
  clientSecret: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    await fetchMsGraphToken(opts);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Status helper
// ---------------------------------------------------------------------------

export async function getEmailTransportStatus(tdb: TenantDb): Promise<{
  mode: EmailTransportMode;
  mail_from: string | null;
  provider: EmailProvider;
}> {
  try {
    const settings = await getTenantEmailSettings(tdb);
    const mailFrom = settings.mail_from?.trim() || null;
    if (settings.email_provider === "ses") {
      const sesRow = await getSesSettings(tdb);
      if (isSesComplete(sesRow) && mailFrom) {
        return { mode: "ses", mail_from: mailFrom, provider: "ses" };
      }
    }
    if (settings.email_provider === "smtp") {
      const smtpRow = await getSmtpSettings(tdb);
      if (isSmtpComplete(smtpRow) && mailFrom) {
        return { mode: "smtp", mail_from: mailFrom, provider: "smtp" };
      }
    }
    if (settings.email_provider === "microsoft_graph") {
      const graphRow = await getMsGraphSettings(tdb);
      if (isMsGraphComplete(graphRow) && mailFrom) {
        return {
          mode: "microsoft_graph",
          mail_from: mailFrom,
          provider: "microsoft_graph",
        };
      }
    }
  } catch {
    /* fall through */
  }
  const envTransport = superAdminEnvTransportFallback();
  return {
    mode: envTransport.mode,
    mail_from: envTransport.mailFrom,
    provider: "none",
  };
}
