import type { TenantDb } from "../db/pg/tenantDb";

export interface AdoptionReportPeriod {
  start: Date;
  end: Date;
}

export interface AdoptionReport {
  period_start: string;
  period_end: string;
  generated_at: string;
  /** Enabled accounts (status 'active', the same rule login uses): the licensed seats in use. */
  total_users: number;
  active_users_in_period: number;
  new_users_in_period: number;
  dau: number;
  wau: number;
  mau: number;
  login_success_count: number;
  login_failure_count: number;
  login_trend: Array<{ date: string; count: number }>;
  feature_usage: Array<{ action: string; count: number }>;
  support_tickets: Array<{ issue_type: string; count: number }>;
  error_summary: Array<{ severity: string; count: number }>;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Computes the adoption/usage report for a tenant over an explicit,
 * caller-supplied period — live, on every call, no caching. Confirmed safe
 * at this project's real scale (~2k users, ~100 concurrent): every query
 * here filters on an indexed (tenant_id, date-column) pair (see
 * system_audit_log's idx_sal_tenant_time, system_error_log's
 * idx_sel_tenant_time, support_requests' idx_support_requests_tenant in
 * pg-migrations/001_baseline.sql and 027_audit_error_logs.sql), so this
 * is a handful of cheap indexed aggregate queries per request, not a
 * full-table scan. DAU/WAU/MAU are DELIBERATELY independent of `period` —
 * they're a fixed, always-trailing-from-now stickiness indicator, not a
 * property of whatever period the caller is browsing.
 */
export async function computeAdoptionReport(
  tenantDb: TenantDb,
  tenantId: number,
  period: AdoptionReportPeriod,
): Promise<AdoptionReport> {
  const { start, end } = period;

  // Disabled users can't be deleted, so they stay in the table; only enabled
  // accounts count towards the total (licence seats).
  const totalUsersRow = await tenantDb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM users WHERE status = 'active'",
  );

  // Only users who actually signed in during the period — enabled accounts
  // that never logged in are deliberately not reported (CMS-243).
  const activeUsersRow = await tenantDb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT actor_id) AS n FROM system_audit_log
      WHERE tenant_id = ? AND action = 'auth.login_success'
        AND occurred_at BETWEEN ? AND ?
        AND actor_id IN (SELECT id FROM users WHERE status != 'disabled')`,
    [tenantId, start.toISOString(), end.toISOString()],
  );

  const newUsersRow = await tenantDb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM users
      WHERE CAST(created_at AS timestamp) BETWEEN ? AND ?
        AND status != 'disabled'`,
    [start.toISOString(), end.toISOString()],
  );

  // DAU/WAU/MAU: fixed trailing windows from *now*, independent of `period`
  // (see module doc comment above).
  const activityWindow = async (days: number): Promise<number> => {
    const row = await tenantDb.get<{ n: number }>(
      `SELECT COUNT(DISTINCT actor_id) AS n FROM system_audit_log
        WHERE tenant_id = ? AND action = 'auth.login_success'
          AND occurred_at >= now() - make_interval(days => ?)
          AND actor_id IN (SELECT id FROM users WHERE status != 'disabled')`,
      [tenantId, days],
    );
    return row?.n ?? 0;
  };
  const dau = await activityWindow(1);
  const wau = await activityWindow(7);
  const mau = await activityWindow(30);

  const loginOutcomeRows = await tenantDb.all<{ action: string; n: number }>(
    `SELECT action, COUNT(*) AS n FROM system_audit_log
      WHERE tenant_id = ? AND action IN ('auth.login_success', 'auth.login_failure')
        AND occurred_at BETWEEN ? AND ?
      GROUP BY action`,
    [tenantId, start.toISOString(), end.toISOString()],
  );
  const loginSuccessCount = loginOutcomeRows.find((r) => r.action === "auth.login_success")?.n ?? 0;
  const loginFailureCount = loginOutcomeRows.find((r) => r.action === "auth.login_failure")?.n ?? 0;

  const loginTrendRows = await tenantDb.all<{ day: string; n: number }>(
    `SELECT to_char(occurred_at, 'YYYY-MM-DD') AS day, COUNT(DISTINCT actor_id) AS n
       FROM system_audit_log
      WHERE tenant_id = ? AND action = 'auth.login_success'
        AND occurred_at BETWEEN ? AND ?
      GROUP BY day`,
    [tenantId, start.toISOString(), end.toISOString()],
  );
  const loginTrendMap = new Map(loginTrendRows.map((r) => [r.day, r.n]));
  const login_trend: Array<{ date: string; count: number }> = [];
  const totalDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / MS_PER_DAY));
  for (let i = 0; i <= totalDays; i++) {
    const d = new Date(start.getTime() + i * MS_PER_DAY);
    const day = d.toISOString().slice(0, 10);
    login_trend.push({ date: day, count: loginTrendMap.get(day) ?? 0 });
  }

  const featureUsageRows = await tenantDb.all<{ action: string; n: number }>(
    `SELECT action, COUNT(*) AS n FROM system_audit_log
      WHERE tenant_id = ? AND occurred_at BETWEEN ? AND ?
        AND action IS NOT NULL
      GROUP BY action
      ORDER BY n DESC
      LIMIT 20`,
    [tenantId, start.toISOString(), end.toISOString()],
  );

  const supportTicketRows = await tenantDb.all<{ issue_type: string; n: number }>(
    `SELECT issue_type, COUNT(*) AS n FROM support_requests
      WHERE tenant_id = ? AND CAST(created_at AS timestamp) BETWEEN ? AND ?
      GROUP BY issue_type
      ORDER BY n DESC`,
    [tenantId, start.toISOString(), end.toISOString()],
  );

  const errorRows = await tenantDb.all<{ severity: string; n: number }>(
    `SELECT severity, COUNT(*) AS n FROM system_error_log
      WHERE tenant_id = ? AND occurred_at BETWEEN ? AND ?
      GROUP BY severity
      ORDER BY n DESC`,
    [tenantId, start.toISOString(), end.toISOString()],
  );

  return {
    period_start: start.toISOString(),
    period_end: end.toISOString(),
    generated_at: new Date().toISOString(),
    total_users: totalUsersRow?.n ?? 0,
    active_users_in_period: activeUsersRow?.n ?? 0,
    new_users_in_period: newUsersRow?.n ?? 0,
    dau,
    wau,
    mau,
    login_success_count: loginSuccessCount,
    login_failure_count: loginFailureCount,
    login_trend,
    feature_usage: featureUsageRows.map((r) => ({ action: r.action, count: r.n })),
    support_tickets: supportTicketRows.map((r) => ({ issue_type: r.issue_type, count: r.n })),
    error_summary: errorRows.map((r) => ({ severity: r.severity, count: r.n })),
  };
}
