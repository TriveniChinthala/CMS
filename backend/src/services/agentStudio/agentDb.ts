import { writeAudit } from "../audit.js";
import { db as rawDb, withTransaction, type Db } from "../../db/pg/index.js";

/**
 * Validate that a tenant ID is a positive integer derived from trusted session
 * or server-side record context (never directly from request input).
 */
export function assertValidTenantId(tenantId: number): number {
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    throw new Error(`Invalid agent tenant_id: ${String(tenantId)}`);
  }
  return tenantId;
}

/**
 * Bind PostgreSQL transaction-local `app.current_tenant_id` GUC using
 * parameterized `set_config(..., true)` so RLS policies on `agent.*` tables
 * and scoped views (`agent.v_claims`, `agent.v_pi_sections`) enforce strict
 * tenant isolation.
 */
export async function setAgentTenantContext(
  tx: Db,
  tenantId: number,
): Promise<void> {
  const validId = assertValidTenantId(tenantId);
  await tx.get("SELECT set_config('app.current_tenant_id', ?, true)", [
    String(validId),
  ]);
}

/**
 * Execute `fn` inside a PostgreSQL transaction bound to `tenantId`.
 * All `agent.*` tables use UUID PKs and `jsonb` columns, so queries bypass
 * `tenantDb`'s SQL AST rewriter and instead rely on BOTH:
 *   1. `app.current_tenant_id` (PostgreSQL FORCE ROW LEVEL SECURITY), and
 *   2. Explicit `tenant_id = ?` predicates in every query (defense in depth when
 *      the CMS backend connects as the table owner/superuser role).
 */
export async function withAgentTx<T>(
  tenantId: number,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  const validId = assertValidTenantId(tenantId);
  return withTransaction(async (tx) => {
    await setAgentTenantContext(tx, validId);
    return fn(tx);
  });
}

/**
 * Execute a system-level transaction (e.g. outbox dispatcher or response
 * consumer before tenant_id is resolved from the event/job row). Callers MUST
 * call `setAgentTenantContext(tx, row.tenant_id)` before querying tenant-scoped
 * `agent.*` tables under non-superuser roles or views.
 */
export async function withAgentSystemTx<T>(
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  return withTransaction(fn);
}

export { rawDb as agentRawDb };
/** Required state changes cannot succeed when the shared fail-open audit helper fails. */
export async function writeRequiredAgentAudit(
  tx: Db,
  entry: Parameters<typeof writeAudit>[1],
): Promise<number> {
  const id = await writeAudit(tx, entry);
  if (!id) throw new Error("agent_audit_write_failed");
  // chainRow also catches errors; verify PostgreSQL did not enter an aborted state.
  await tx.get("SELECT 1 AS audit_transaction_healthy");
  return id;
}
