import { apiFetch } from "@/lib/api";

export interface PlatformStats {
  total_tenants: number;
  active_tenants: number;
  inactive_tenants: number;
  total_users: number;
  total_documents: number;
}

export interface PlatformTenant {
  id: number;
  name: string;
  display_name: string | null;
  slug: string;
  logo_path: string | null;
  logo_display_name: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  tagline: string | null;
  status: string;
  created_at: string;
  updated_at: string | null;
  // CMS-101: super-admin-set cap on this tenant's user count. null = unlimited.
  max_users: number | null;
  // CMS-173: promotes PI Documents + Claims Library to top-level nav.
  promote_pi_claims_nav: boolean;
  // CMS-234: whether this tenant's own tenant-admins can see the Adoption
  // & Usage Report tab (super-admins can always see every tenant's report
  // regardless of this flag).
  adoption_report_enabled: boolean;
  // CMS-264: newer menu items switched on for this tenant (lib/tenantMenu.ts).
  enabled_menu_items: string[];
  /** Super-admin release control for AI-assisted claim harvesting. */
  harvest_claims_enabled: boolean;
  user_count?: number;
  document_count?: number;
  admin_name?: string | null;
  admin_email?: string | null;
}

export interface TenantDetailResponse {
  tenant: PlatformTenant;
  admin: { name: string | null; email: string } | null;
  app_version?: {
    assigned: {
      version: string;
      display_label: string;
      assignment_mode: "manual" | "system";
      notes: string | null;
      updated_at: string;
    } | null;
    effective: {
      version: string;
      display_label: string;
      scope: "tenant" | "platform";
      source: string;
    } | null;
  };
}

export function fetchStats() {
  return apiFetch<PlatformStats>("/api/platform/stats");
}

export function fetchTenants() {
  return apiFetch<{ tenants: PlatformTenant[] }>("/api/platform/tenants");
}

export function fetchTenant(id: number) {
  return apiFetch<TenantDetailResponse>(`/api/platform/tenants/${id}`);
}

export interface TenantUser {
  id: number;
  email: string;
  name: string;
  status: string;
  roles: string | null;
}

export function fetchTenantUsers(id: number) {
  return apiFetch<{ users: TenantUser[] }>(`/api/platform/tenants/${id}/users`);
}

export function impersonateTenantUser(tenantId: number, userId: number) {
  return apiFetch<{ ok: true }>(`/api/platform/tenants/${tenantId}/impersonate`, {
    method: "POST",
    body: JSON.stringify({ user_id: userId }),
  });
}

export function exitImpersonation() {
  return apiFetch<{ ok: true }>("/api/auth/impersonation/exit", { method: "POST" });
}

export interface CreateTenantInput {
  name: string;
  display_name: string;
  slug: string;
  primary_color?: string;
  secondary_color?: string;
  tagline?: string;
  admin_name: string;
  admin_email: string;
  admin_password: string;
}

export function createTenant(input: CreateTenantInput) {
  return apiFetch<TenantDetailResponse>("/api/platform/tenants", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface UpdateTenantInput {
  name: string;
  display_name: string;
  primary_color?: string;
  secondary_color?: string;
  tagline?: string;
  // CMS-101: omit or null to leave unlimited.
  max_users?: number | null;
  promote_pi_claims_nav?: boolean;
  adoption_report_enabled?: boolean;
  enabled_menu_items?: string[];
  harvest_claims_enabled?: boolean;
}

export function updateTenant(id: number, input: UpdateTenantInput) {
  return apiFetch<{ tenant: PlatformTenant }>(`/api/platform/tenants/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function setTenantStatus(id: number, status: "active" | "inactive") {
  return apiFetch<{ tenant: PlatformTenant }>(`/api/platform/tenants/${id}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

export async function uploadTenantLogo(id: number, file: File) {
  const fd = new FormData();
  fd.append("logo", file);
  const res = await fetch(`/api/platform/tenants/${id}/logo`, {
    method: "POST",
    credentials: "include",
    body: fd,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: "upload_failed" }));
    throw new Error(typeof err?.error === "string" ? err.error : "upload_failed");
  }
  return (await res.json()) as { tenant: PlatformTenant };
}

export function tenantLogoUrl(t: Pick<PlatformTenant, "id" | "logo_path">) {
  return t.logo_path ? `/api/tenants/${t.id}/logo` : null;
}

export type AppVersionSource = "manual" | "auto" | "seed";

export interface AppVersionCurrent {
  version: string;
  display_label: string;
  source: AppVersionSource;
  notes: string | null;
  updated_by: number | null;
  updated_at: string;
}

export interface AppVersionHistoryItem {
  id: number;
  version: string;
  display_label: string;
  source: AppVersionSource;
  notes: string | null;
  changed_by: number | null;
  changed_at: string;
}

export interface AssignedTenantRef {
  tenant_id: number;
  tenant_name: string;
  tenant_slug: string;
  assignment_mode: "manual" | "system";
}

/** Platform Admin timeline: system rows + every tenant assignment with markers. */
export interface CombinedVersionHistoryItem {
  key: string;
  scope: "platform" | "tenant";
  version: string;
  display_label: string;
  source: string;
  notes: string | null;
  changed_at: string;
  tenant_id: number | null;
  tenant_name: string | null;
  tenant_slug: string | null;
  assigned_tenants: AssignedTenantRef[];
}

export interface TenantVersionHistoryItem {
  id: number;
  tenant_id: number;
  version: string;
  display_label: string;
  assignment_mode: "manual" | "system";
  system_history_id: number | null;
  notes: string | null;
  changed_by: number | null;
  changed_at: string;
}

export interface AppVersionResponse {
  current: AppVersionCurrent;
  /** Platform-only rows — used by “Fetch system version” dropdown. */
  history: AppVersionHistoryItem[];
  /** Full timeline including tenant creates/assignments with tenant markers. */
  combined_history: CombinedVersionHistoryItem[];
}

/** Public (session-aware) — used by tenant sidebar. */
export function fetchPublicAppVersion(tenantSlug?: string | null) {
  return apiFetch<{
    version: string;
    display_label: string;
    source: string;
    scope: "tenant" | "platform";
    assignment_mode: "manual" | "system" | null;
    updated_at: string;
  }>(tenantSlug ? `/api/app-version?tenant=${encodeURIComponent(tenantSlug)}` : "/api/app-version");
}

/** Tenant-isolated assignment history (never other tenants). */
export function fetchTenantAppVersionHistory() {
  return apiFetch<{
    current: {
      version: string;
      display_label: string;
      source: string;
      scope: "tenant" | "platform";
      assignment_mode: "manual" | "system" | null;
      updated_at: string;
    };
    platform_version: { version: string; display_label: string } | null;
    history: TenantVersionHistoryItem[];
  }>("/api/app-version/history");
}

export function fetchPlatformAppVersion() {
  return apiFetch<AppVersionResponse>("/api/platform/app-version");
}

export function setPlatformAppVersion(input: { version: string; notes?: string }) {
  return apiFetch<AppVersionResponse>("/api/platform/app-version", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export interface TenantVersionRow {
  tenant_id: number;
  tenant_name: string;
  tenant_slug: string;
  tenant_status: string;
  version: string | null;
  display_label: string | null;
  assignment_mode: "manual" | "system" | null;
  notes: string | null;
  updated_at: string | null;
  effective_version: string;
  effective_display_label: string;
  effective_assignment_mode: "manual" | "system" | "platform";
  effective_updated_at: string;
}

export function fetchTenantAppVersions() {
  return apiFetch<{ tenants: TenantVersionRow[] }>("/api/platform/app-version/tenants");
}

export function fetchPlatformTenantVersionHistory(tenantId: number) {
  return apiFetch<{
    tenant: { id: number; name: string; slug: string };
    assignment: {
      tenant_id: number;
      version: string;
      display_label: string;
      assignment_mode: "manual" | "system";
      notes: string | null;
      updated_at: string;
    } | null;
    platform_version: { version: string; display_label: string } | null;
    history: TenantVersionHistoryItem[];
  }>(`/api/platform/app-version/tenants/${tenantId}/history`);
}

export function assignTenantAppVersion(
  tenantId: number,
  input: {
    mode: "manual" | "system";
    version?: string;
    system_history_id?: number;
    notes?: string;
  },
) {
  return apiFetch<{
    assignment: {
      tenant_id: number;
      version: string;
      display_label: string;
      assignment_mode: "manual" | "system";
      system_history_id: number | null;
      notes: string | null;
      updated_at: string;
    };
  }>(`/api/platform/app-version/tenants/${tenantId}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function clearTenantAppVersion(tenantId: number) {
  return apiFetch<{ ok: true }>(`/api/platform/app-version/tenants/${tenantId}`, {
    method: "DELETE",
  });
}

export interface PlatformAdoptionSnapshot {
  period_start: string;
  period_end: string;
  generated_at: string;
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

export interface PlatformTenantStorageGroup {
  key: string;
  bytes: number;
  objects: number;
}

export interface PlatformStorageObjectRow {
  key: string;
  size: number;
  last_modified: string | null;
}

export interface PlatformTenantStorageResponse {
  configured?: boolean;
  s3: {
    bucket_name: string;
    region: string;
    access_key_id: string;
    path_prefix: string;
    enabled: boolean;
    has_secret_access_key: boolean;
    updated_at: string | null;
  } | null;
  usage: {
    total_bytes: number;
    total_objects: number;
    groups: PlatformTenantStorageGroup[];
  } | null;
  objects: PlatformStorageObjectRow[];
  usage_error?: string;
  objects_error?: string;
}

export function fetchPlatformTenantAdoption(tenantId: number, start: string, end: string) {
  return apiFetch<PlatformAdoptionSnapshot>(`/api/platform/tenants/${tenantId}/adoption?start=${start}&end=${end}`);
}

export function fetchPlatformTenantStorage(tenantId: number, opts?: { summary?: boolean }) {
  const q = opts?.summary ? "?summary=1" : "";
  return apiFetch<PlatformTenantStorageResponse>(`/api/platform/tenants/${tenantId}/storage${q}`);
}

/** Auto-generate a reasonably strong temporary password. */
export function generateTempPassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const special = "@#$%&*";
  const all = upper + lower + digits + special;
  const pick = (s: string) => s[Math.floor(Math.random() * s.length)];
  let pw = pick(upper) + pick(lower) + pick(digits) + pick(special);
  for (let i = 0; i < 8; i++) pw += pick(all);
  return pw
    .split("")
    .sort(() => Math.random() - 0.5)
    .join("");
}
