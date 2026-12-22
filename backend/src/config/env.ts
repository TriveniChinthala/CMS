import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import {
  resolveAgentLocalActivation,
  resolveIsolatedAgentAwsEndpoint,
  resolveRegularAgentDeployment,
} from "../services/agentStudio/runtimeConfig.js";

/**
 * Centralized, validated environment configuration.
 *
 * 1. Loads `backend/.env` into process.env (does NOT override vars already set
 *    by the host / CI / `loadTestEnv` â€” platform secrets win).
 * 2. Validates once via Zod and exports typed `config`.
 *
 * Do not read `process.env` elsewhere under `src/`.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Bundled start: import.meta.url is dist/index.mjs â†’ look next to cwd / dist.
// Dev/tsx: import.meta.url is src/config/env.ts â†’ look up to backend/.
const envCandidates = [
  path.resolve(process.cwd(), ".env"),
  path.resolve(__dirname, ".env"),
  path.resolve(__dirname, "../.env"),
  path.resolve(__dirname, "../../.env"),
];
const envPath = envCandidates.find((p) => fs.existsSync(p));
if (envPath) {
  loadDotenv({
    path: envPath,
    // Already-set env (Replit secrets, systemd, tests) takes precedence over .env
    override: false,
  });
}

const emptyToUndef = (v: unknown) =>
  v === undefined || v === null || v === "" ? undefined : v;

const boolFromEnv = (defaultValue: boolean) =>
  z.preprocess(
    emptyToUndef,
    z
      .enum(["true", "false", "1", "0"])
      .optional()
      .transform((v) => {
        if (v === undefined) return defaultValue;
        return v === "true" || v === "1";
      }),
  );

const optionalString = z.preprocess(emptyToUndef, z.string().min(1).optional());

/** Where scripts/install-web-capture-chrome.sh puts the pinned Chrome for Testing (Linux). */
export const DEFAULT_WEB_CAPTURE_CHROME_PATH =
  "/opt/chrome-for-testing/chrome/linux-131.0.6778.204/chrome-linux64/chrome";

/**
 * Web capture's Chrome: WEB_CAPTURE_CHROME_PATH when set, else the install script's path if that
 * file exists. null = web capture off (WEB_CAPTURE_ENABLED=false/0 forces that).
 */
export function resolveWebCaptureChromePath(
  explicit: string | undefined,
  enabled: string | undefined,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  if (enabled === "false" || enabled === "0") return null;
  if (explicit) return explicit;
  return exists(DEFAULT_WEB_CAPTURE_CHROME_PATH) ? DEFAULT_WEB_CAPTURE_CHROME_PATH : null;
}

const rawSchema = z
  .object({
    NODE_ENV: z.preprocess(
      emptyToUndef,
      z.enum(["development", "production", "test"]).default("development"),
    ),
    LOG_LEVEL: z.preprocess(emptyToUndef, z.string().default("info")),

    // Optional at the field level so .superRefine can report ALL problems at once
    // (Zod skips refinements when required field parses fail).
    DATABASE_URL: z.preprocess(emptyToUndef, z.string().min(1).optional()),
    PORT: z.preprocess((v) => {
      const cleaned = emptyToUndef(v);
      if (cleaned === undefined) return undefined;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : cleaned;
    }, z.number().int().positive().optional()),

    SESSION_SECRET: optionalString,
    SUPERADMIN_PASSWORD: optionalString,

    // Super Admin platform email fallback (used when tenant is file-drop / none).
    // Values: ses | smtp | microsoft  (aliases: microsoft_graph, microsoftGraph)
    SUP_ADMIN_EMAIL: optionalString,

    SMTP_HOST: optionalString,
    SMTP_PORT: z.preprocess((v) => {
      const cleaned = emptyToUndef(v);
      if (cleaned === undefined) return undefined;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : cleaned;
    }, z.number().int().positive().optional()),
    SMTP_SECURE: boolFromEnv(false),
    SMTP_USER: optionalString,
    SMTP_PASS: optionalString,

    AWS_REGION: optionalString,
    AWS_ACCESS_KEY_ID: optionalString,
    AWS_SECRET_ACCESS_KEY: optionalString,
    // Shared From address for Super Admin env fallback (and SES templates).
    MAIL_FROM: optionalString,
    // Optional display name for From header (e.g. "Sciagen CMS").
    MAIL_FROM_NAME: optionalString,
    // Optional brand label for notification From: "{tenant} via {MAIL_BRAND_NAME}".
    MAIL_BRAND_NAME: optionalString,

    AZURE_TENANT_ID: optionalString,
    AZURE_CLIENT_ID: optionalString,
    AZURE_SECRET_VALUE: optionalString,

    // AWS CloudWatch Keys.
    AWS_CW_ACCESS_KEY_ID: optionalString,
    AWS_CW_SECRET_ACCESS_KEY: optionalString,
    AWS_CLOUDWATCH_LOG_GROUP: optionalString,
    AWS_CLOUDWATCH_LOG_STREAM: optionalString,

    // Sentry error monitoring. Optional â€” the app works unchanged without it
    // (see src/instrument.ts, which no-ops when this is unset). Read here too
    // so other code (e.g. an admin/status endpoint) can report whether it's
    // configured, without re-parsing process.env itself.
    SENTRY_DSN: optionalString,

    // Anthropic API key for the AI content-generation/scoring/localization/
    // repurposing assistants (Phases 2-3, 6-7). All of those features must
    // degrade gracefully (a clear "AI unavailable" response, never a crash)
    // when this is unset â€” see services/aiClient.ts.
    ANTHROPIC_API_KEY: optionalString,

    SUPPORT_REQUEST_EMAIL: optionalString,

    // ---------------------------------------------------------------------
    // Web Push (Roadmap #17, Mobile PWA).
    //
    // A VAPID keypair identifies THIS server to the browser push services
    // (FCM, Mozilla autopush, Apple). Generate one once per deployment and
    // keep it stable â€” rotating the public key invalidates every existing
    // subscription, and every user has to allow notifications again:
    //
    //   node -e "console.log(require('web-push').generateVAPIDKeys())"
    //
    // Then set in backend/.env (or the platform's secret store):
    //   VAPID_PUBLIC_KEY=<publicKey>     â€” also served to the browser by
    //                                      GET /api/push/public-key
    //   VAPID_PRIVATE_KEY=<privateKey>   â€” server-side only, never sent
    //   VAPID_SUBJECT=mailto:ops@your-domain  (or an https: URL)
    //
    // All three are optional, and push degrades the same way the other
    // third-party integrations here do (ANTHROPIC_API_KEY, SENTRY_DSN, the
    // backup bucket): with them unset the feature reports itself unconfigured
    // and no notification path changes behaviour. See services/pushNotifications.ts.
    // ---------------------------------------------------------------------
    VAPID_PUBLIC_KEY: optionalString,
    VAPID_PRIVATE_KEY: optionalString,
    VAPID_SUBJECT: optionalString,

    // ---------------------------------------------------------------------
    // Database backups (scripts/backup-db.ts + services/scheduler.ts).
    // Every one of these is optional: with none of them set the backup job is
    // OFF outside production, and when it does run without BACKUP_S3_BUCKET it
    // leaves the dump on local disk rather than failing â€” same "degrade, never
    // crash" contract the optional ffmpeg/Sentry/Anthropic integrations have.
    // ---------------------------------------------------------------------
    BACKUP_S3_BUCKET: optionalString,
    // Falls back to AWS_REGION when unset (see loadConfig).
    BACKUP_S3_REGION: optionalString,
    // Key prefix inside the bucket. Trailing slash normalized in loadConfig.
    BACKUP_S3_PREFIX: z.preprocess(emptyToUndef, z.string().default("backups/")),
    // Where dumps are written before upload, and where they STAY when no
    // bucket is configured. Defaults to backend/backups (see appPaths.ts).
    BACKUP_LOCAL_DIR: optionalString,
    // Days of dumps to keep on local disk. Daily dumps on an EC2 root volume
    // fill it otherwise; S3-side retention is handled by the bucket lifecycle
    // rule in terraform/backups.tf, not here.
    BACKUP_LOCAL_RETENTION_DAYS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().positive().default(7),
    ),
    // Whether the in-process nightly cron job runs at all. Defaults to
    // production-only: a developer's laptop should not shell out to pg_dump
    // every night just because the app happened to be running.
    BACKUP_ENABLED: z.preprocess(
      emptyToUndef,
      z.enum(["true", "false", "1", "0"]).optional(),
    ),

    SSO_BASE_URL: optionalString,
    PRE_MLR_API_URL: optionalString,
    REPLIT_DOMAINS: optionalString,

    WOCKHARDT_RESEED: z.preprocess(emptyToUndef, z.enum(["0", "1"]).optional()),
    SEED_ADMIN_EMAIL: z.preprocess(
      emptyToUndef,
      z.string().default("admin@sciagen.ai"),
    ),
    SEED_ADMIN_PW: z.preprocess(emptyToUndef, z.string().default("demo123")),
    SEED_API_BASE: z.preprocess(
      emptyToUndef,
      z.string().default("http://localhost:80"),
    ),
    SEED_TENANT_SLUG: z.preprocess(
      emptyToUndef,
      z.string().default("sciagen-ai"),
    ),

    PGPOOL_MAX: z.preprocess(
      emptyToUndef,
      // Documents page fires many parallel API calls; 10 is tight for RDS latency.
      z.coerce.number().int().positive().default(20),
    ),
    PGPOOL_IDLE_TIMEOUT_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().nonnegative().default(30_000),
    ),
    PGPOOL_CONNECTION_TIMEOUT_MS: z.preprocess(
      emptyToUndef,
      // Wait for a free pooled client (not only TCP connect). RDS + parallel
      // page loads need more than 5s or waiters surface as opaque 500s.
      z.coerce.number().int().nonnegative().default(30_000),
    ),
    // Defaults applied after parse (depends on NODE_ENV).
    PG_SSL: z.preprocess(emptyToUndef, z.enum(["true", "false", "1", "0"]).optional()),
    PG_SSL_REJECT_UNAUTHORIZED: boolFromEnv(true),

    // Publishing a CRM email template to Salesforce needs a public HTTPS address (PUBLIC_BASE_URL or the host the admin
    // used): Salesforce and the iPad download the template file from it and doctors open the documents on it. With a
    // missing, http or private address the publish is refused. "1" lets it through with a warning: for the test suite
    // and a developer's own machine against a test org only.
    CRM_ALLOW_PRIVATE_PUBLISH_URL: boolFromEnv(false),

    // ---------------------------------------------------------------------
    // DAM inline metadata extraction (services/dam/metadata-extractor.ts).
    // PDF parsing runs in a worker thread so a malformed file cannot freeze
    // the API; these bound how long/how big that work may get.
    // ---------------------------------------------------------------------
    // Hard wall-clock limit for one inline extraction. The worker is
    // terminated when it is exceeded and the upload proceeds without metadata.
    DAM_METADATA_TIMEOUT_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().positive().default(10_000),
    ),
    // Files larger than this (MB) skip inline PDF parsing; the asset is
    // flagged metadata_status=deferred and parsed by a background pass.
    DAM_INLINE_METADATA_MAX_MB: z.preprocess(
      emptyToUndef,
      z.coerce.number().positive().default(50),
    ),
    // Wall-clock limit for the background (deferred) pass. 0 disables it.
    DAM_DEFERRED_METADATA_TIMEOUT_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().nonnegative().default(120_000),
    ),
    // Max concurrent metadata worker threads; further jobs queue.
    DAM_METADATA_WORKER_CONCURRENCY: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().positive().default(2),
    ),
    // V8 old-generation heap cap per worker (MB). Exceeding it kills only
    // the worker (ERR_WORKER_OUT_OF_MEMORY), never the API process.
    DAM_METADATA_WORKER_MAX_HEAP_MB: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().positive().default(1024),
    ),

    // Platform app version (YYRQ.N). Env wins over root VERSION file at boot.
    APP_VERSION: optionalString,
    // Optional at parse; default true in production, false otherwise (see loadConfig).
    APP_VERSION_AUTO_SYNC: z.preprocess(
      emptyToUndef,
      z.enum(["true", "false", "1", "0"]).optional(),
    ),

    // Tracker M12: hourly removal of documents Upload multiple created whose
    // file never arrived (services/abandonedUploads.ts). On unless "false"/"0".
    ABANDONED_UPLOAD_CLEANUP_ENABLED: z.preprocess(
      emptyToUndef,
      z.enum(["true", "false", "1", "0"]).optional(),
    ),
    // How old such a document must be before the cleanup removes it.
    ABANDONED_UPLOAD_CLEANUP_AGE_HOURS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().min(1).default(24),
    ),

    // AI MLR review (services/mlrAiReview): the mlr-review service that runs
    // the 484-item checklist agents. Both unset = the feature is off.
    MLR_REVIEW_BASE_URL: optionalString,
    MLR_REVIEW_API_KEY: optionalString,
    // Upload timeout for review submissions (defaults to 10 minutes = 600000ms for large PDFs)
    MLR_REVIEW_TIMEOUT_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().min(10_000).default(600_000),
    ),

    // Web capture from a link (services/webCapture): path to the Chrome for Testing
    // 131 binary. Unset = the install script's default path when that file exists, else off.
    WEB_CAPTURE_CHROME_PATH: optionalString,
    // "false" or "0" keeps web capture off even where Chrome is installed.
    WEB_CAPTURE_ENABLED: optionalString,

    // Agent Studio SQS & artifact S3 configuration. Optional: when queue URLs
    // are unset, background SQS outbox dispatch and response polling remain off.
    AGENT_ISOLATED_TEST: boolFromEnv(false),
    // Local activation of the shared contracts recorded for local integration only.
    AGENT_LOCAL_ACTIVATION: boolFromEnv(false),
    AGENT_REGULAR_ACTIVATION: boolFromEnv(false),
    AGENT_REGULAR_TENANT_ID: z.preprocess(emptyToUndef, z.coerce.number().int().positive().optional()),
    AGENT_REGULAR_AWS_ACCOUNT_ID: optionalString,
    AGENT_REGULAR_NEW_JOBS_SINCE: optionalString,
    AGENT_REGULAR_TOOL_PINS: optionalString,
    AGENT_REGULAR_SOURCE_BUCKET: optionalString,
    AGENT_REGULAR_SOURCE_PREFIX_TEMPLATES: optionalString,
    AGENT_STAGE_LOCAL_PI_SOURCES: boolFromEnv(false),
    AGENT_REGULAR_VALIDATED_PI_APPROVED: boolFromEnv(false),
    AGENT_REGULAR_HARVEST_APPROVED: boolFromEnv(false),
    // Deterministic AI Designer double for isolated acceptance; honoured only
    // together with local activation (which is refused in production).
    AGENT_DESIGNER_FIXTURE: boolFromEnv(false),
    AGENT_LEGACY_HARVEST_FIXTURE_TENANT_ID: z.preprocess(emptyToUndef, z.coerce.number().int().positive().optional()),
    AGENT_WORKER_COMPLETION_SECRET: z.preprocess(emptyToUndef, z.string().min(32).optional()),
    AGENT_WORKER_COMPLETION_WORKER_ID: z.preprocess(emptyToUndef, z.string().trim().min(1).max(128).optional()),
    AGENT_WORKER_COMPLETION_TENANT_ID: z.preprocess(emptyToUndef, z.coerce.number().int().positive().optional()),
    AGENT_ISOLATED_AWS_ENDPOINT_URL: optionalString,
    AWS_EC2_METADATA_DISABLED: optionalString,
    AGENT_PIN_S3_VERSIONS: z.preprocess(emptyToUndef, z.enum(["true", "false"]).default("false")),
    AGENT_VERIFY_SOURCE_SHA256: z.preprocess(emptyToUndef, z.enum(["true", "false"]).default("false")),
    AGENT_REQUESTS_QUEUE_URL: optionalString,
    AGENT_RESPONSES_QUEUE_URL: optionalString,
    AGENT_JOB_COMPLETION_MODE: z.enum(["sqs", "database"]).default("sqs"),
    AGENT_SQS_REGION: optionalString,
    AGENT_ARTIFACTS_S3_BUCKET: optionalString,
    AGENT_ARTIFACTS_S3_PREFIX: z.preprocess(emptyToUndef, z.string().default("agent-artifacts/")),
    AGENT_DISPATCHER_POLL_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().min(500).default(5000),
    ),
    AGENT_CONSUMER_POLL_MS: z.preprocess(
      emptyToUndef,
      z.coerce.number().int().min(500).default(5000),
    ),
  })
  .superRefine((data, ctx) => {
    if (!data.DATABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["DATABASE_URL"],
        message: "DATABASE_URL is required",
      });
    }
    if (data.PORT === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PORT"],
        message: "PORT is required",
      });
    } else if (!Number.isInteger(data.PORT) || data.PORT <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PORT"],
        message: "PORT must be a positive integer",
      });
    }
    if (data.NODE_ENV === "production" && !data.SESSION_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SESSION_SECRET"],
        message: "SESSION_SECRET is required in production",
      });
    }
    if (data.NODE_ENV === "production" && !data.SUPERADMIN_PASSWORD) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SUPERADMIN_PASSWORD"],
        message: "SUPERADMIN_PASSWORD is required in production",
      });
    }
  });

const DEV_SESSION_SECRET = "dev-secret-do-not-use-in-production";
const DEV_SUPERADMIN_PASSWORD = "Admin@123";

/** Platform Super Admin email provider chosen via .env (not UI). */
export type SupAdminEmailProvider = "ses" | "smtp" | "microsoft";

/**
 * Normalize SUP_ADMIN_EMAIL values.
 * Accepts: ses | smtp | microsoft | microsoft_graph | microsoftGraph | SES
 */
export function parseSupAdminEmailProvider(
  raw: string | undefined | null,
): SupAdminEmailProvider | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (v === "ses") return "ses";
  if (v === "smtp") return "smtp";
  if (
    v === "microsoft" ||
    v === "microsoft_graph" ||
    v === "microsoftgraph"
  ) {
    return "microsoft";
  }
  return null;
}

function formatEnvErrors(error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const key = issue.path.length ? String(issue.path[0]) : "(config)";
    return `${key}: ${issue.message}`;
  });
  // De-dupe while preserving order
  const unique = [...new Set(lines)];
  return `Invalid environment configuration:\n  - ${unique.join("\n  - ")}`;
}

/** Strip trailing slashes and an accidental `/docs` Swagger suffix from a service URL. */
export function normalizeServiceBaseUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\/+$/, "").replace(/\/docs$/i, "");
  return cleaned || null;
}

function loadConfig() {
  const parsed = rawSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(formatEnvErrors(parsed.error));
  }
  const e = parsed.data;
  const mlrReviewUrl =
    normalizeServiceBaseUrl(e.MLR_REVIEW_BASE_URL) ??
    normalizeServiceBaseUrl(e.PRE_MLR_API_URL);

  let sessionSecret = e.SESSION_SECRET;
  let usedDevSessionSecret = false;
  if (!sessionSecret) {
    sessionSecret = DEV_SESSION_SECRET;
    usedDevSessionSecret = true;
    // Visible warning â€” config must not import logger (load-order / cycles).
    console.warn(
      "[config] WARNING: SESSION_SECRET unset â€” using insecure development default. Set SESSION_SECRET before any non-local deployment.",
    );
  }

  let superAdminPassword = e.SUPERADMIN_PASSWORD;
  if (!superAdminPassword) {
    superAdminPassword = DEV_SUPERADMIN_PASSWORD;
    console.warn(
      "[config] WARNING: SUPERADMIN_PASSWORD unset â€” using insecure development default. Set SUPERADMIN_PASSWORD before any non-local deployment.",
    );
  }

  // Default false (local/dev). Hosted Postgres (RDS/Neon/Supabase) needs PG_SSL=true.
  const sslEnabled =
    e.PG_SSL === undefined ? false : e.PG_SSL === "true" || e.PG_SSL === "1";

  const smtpHost = e.SMTP_HOST ?? null;
  const smtpUser = e.SMTP_USER ?? null;
  const smtpPass = e.SMTP_PASS ? e.SMTP_PASS.replace(/\s+/g, "") : null;

  // Explicit chooser only â€” no silent provider default.
  const supAdminEmail: SupAdminEmailProvider | null =
    parseSupAdminEmailProvider(e.SUP_ADMIN_EMAIL);
  const isolatedAgentEndpoint = resolveIsolatedAgentAwsEndpoint({
    nodeEnv: e.NODE_ENV,
    isolatedTest: e.AGENT_ISOLATED_TEST,
    endpoint: e.AGENT_ISOLATED_AWS_ENDPOINT_URL ?? null,
    metadataDisabled: e.AWS_EC2_METADATA_DISABLED === "true",
  });
  let legacyHarvestFixtureTenantId: number | null = null;
  if (isolatedAgentEndpoint && e.AGENT_LOCAL_ACTIVATION && !e.AGENT_REGULAR_ACTIVATION && e.AGENT_LEGACY_HARVEST_FIXTURE_TENANT_ID) {
    const database = new URL(e.DATABASE_URL as string);
    if (database.hostname !== "127.0.0.1" || database.pathname !== "/cms_agent_int003c_test") {
      throw new Error("The legacy Harvest fixture requires the dedicated loopback development database.");
    }
    legacyHarvestFixtureTenantId = e.AGENT_LEGACY_HARVEST_FIXTURE_TENANT_ID;
  }

  return {
    nodeEnv: e.NODE_ENV,
    isProduction: e.NODE_ENV === "production",
    logLevel: e.LOG_LEVEL,

    databaseUrl: e.DATABASE_URL as string,
    port: e.PORT as number,
    sessionSecret,
    usedDevSessionSecret,
    superAdminPassword,

    /** Active Super Admin env mail provider (null = no platform fallback). */
    supAdminEmail,

    smtpHost,
    smtpPort: e.SMTP_PORT as number | undefined,
    smtpSecure: e.SMTP_SECURE === undefined ? false : e.SMTP_SECURE,
    smtpUser,
    smtpPass,

    sesRegion: e.AWS_REGION ?? null,
    sesAccessKeyId: e.AWS_ACCESS_KEY_ID ?? null,
    sesSecretAccessKey: e.AWS_SECRET_ACCESS_KEY
      ? e.AWS_SECRET_ACCESS_KEY.replace(/\s+/g, "")
      : null,
    mailFrom: e.MAIL_FROM ?? null,
    mailFromName: e.MAIL_FROM_NAME ?? null,
    mailBrandName: e.MAIL_BRAND_NAME ?? null,

    azureTenantId: e.AZURE_TENANT_ID ?? null,
    azureClientId: e.AZURE_CLIENT_ID ?? null,
    azureSecretId: e.AZURE_SECRET_VALUE ?? null,

    awsCloudWatchKeyId: e.AWS_CW_ACCESS_KEY_ID ?? null,
    awsCloudWatchSecretId: e.AWS_CW_SECRET_ACCESS_KEY ?? null,
    awsCloudWatchLogGroup: e.AWS_CLOUDWATCH_LOG_GROUP ?? null,
    awsCloudWatchLogStream: e.AWS_CLOUDWATCH_LOG_STREAM ?? null,

    sentryDsn: e.SENTRY_DSN ?? null,
    anthropicApiKey: e.ANTHROPIC_API_KEY ?? null,

    supportRequestEmail: e.SUPPORT_REQUEST_EMAIL ?? null,

    // Web Push. `subject` defaults to a mailto the push services accept as a
    // contact of last resort; a deployment should set its own.
    webPush: {
      publicKey: e.VAPID_PUBLIC_KEY ?? null,
      privateKey: e.VAPID_PRIVATE_KEY ?? null,
      subject: e.VAPID_SUBJECT ?? "mailto:support@sciagen.ai",
    },

    backup: {
      /** null = no S3 destination configured; dumps stay on local disk. */
      s3Bucket: e.BACKUP_S3_BUCKET ?? null,
      // Region falls back to the account-wide AWS_REGION already used by SES.
      s3Region: e.BACKUP_S3_REGION ?? e.AWS_REGION ?? null,
      s3Prefix: e.BACKUP_S3_PREFIX.endsWith("/")
        ? e.BACKUP_S3_PREFIX
        : `${e.BACKUP_S3_PREFIX}/`,
      /** null = use the default backend/backups directory (appPaths.ts). */
      localDir: e.BACKUP_LOCAL_DIR ?? null,
      localRetentionDays: e.BACKUP_LOCAL_RETENTION_DAYS,
      enabled:
        e.BACKUP_ENABLED === undefined
          ? e.NODE_ENV === "production"
          : e.BACKUP_ENABLED === "true" || e.BACKUP_ENABLED === "1",
    },

    ssoBaseUrl: e.SSO_BASE_URL ?? null,
    /** null = no Pre-MLR service configured. */
    preMlrApiUrl: mlrReviewUrl,
    replitDomains: e.REPLIT_DOMAINS ?? null,

    wockhardtReseed: e.WOCKHARDT_RESEED === "1",
    seed: {
      adminEmail: e.SEED_ADMIN_EMAIL,
      adminPassword: e.SEED_ADMIN_PW,
      apiBase: e.SEED_API_BASE,
      tenantSlug: e.SEED_TENANT_SLUG,
    },

    pg: {
      maxConnections: e.PGPOOL_MAX,
      idleTimeoutMs: e.PGPOOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMs: e.PGPOOL_CONNECTION_TIMEOUT_MS,
      ssl: sslEnabled
        ? { rejectUnauthorized: e.PG_SSL_REJECT_UNAUTHORIZED }
        : undefined as undefined | { rejectUnauthorized: boolean },
      sslEnabled,
      sslRejectUnauthorized: e.PG_SSL_REJECT_UNAUTHORIZED,
    },

    damMetadata: {
      timeoutMs: e.DAM_METADATA_TIMEOUT_MS,
      inlineMaxBytes: Math.round(e.DAM_INLINE_METADATA_MAX_MB * 1024 * 1024),
      deferredTimeoutMs: e.DAM_DEFERRED_METADATA_TIMEOUT_MS,
      workerConcurrency: e.DAM_METADATA_WORKER_CONCURRENCY,
      workerMaxHeapMb: e.DAM_METADATA_WORKER_MAX_HEAP_MB,
    },

    // Deploy-time app version. Auto-sync defaults on in production.
    appVersion: e.APP_VERSION ?? null,
    appVersionAutoSync:
      e.APP_VERSION_AUTO_SYNC === undefined
        ? e.NODE_ENV === "production"
        : e.APP_VERSION_AUTO_SYNC === "true" || e.APP_VERSION_AUTO_SYNC === "1",

    /** Publish a CRM email template although this CMS has no public HTTPS address (warning instead of refusal). */
    crmAllowPrivatePublishUrl: e.CRM_ALLOW_PRIVATE_PUBLISH_URL,

    webCapture: {
      /** null = web capture is off. */
      chromePath: resolveWebCaptureChromePath(e.WEB_CAPTURE_CHROME_PATH, e.WEB_CAPTURE_ENABLED),
    },

    abandonedUploadCleanup: {
      enabled: e.ABANDONED_UPLOAD_CLEANUP_ENABLED !== "false" && e.ABANDONED_UPLOAD_CLEANUP_ENABLED !== "0",
      ageHours: e.ABANDONED_UPLOAD_CLEANUP_AGE_HOURS,
    },

    mlrReview: {
      /** null = AI MLR review is off. */
      baseUrl: mlrReviewUrl,
      apiKey: e.MLR_REVIEW_API_KEY ?? null,
      timeoutMs: e.MLR_REVIEW_TIMEOUT_MS,
    },

    agentStudio: {
      regular: resolveRegularAgentDeployment({
        enabled: e.AGENT_REGULAR_ACTIVATION,
        isolated: e.AGENT_ISOLATED_TEST || e.AGENT_LOCAL_ACTIVATION || !!e.AGENT_ISOLATED_AWS_ENDPOINT_URL,
        account: e.AGENT_REGULAR_AWS_ACCOUNT_ID, tenant: e.AGENT_REGULAR_TENANT_ID,
        since: e.AGENT_REGULAR_NEW_JOBS_SINCE, pins: e.AGENT_REGULAR_TOOL_PINS,
        sourceBucket: e.AGENT_REGULAR_SOURCE_BUCKET, prefixTemplates: e.AGENT_REGULAR_SOURCE_PREFIX_TEMPLATES,
        requests: e.AGENT_REQUESTS_QUEUE_URL, responses: e.AGENT_RESPONSES_QUEUE_URL,
        completionMode: e.AGENT_JOB_COMPLETION_MODE,
        region: e.AGENT_SQS_REGION ?? e.AWS_REGION,
        pinSources: e.AGENT_PIN_S3_VERSIONS === "true", verifySources: e.AGENT_VERIFY_SOURCE_SHA256 === "true",
      }),
      stageLocalPiSources: e.AGENT_STAGE_LOCAL_PI_SOURCES,
      regularValidatedPiApproved: e.AGENT_REGULAR_VALIDATED_PI_APPROVED,
      regularHarvestApproved: e.AGENT_REGULAR_HARVEST_APPROVED,
      isolatedAwsEndpoint: isolatedAgentEndpoint,
      isolatedTest: e.AGENT_ISOLATED_TEST,
      localActivation: resolveAgentLocalActivation({
        nodeEnv: e.NODE_ENV,
        isolatedTest: e.AGENT_ISOLATED_TEST,
        requested: e.AGENT_LOCAL_ACTIVATION,
      }),
      designerFixture:
        e.AGENT_DESIGNER_FIXTURE &&
        resolveAgentLocalActivation({
          nodeEnv: e.NODE_ENV,
          isolatedTest: e.AGENT_ISOLATED_TEST,
          requested: e.AGENT_LOCAL_ACTIVATION,
        }),
      legacyHarvestFixtureTenantId,
      pinS3Versions: e.AGENT_PIN_S3_VERSIONS === "true",
      verifySourceSha256: e.AGENT_VERIFY_SOURCE_SHA256 === "true",
      requestsQueueUrl: e.AGENT_REQUESTS_QUEUE_URL ?? null,
      responsesQueueUrl: e.AGENT_RESPONSES_QUEUE_URL ?? null,
      completionMode: e.AGENT_JOB_COMPLETION_MODE,
      sqsRegion: e.AGENT_SQS_REGION ?? e.AWS_REGION ?? null,
      artifactsBucket: e.AGENT_ARTIFACTS_S3_BUCKET ?? null,
      artifactsPrefix: e.AGENT_ARTIFACTS_S3_PREFIX.endsWith("/")
        ? e.AGENT_ARTIFACTS_S3_PREFIX
        : `${e.AGENT_ARTIFACTS_S3_PREFIX}/`,
      dispatcherPollMs: e.AGENT_DISPATCHER_POLL_MS,
      consumerPollMs: e.AGENT_CONSUMER_POLL_MS,
      workerCompletionSecret: e.AGENT_WORKER_COMPLETION_SECRET ?? null,
      workerCompletionWorkerId: e.AGENT_WORKER_COMPLETION_WORKER_ID ?? null,
      workerCompletionTenantId: e.AGENT_WORKER_COMPLETION_TENANT_ID ?? null,
    },
  } as const;
}

export type AppConfig = ReturnType<typeof loadConfig>;

export const config: AppConfig = loadConfig();
