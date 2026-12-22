import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import { sandboxSvgResponses } from "./lib/svgSandbox";
import { sandboxHtmlResponses } from "./lib/htmlSandbox";
import session from "express-session";
import pgSessionFactory from "connect-pg-simple";
import pinoHttp from "pino-http";
import * as Sentry from "@sentry/node";
import router from "./routes";
import agentRuntimeRouter from "./routes/agentRuntime.js";
import damPublicRouter from "./routes/dam/public";
import { logger } from "./lib/logger";
import { config } from "./config/env";
import { pool } from "./db/pg/index";
import { auditCaptureMiddleware } from "./middleware/auditCapture";
import { writeError } from "./services/errorLog";
import { ServerShuttingDownError, isShuttingDown } from "./lib/shutdown";

const PgSession = pgSessionFactory(session);

/** The original, unversioned mount. Kept forever — the frontend uses it. */
export const API_PREFIX = "/api";
/** The versioned alias. Same router; the documented path for new work. */
export const API_V1_PREFIX = "/api/v1";
/** Both mounts, longest-first so prefix-stripping matches /api/v1 before /api. */
export const API_PREFIXES = [API_V1_PREFIX, API_PREFIX] as const;

const app: Express = express();

// Replit's edge terminates TLS and forwards over HTTP with X-Forwarded-Proto.
// Without trust proxy, express-session sees the request as insecure and
// refuses to set a `secure: true` cookie in production — login succeeds but
// the cookie never reaches the browser, so every following request is 401.
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// M8: while draining for a restart, close each keep-alive connection after its
// response so the server can finish closing.
app.use((_req, res, next) => {
  if (isShuttingDown()) res.setHeader("Connection", "close");
  next();
});

app.use(helmet());
app.use(sandboxSvgResponses);
app.use(sandboxHtmlResponses);
app.use(cors());
// Authenticate service requests before parsing the bounded completion body.
app.use(API_PREFIXES.map((prefix) => `${prefix}/agent-runtime`), agentRuntimeRouter);
// PI documents carry whole section texts: a long PI (Keytruda is ~0.5 MB of
// section text) exceeds express's 100 KB default, both when a PI is saved with
// its sections and when sections are created from the PDF. Declared before the
// global parser, which skips a request this one has already parsed.
app.use("/api/admin/reference/pi-documents", express.json({ limit: "8mb" }));
// An email design (rows, blocks, rich text) outgrows the 100 KB default on save and preview.
app.use("/api/admin/email-layouts", express.json({ limit: "1mb" }));
// A CRM email body may hold up to 200,000 characters (migration 128's cap), which as JSON
// exceeds the 100 KB default on save, submit and preview.
app.use("/api/admin/email-templates", express.json({ limit: "1mb" }));
app.use("/api/admin/crm-email-templates", express.json({ limit: "1mb" }));
// Agent results carry reviewed PI text; match the existing PI import budget.
app.use(['/api/agent-jobs','/api/v1/agent-jobs'],express.json({limit:'8mb'}));
app.use(['/api/agent-studio','/api/v1/agent-studio'],express.json({limit:'1mb'}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    // Shared across every backend instance via Postgres (migration 032) —
    // the previous default (express-session's built-in MemoryStore) only
    // lives in one process's RAM, so a request landing on a different
    // instance behind a load balancer would see no session at all.
    store: new PgSession({ pool, tableName: "session" }),
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: config.isProduction,
      httpOnly: true,
      sameSite: "lax",
      maxAge: 24 * 60 * 60 * 1000,
    },
  }),
);

app.use(auditCaptureMiddleware);
// DAM share links and CDN delivery are deliberately unauthenticated and live
// outside /api — the share URL handed to an external reviewer is /dam/shared/…
app.use(damPublicRouter);

// The SAME router object, mounted at both paths — /api/v1 is an additive
// alias, not a migration.
//
// There are ~600 hardcoded "/api/..." literals across ~125 frontend files with
// no central base-URL constant, so making /api/v1 the only path would mean
// touching all of them for zero behavioural gain. Mounting twice costs one
// extra layer on the app's stack and makes /api/v1/... the documented path for
// anything new, while every existing /api/... call keeps working indefinitely.
//
// Both mounts share one router instance, so they cannot drift: a route added
// to routes/index.ts is reachable under both by construction. Routers are
// stateless with respect to their mount path (req.baseUrl differs; nothing in
// this codebase reads it), so the two mounts hit identical handlers.
//
// Order matters: the LONGER prefix is registered first. Express mounts match
// as a prefix (end: false), so /api would otherwise also match /api/v1/foo,
// hand the router "/v1/foo", find nothing, and only reach the real v1 mount by
// falling through. Mounting /api/v1 first makes each request match its own
// mount directly, and means a future route literally named "/v1/..." inside
// the router could never shadow the alias.
//
// API_PREFIXES is exported for scripts/check-openapi-coverage.ts, which folds
// the duplicate route entries back together.
app.use(API_V1_PREFIX, router);
app.use(API_PREFIX, router);

// Express 5 forwards rejected promises from async routes here.
app.use(
  (
    err: Error & { status?: number; statusCode?: number; code?: string },
    req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    // M8: a job asked for while the server drains for a restart — expected,
    // not an error worth logging or reporting.
    if (err instanceof ServerShuttingDownError) {
      if (!res.headersSent) res.status(503).json({ error: err.code, message: err.message });
      return;
    }
    const status = err.status ?? err.statusCode ?? 500;
    const isTimeout =
      /timeout/i.test(err.message) ||
      err.code === "ETIMEDOUT" ||
      err.message.includes("timeout exceeded when trying to connect");

    req.log?.error(
      {
        err: { message: err.message, code: err.code, stack: err.stack },
        path: req.path,
      },
      isTimeout ? "DB pool/connect timeout" : "Unhandled route error",
    );
    // No-op when SENTRY_DSN is unset (Sentry.init in instrument.ts never ran).
    // Context is passed explicitly per-call rather than via Sentry.setUser()
    // in middleware: this app is bundled into a single esbuild output, which
    // breaks @sentry/node's OpenTelemetry-based auto-instrumentation (it
    // relies on intercepting a real `require("express")`/`require("http")`
    // module load, which a bundled/inlined copy never triggers) — confirmed
    // by testing that Sentry.getCurrentScope().getUser() came back empty in
    // a route handler after Sentry.setUser() ran in earlier middleware.
    // Without that auto-instrumentation there's no reliable per-request
    // isolation scope either, so a middleware-level Sentry.setUser() call
    // risks bleeding one request's user into a concurrent request's error
    // report — passing context explicitly at the capture site avoids that
    // entirely, regardless of whether auto-instrumentation ever starts working.
    Sentry.captureException(err, {
      user: {
        id: (req.session?.userId ?? req.session?.adminId) != null
          ? String(req.session?.userId ?? req.session?.adminId)
          : undefined,
        tenant_id: (req.session?.tenantId ?? req.tenantId) != null
          ? String(req.session?.tenantId ?? req.tenantId)
          : undefined,
      },
    });
    void writeError({
      tenantId: req.session?.tenantId ?? req.tenantId ?? null,
      severity: isTimeout ? "warn" : "error",
      errorCode: isTimeout ? "db_timeout" : (err.code || "unhandled_exception"),
      message: err.message,
      stack: err.stack ?? null,
      httpStatus: isTimeout ? 503 : status,
      httpMethod: req.method,
      httpPath: req.originalUrl?.split("?")[0] ?? req.path,
      requestId: req.id != null ? String(req.id) : null,
      actorId: req.session?.userId ?? req.session?.adminId ?? null,
      actorType: req.session?.userType ?? "anonymous",
      source: "http",
    });
    (req as express.Request & { errorLogWritten?: boolean }).errorLogWritten = true;

    if (res.headersSent) return;
    if (isTimeout) {
      res.status(503).json({
        error: "db_busy",
        message: "Database is busy or unreachable; retry in a moment",
      });
      return;
    }
    res.status(status).json({
      error: status >= 500 ? "server_error" : err.message,
      message: config.isProduction && status >= 500 ? undefined : err.message,
    });
  },
);

export default app;
