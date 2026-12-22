import { createContext, useContext, useState, useEffect, type ReactNode } from "react";

export interface AuthUser {
  agent_capabilities?: { manage: boolean; run: boolean; approve: boolean; import_claims: boolean; import_pi_sections: boolean; runtime_actions?: boolean };
  id: number;
  email: string;
  name: string;
  /** Role slugs the user holds within the current tenant. Empty for super-admins. */
  roles: string[];
  /**
   * Content types the user may access, derived from role content_type_access.
   * Null = unrestricted (tenant-admin, any 'both' role, or roleless).
   * Otherwise a subset of 'promotional' | 'non_promotional'.
   */
  content_type_scope?: ("promotional" | "non_promotional")[] | null;
  /** Holds the CRM Email Approver permission (crm_email.approve) through a role. */
  can_approve_crm_email?: boolean;
  /** The MLR reviewer types (medical, legal, regulatory) the user holds a reviewer permission for. */
  /** Holds a role that owns a stage of a CRM Email workflow (reviews in CRM Email). */
  // Step 22 (profile page): per-user profile fields.
  display_name?: string | null;
  effective_display_name?: string;
  avatar_path?: string | null;
  timezone?: string;
  default_landing?: "tasks" | "documents" | "insights";
  /**
   * Roadmap #68 — BCP-47 code of the language this user wants the UI drawn in
   * (users.ui_language). Applied by <LanguageSync>, not here: AuthContext's job
   * is to report what the server said, and changing the app's language is a
   * side effect that belongs in a component that can run an effect on it.
   */
  ui_language?: string;
  email_notifications_enabled?: boolean;
  /** F1: 'internal' | 'external' - only meaningful for designer-role users. */
  designer_type?: "internal" | "external" | null;
}

export interface TenantLogsAccess {
  audit: { enabled: boolean; can_view: boolean; can_export: boolean; export_enabled?: boolean; fields: string[] };
  error: { enabled: boolean; can_view: boolean; fields: string[] };
}

export interface AuthTenant {
  id: number;
  name: string;
  slug: string;
  logo_path?: string | null;
  logo_display_name?: string | null;
  primary_color?: string | null;
  secondary_color?: string | null;
  tagline?: string | null;
  restrict_source_download?: boolean;
  /** Tenant's maximum asset upload size in MB (tenant_settings.max_upload_mb). */
  max_upload_mb?: number;
  /** CMS-173: promotes PI Documents + Claims Library to top-level nav. Super-admin-set. */
  promote_pi_claims_nav?: boolean;
  /** CMS-264: newer menu items switched on for this tenant (see lib/tenantMenu.ts). Super-admin-set. */
  enabled_menu_items?: string[];
  /** Super-admin release control for the AI-assisted Harvest Claims action. */
  harvest_claims_enabled?: boolean;
  /** True only when Harvest Claims is enabled and Anthropic AI is configured. */
  harvest_claims_available?: boolean;
  /** Which CRM functions the platform admin has left on; a switched-off one is hidden from the UI. */
  crm_functions?: { distribution: boolean; email_template: boolean; rich_templates: boolean; inline_document_links: boolean; html_import?: boolean };
  /** True when CRM OAuth is configured & enabled for at least one CRM publishing channel. */
  crm_connected?: boolean;
}

interface AuthState {
  loading: boolean;
  userType: "user" | "admin" | null;
  user: AuthUser | null;
  tenant: AuthTenant | null;
  impersonating: boolean;
  tenantLogs: TenantLogsAccess | null;
}

interface AuthContextValue extends AuthState {
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Convert a #RRGGBB hex string to an "H S% L%" triple (the format Tailwind's
 * CSS custom properties expect, e.g. "221 100% 31%"). Returns null on bad input.
 */
function hexToHslTriple(hex: string): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const int = parseInt(m[1], 16);
  const r = ((int >> 16) & 255) / 255;
  const g = ((int >> 8) & 255) / 255;
  const b = (int & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  const d = max - min;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    switch (max) {
      case r: h = ((g - b) / d) % 6; break;
      case g: h = (b - r) / d + 2; break;
      default: h = (r - g) / d + 4; break;
    }
    h *= 60;
    if (h < 0) h += 360;
  }
  return `${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

/**
 * Apply tenant brand colors to the theme. Beyond the raw --tenant-* hex vars
 * (kept for back-compat), we override the HSL-triple design tokens so themed
 * shadcn/Tailwind components (buttons, sidebar, badges, charts, focus rings)
 * adopt the brand color everywhere without per-component changes.
 */
// Every design token that applyTenantTheme can override. Kept in one place so
// clearTenantTheme can revert ALL of them back to the static Sciagen CMS platform
// theme defined in index.css (the platform theme is the CSS default - we never
// override these inline for platform/super-admin surfaces).
const TENANT_THEME_VARS = [
  "--tenant-primary",
  "--tenant-secondary",
  "--primary",
  "--ring",
  "--sidebar-primary",
  "--sidebar-ring",
  "--chart-1",
  "--chart-2",
] as const;

export function applyTenantTheme(primary?: string | null, secondary?: string | null) {
  const root = document.documentElement;
  // Reset first so a previous tenant's partial branding (e.g. only a primary
  // color) can't leave stale secondary/chart overrides behind when switching
  // between tenants on the login page.
  clearTenantTheme();
  if (primary) {
    root.style.setProperty("--tenant-primary", primary);
    const triple = hexToHslTriple(primary);
    if (triple) {
      for (const v of ["--primary", "--ring", "--sidebar-primary", "--chart-1", "--sidebar-ring"]) {
        root.style.setProperty(v, triple);
      }
    }
  }
  if (secondary) {
    root.style.setProperty("--tenant-secondary", secondary);
    const triple = hexToHslTriple(secondary);
    if (triple) root.style.setProperty("--chart-2", triple);
  }
}

/**
 * Revert every tenant-applied inline override so the document falls back to the
 * static Sciagen CMS platform theme defined in index.css. Used on the platform
 * admin surfaces (super-admin login/dashboard/tenant-management), on logout, and
 * whenever no tenant is resolved - guaranteeing tenant colors never leak into the
 * platform experience.
 */
export function clearTenantTheme() {
  const root = document.documentElement;
  for (const v of TENANT_THEME_VARS) {
    root.style.removeProperty(v);
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    loading: true,
    userType: null,
    user: null,
    tenant: null,
    impersonating: false,
    tenantLogs: null,
  });

  const refresh = async () => {
    // A doctor opening a document link (/v/<token>) has no session to look up: skip the call that would only
    // answer 401 (and show up as a console error on their page).
    if (/^\/v(\/|$)/.test(window.location.pathname)) {
      setState({ loading: false, userType: null, user: null, tenant: null, impersonating: false, tenantLogs: null });
      return;
    }
    try {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        setState({
          loading: false,
          userType: data.userType,
          user: data.user,
          tenant: data.tenant,
          impersonating: data.impersonating === true,
          tenantLogs: data.tenant_logs ?? null,
        });
        // Theme isolation: tenant branding applies ONLY for authenticated tenant
        // users. Super-admins (userType "admin") and any non-tenant session fall
        // back to the static Sciagen CMS platform theme so tenant colors never
        // bleed into the platform admin experience.
        if (data.userType === "user" && data.tenant) {
          applyTenantTheme(data.tenant.primary_color, data.tenant.secondary_color);
        } else {
          clearTenantTheme();
        }
      } else {
        setState({ loading: false, userType: null, user: null, tenant: null, impersonating: false, tenantLogs: null });
        clearTenantTheme();
      }
    } catch {
      setState({ loading: false, userType: null, user: null, tenant: null, impersonating: false, tenantLogs: null });
      clearTenantTheme();
    }
  };

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    setState({ loading: false, userType: null, user: null, tenant: null, impersonating: false, tenantLogs: null });
    clearTenantTheme();
  };

  useEffect(() => {
    refresh();
  }, []);

  return (
    <AuthContext.Provider value={{ ...state, refresh, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
