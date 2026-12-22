import { db as sharedDb, type Db } from "../db/pg/index";
import { logger } from "../lib/logger";

export interface ErrorLogEntry {
  tenantId?: number | null;
  severity?: "error" | "fatal" | "warn";
  errorCode?: string | null;
  message?: string | null;
  stack?: string | null;
  httpStatus?: number | null;
  httpMethod?: string | null;
  httpPath?: string | null;
  requestId?: string | null;
  actorId?: number | null;
  actorType?: string | null;
  source?: "http" | "job" | "startup" | "frontend" | "scheduler";
}

/**
 * Persist an application error. Fail-open — never throws to the caller.
 */
export async function writeError(entry: ErrorLogEntry, rawDb: Db = sharedDb): Promise<number> {
  try {
    const r = await rawDb.run(
      `INSERT INTO system_error_log
         (tenant_id, occurred_at, severity, error_code, message, stack,
          http_status, http_method, http_path, request_id,
          actor_id, actor_type, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.tenantId ?? null,
        new Date().toISOString(),
        entry.severity ?? "error",
        entry.errorCode ?? null,
        (entry.message ?? "").slice(0, 4000) || "Application error",
        entry.stack ? entry.stack.slice(0, 16000) : null,
        entry.httpStatus ?? null,
        entry.httpMethod ?? null,
        entry.httpPath ?? null,
        entry.requestId ?? null,
        entry.actorId ?? null,
        entry.actorType ?? null,
        entry.source ?? "http",
      ],
    );
    return Number(r.lastInsertRowid);
  } catch (err) {
    logger.error({ err, errorCode: entry.errorCode }, "error log write failed");
    try {
      await sharedDb.run(
        `INSERT INTO audit_outbox (kind, payload) VALUES ('error', ?::jsonb)`,
        [JSON.stringify(entry)],
      );
    } catch {
      /* last resort — already logged */
    }
    return 0;
  }
}
