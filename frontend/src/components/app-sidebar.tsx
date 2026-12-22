import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PUBLISH_CONTENT_PATH } from "@/lib/publishContentLinks";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  BarChart3, FileText, Settings, Settings2, Database,
  Tag, FlaskConical, Heart, Globe, ShieldCheck,
  BookOpen, ChevronDown, ChevronRight, LogOut, Boxes,
  Shield, Workflow, KeyRound, Users, MessageSquareQuote, Package, Inbox, Mail, Palette,
  UserCheck, PlaneTakeoff, CalendarDays, BookMarked, Building2, CircleDot,
  SlidersHorizontal, Bell, PanelLeftClose, PanelLeftOpen, ScrollText, AlertCircle, Send, Server, Sparkles, Gauge,
  LayoutTemplate, Languages, Recycle, ClipboardCheck, ClipboardList, Gavel, Wand2, SpellCheck,
  Images, FolderOpen, Store,
  ShieldAlert, Gauge as GaugeIcon, Activity, Grid3x3, Briefcase, Building, Webhook, X,
  Blocks, Megaphone, Archive, Plug, ShoppingCart, Library,
  Hash,
} from "lucide-react";
import { useCrmEmailAccess, useCrmFunctions } from "@/lib/crm-email-feature";
import { DocumentFilterPanel, useDocumentFilters, DEFAULT_FILTERS } from "@/components/documents/document-filters";
import { UserAvatar } from "@/components/UserAvatar";
import { NotificationBell } from "@/components/NotificationBell";
import { useCartCount } from "@/components/cart/useCart";
import { RaiseRequestButton } from "@/components/RaiseRequestDialog";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { PRODUCT_OWNER, PRODUCT } from "@/lib/brand";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AppVersionLabel } from "@/components/AppVersionLabel";
import { menuItemShown } from "@/lib/tenantMenu";

interface NavLeaf {
  label: string;
  path: string;
  icon: React.ReactNode;
}

/** Lightweight hover label for icon-only sidebar controls. */
function SidebarTip({
  label,
  enabled,
  children,
}: {
  label: string;
  enabled: boolean;
  children: React.ReactElement;
}) {
  if (!enabled) return children;
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="right"
        align="center"
        sideOffset={8}
        className="z-[200] border border-border/60 bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-lg"
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

const REF_DATA_ITEMS: NavLeaf[] = [
  { label: "Brands", path: "/app/admin/reference/brands", icon: <Tag className="h-3.5 w-3.5" /> },
  // One row per product code (a per-tenant menu item, see lib/tenantMenu.ts).
  { label: "Products", path: "/app/admin/reference/products", icon: <Package className="h-3.5 w-3.5" /> },
  { label: "Therapy Areas", path: "/app/admin/reference/therapy-areas", icon: <Heart className="h-3.5 w-3.5" /> },
  { label: "Molecules", path: "/app/admin/reference/molecules", icon: <FlaskConical className="h-3.5 w-3.5" /> },
  { label: "Countries", path: "/app/admin/reference/countries", icon: <Globe className="h-3.5 w-3.5" /> },
  { label: "Regulatory Authorities", path: "/app/admin/reference/regulatory-authorities", icon: <ShieldCheck className="h-3.5 w-3.5" /> },
  // PI Documents is promoted to top-level (below Documents) for tenants with
  // the nav flag on; other tenants still see it here via the filtered list below.
  // NOT translated in this pass. REF_DATA_ITEMS / ADMIN_CONSOLE_LINKS / LOG_LINKS
  // are module-level constants built once at import time, where `t` does not
  // exist and the language is not yet known — translating them means moving the
  // labels to keys and resolving them inside renderAdminLeaf. That is the
  // straightforward next increment for this ~60-item admin surface; see the
  // convention note in frontend/src/i18n/config.ts. The PROMOTED top-level "PI
  // Documents" item below, which is rendered inside the component, IS translated.
  { label: "PI Documents", path: "/app/admin/reference/pi-documents", icon: <BookOpen className="h-3.5 w-3.5" /> },
  { label: "SKUs", path: "/app/admin/reference/skus", icon: <Package className="h-3.5 w-3.5" /> },
  // How the code of a Custom SKU is built (a per-tenant menu item, see lib/tenantMenu.ts).
  { label: "SKU Code Templates", path: "/app/admin/reference/sku-code-templates", icon: <Hash className="h-3.5 w-3.5" /> },
  { label: "Business Units", path: "/app/admin/reference/business-units", icon: <Building2 className="h-3.5 w-3.5" /> },
  { label: "Divisions", path: "/app/admin/reference/divisions", icon: <Building2 className="h-3.5 w-3.5" /> },
  { label: "Methods of Delivery", path: "/app/admin/reference/methods-of-delivery", icon: <Boxes className="h-3.5 w-3.5" /> },
  { label: "Languages", path: "/app/admin/reference/languages", icon: <Globe className="h-3.5 w-3.5" /> },
  { label: "Document States", path: "/app/admin/reference/document-states", icon: <CircleDot className="h-3.5 w-3.5" /> },
  // Roadmap #12 — security categories. Sits with reference data because that is
  // where it is administered, but it is an access-control surface: see the page.
  { label: "Document Categories", path: "/app/admin/reference/document-categories", icon: <ShieldCheck className="h-3.5 w-3.5" /> },
];

// CRM Email templates and approvals live inside CRM Publishing -> Email Distribution (no separate Admin Console entry).
const CRM_EMAIL_PATH = "/app/admin/crm-email-templates";

const ADMIN_CONSOLE_LINKS: NavLeaf[] = [
  { label: "Document Types", path: "/app/admin/document-types", icon: <BookMarked className="h-3.5 w-3.5" /> },
  { label: "Content Types", path: "/app/admin/content-types", icon: <Boxes className="h-3.5 w-3.5" /> },
  // Roadmap #27 — the reusable copy library. Sits in the admin console rather
  // than reference data because, like Claims, it is an approvable library with
  // its own lifecycle, not a flat picklist.
  { label: "Text Assets", path: "/app/admin/text-assets", icon: <FileText className="h-3.5 w-3.5" /> },
  { label: "Organization", path: "/app/admin/organization", icon: <Building2 className="h-3.5 w-3.5" /> },
  { label: "Users", path: "/app/admin/users", icon: <Users className="h-3.5 w-3.5" /> },
  { label: "Roles", path: "/app/admin/roles", icon: <Shield className="h-3.5 w-3.5" /> },
  { label: "Workflows", path: "/app/admin/workflows", icon: <Workflow className="h-3.5 w-3.5" /> },
  // The hub over the reference data: inventory, hierarchy, products grid, data quality, recent changes (a per-tenant menu item).
  { label: "Master Data", path: "/app/admin/master-data", icon: <Database className="h-3.5 w-3.5" /> },
  { label: "Solution Template", path: "/app/admin/solution-template", icon: <Package className="h-3.5 w-3.5" /> },
  { label: "Approval Codes", path: "/app/admin/approval-codes", icon: <KeyRound className="h-3.5 w-3.5" /> },
  { label: "Approval Code Registry", path: "/app/admin/approval-code-registry", icon: <KeyRound className="h-3.5 w-3.5" /> },
  { label: "Reviewer Teams", path: "/app/admin/reviewer-teams", icon: <Users className="h-3.5 w-3.5" /> },
  { label: "Email Templates", path: "/app/admin/email-templates", icon: <FileText className="h-3.5 w-3.5" /> },
  { label: "Delegations", path: "/app/admin/delegations", icon: <UserCheck className="h-3.5 w-3.5" /> },
  { label: "General Settings", path: "/app/admin/settings", icon: <Settings2 className="h-3.5 w-3.5" /> },
  { label: "Login Security", path: "/app/admin/security", icon: <ShieldCheck className="h-3.5 w-3.5" /> },
  { label: "Country Calendars", path: "/app/admin/calendars", icon: <CalendarDays className="h-3.5 w-3.5" /> },
  { label: "Branding", path: "/app/admin/branding", icon: <Palette className="h-3.5 w-3.5" /> },
  { label: "MCP Server", path: "/app/admin/mcp-config", icon: <Server className="h-3.5 w-3.5" /> },
  { label: "Webhooks", path: "/app/admin/webhooks", icon: <Webhook className="h-3.5 w-3.5" /> },
  // Roadmap #50 — the tenant's Canva Developer app. Users connect their own
  // Canva accounts from their profile; this screen only holds the app itself.
  { label: "Canva", path: "/app/admin/canva", icon: <Palette className="h-3.5 w-3.5" /> },
  // Roadmap #23 — shared picklists governing metadata terminology.
  { label: "Controlled Vocabularies", path: "/app/admin/controlled-vocabularies", icon: <BookMarked className="h-3.5 w-3.5" /> },
  { label: "AI Connections", path: "/app/settings/ai-connections", icon: <KeyRound className="h-3.5 w-3.5" /> },
  { label: "AI Playground", path: "/app/admin/ai-playground", icon: <FlaskConical className="h-3.5 w-3.5" /> },
  { label: "Brand Guidelines", path: "/app/admin/brand-guidelines", icon: <Palette className="h-3.5 w-3.5" /> },
  { label: "Standard Template Library", path: "/app/admin/template-manager", icon: <LayoutTemplate className="h-3.5 w-3.5" /> },
  { label: "MLR Checklists", path: "/app/admin/mlr-checklists", icon: <ClipboardCheck className="h-3.5 w-3.5" /> },
  { label: "Regulatory Rules", path: "/app/admin/regulatory-rules", icon: <Gavel className="h-3.5 w-3.5" /> },
  { label: "Terminology", path: "/app/admin/terminology", icon: <SpellCheck className="h-3.5 w-3.5" /> },
  { label: "Risk Score Configuration", path: "/app/admin/risk-config", icon: <ShieldAlert className="h-3.5 w-3.5" /> },
  { label: "Agencies", path: "/app/admin/agencies", icon: <Building className="h-3.5 w-3.5" /> },
  { label: "Agency Performance", path: "/app/admin/agency-performance", icon: <Briefcase className="h-3.5 w-3.5" /> },
  { label: "Legal Holds", path: "/app/admin/legal-holds", icon: <Gavel className="h-3.5 w-3.5" /> },
  // Migration 110 — reusable binder structures (sections, filing rules,
  // planned documents) offered in the new-binder dialog.
  { label: "Binder Templates", path: "/app/admin/binder-templates", icon: <LayoutTemplate className="h-3.5 w-3.5" /> },
  { label: "Privacy", path: "/app/admin/privacy", icon: <ShieldCheck className="h-3.5 w-3.5" /> },
  // Publishing configuration. These two are CONFIGURATION (where material may
  // go, and to whom) and so live in the admin console; the Publishing section
  // further down is the operational workspace that uses them.
  { label: "Publishing Channels", path: "/app/admin/publishing-channels", icon: <Send className="h-3.5 w-3.5" /> },
  { label: "Distribution Lists", path: "/app/admin/distribution-lists", icon: <Users className="h-3.5 w-3.5" /> },
  // Roadmap #102 — a DIFFERENT audience model from the one above: named
  // external email addresses for the Approved Email send path, not
  // roles/countries/users resolved at publish time. See EmailRecipientLists.tsx.
  { label: "Email Recipient Lists", path: "/app/admin/email-recipient-lists", icon: <Mail className="h-3.5 w-3.5" /> },
  // F10 — HCP personas. Admin console rather than reference data because, like
  // Brand Guidelines and Terminology above, it is an approvable rulebook that
  // shapes generated copy, not a flat picklist.
  { label: "HCP Personas", path: "/app/admin/personas", icon: <Users className="h-3.5 w-3.5" /> },
  // F16/F19 — retention policies and the dashboard are one screen, and it sits
  // directly after Legal Holds above: the two answer the same question from
  // opposite directions ("keep this regardless" vs "how long do we keep it").
  { label: "Retention Policies", path: "/app/admin/retention", icon: <Archive className="h-3.5 w-3.5" /> },
  // F20 — what this system connects to, and what is connected for this
  // organisation. Distinct from the platform-admin cross-tenant view.
  { label: "Integrations", path: "/app/admin/integrations", icon: <Plug className="h-3.5 w-3.5" /> },
];

const DAM_NAV_ITEMS: NavLeaf[] = [
  { label: "Asset Library", path: "/app/dam/assets", icon: <Images className="h-4 w-4 flex-shrink-0" /> },
  { label: "Pack Shots", path: "/app/dam/pack-shots", icon: <Package className="h-4 w-4 flex-shrink-0" /> },
  { label: "Collections", path: "/app/dam/collections", icon: <FolderOpen className="h-4 w-4 flex-shrink-0" /> },
  { label: "Brand Portal", path: "/app/portal", icon: <Store className="h-4 w-4 flex-shrink-0" /> },
  { label: "DAM Dashboard", path: "/app/dam/dashboard", icon: <BarChart3 className="h-4 w-4 flex-shrink-0" /> },
];

/**
 * The publishing workspace — the operational side of getting approved material
 * into market. The two CONFIGURATION pages (channels, distribution lists) live
 * in the admin console, because deciding where material may go and who receives
 * it is administration, while publishing it is daily work.
 */
const PUBLISHING_NAV_ITEMS: NavLeaf[] = [
  { label: "Dashboard", path: "/app/publishing", icon: <Gauge className="h-4 w-4 flex-shrink-0" /> },
  { label: "Publish Content", path: "/app/publishing/queue", icon: <Send className="h-4 w-4 flex-shrink-0" /> },
  { label: "Publication Calendar", path: "/app/publishing/calendar", icon: <CalendarDays className="h-4 w-4 flex-shrink-0" /> },
  { label: "Distribution Lists", path: "/app/admin/distribution-lists", icon: <Users className="h-4 w-4 flex-shrink-0" /> },
  { label: "Publishing Analytics", path: "/app/publishing/analytics", icon: <BarChart3 className="h-4 w-4 flex-shrink-0" /> },
];

const LOG_LINKS: NavLeaf[] = [
  { label: "Email Log", path: "/app/admin/email-log", icon: <Mail className="h-3.5 w-3.5" /> },
  { label: "Audit Log", path: "/app/admin/audit-log", icon: <ScrollText className="h-3.5 w-3.5" /> },
  { label: "Error Log", path: "/app/admin/error-log", icon: <AlertCircle className="h-3.5 w-3.5" /> },
  // F13 — every AI interaction this tenant's content has been through. A LOG
  // rather than an admin-console entry: it is read-only evidence, like the
  // three above, not configuration.
  { label: "AI Audit Log", path: "/app/admin/ai-audit-log", icon: <Sparkles className="h-3.5 w-3.5" /> },
];

const PI_DOCUMENTS_PATH = "/app/admin/reference/pi-documents";
const CLAIMS_LIBRARY_PATH = "/app/admin/claims";

function adminLeafClass(active: boolean) {
  return cn(
    "flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-medium transition-colors",
    active
      ? "bg-primary/10 text-primary"
      : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
  );
}

/**
 * Roadmap #17 — below `lg` the sidebar becomes an off-canvas drawer.
 *
 * It used to be an unconditional 240px column in a flex row, which on a 375px
 * phone left 135px for the page and reduced the document detail screen to one
 * word per line. Every class added for this is `lg:`-reset, so the desktop
 * layout — including the collapse-to-64px behaviour — is byte-for-byte what it
 * was.
 */
export default function AppSidebar({
  mobileOpen = false,
  onMobileClose,
}: {
  mobileOpen?: boolean;
  onMobileClose?: () => void;
} = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { logout, user, userType, tenant, tenantLogs } = useAuth();

  const inAdmin = location.pathname.startsWith("/app/admin");
  const inRefData = location.pathname.startsWith("/app/admin/reference");

  // Show Administration section only to Tenant Admins. Super-admin sidebar
  // is a separate component, but be permissive there too. Non-admin tenant
  // users (Therapy Lead, Designer, Medical Reviewer, etc.) see nothing
  // under Administration - backend routes also reject them with 403.
  const isTenantAdmin =
    userType === "admin" || (user?.roles ?? []).includes("tenant-admin");

  // CMS-264: prod's menu items always show; newer ones only once a
  // super-admin has switched them on for this tenant (see lib/tenantMenu.ts).
  const shown = (path: string) => menuItemShown(path, tenant?.enabled_menu_items);
  const crmFunctions = useCrmFunctions();
  const { isReviewer } = useCrmEmailAccess();
  const crmEmailEnabled = crmFunctions.email_template;
  const adminConsoleLinks = ADMIN_CONSOLE_LINKS.filter((item) => shown(item.path));
  const canSeeCrmPublishing =
    (isTenantAdmin &&
      ((shown("/app/distribution") && crmFunctions.distribution) ||
        (crmEmailEnabled && shown(CRM_EMAIL_PATH)))) ||
    (isReviewer && crmEmailEnabled && shown(CRM_EMAIL_PATH));
  // CRM emails are designed under Content Creation → Templates (Email tab); only sending lives in Publishing.
  const canDesignEmail = isTenantAdmin && crmEmailEnabled && shown(CRM_EMAIL_PATH);
  const showTemplatesLink = shown("/app/templates") || canDesignEmail;
  const damItems = DAM_NAV_ITEMS.filter((item) => shown(item.path));
  // Publish Content also holds CRM publishing (its CRM tabs): it shows for a CRM user even when its own item is off.
  const publishingItems = PUBLISHING_NAV_ITEMS.filter((item) =>
    shown(item.path) || (item.path === PUBLISH_CONTENT_PATH && canSeeCrmPublishing));
  const logLinks = LOG_LINKS.filter((item) => {
    if (!shown(item.path)) return false;
    if (item.path === "/app/admin/email-log") return isTenantAdmin;
    if (item.path === "/app/admin/audit-log") {
      return Boolean(tenantLogs?.audit.enabled && (tenantLogs.audit.can_view || isTenantAdmin));
    }
    if (item.path === "/app/admin/error-log") {
      return Boolean(tenantLogs?.error.enabled && (tenantLogs.error.can_view || isTenantAdmin));
    }
    return true;
  });
  const canSeeLogs = logLinks.length > 0;

  // CMS-173: PI Documents and Claims Library are promoted to top-level items
  // (placed directly below Documents) instead of living under Admin Console /
  // Reference Data, for tenants with the nav flag on (super-admin-set on the
  // tenants table, default off — set for wockhardt during the CMS-173 migration).
  const promotePiClaimsNav = Boolean(tenant?.promote_pi_claims_nav);

  const isActive = (path: string) =>
    location.pathname === path || location.pathname.startsWith(path + "/");

  // Promoted top-level routes (and CRM Email editor/review deep routes hosted under CRM Publishing)
  // must not light up Admin Console (avoids dual-active gear + white-on-white icon).
  // The email designer (/app/admin/crm-email-templates/:key) belongs to Templates; its review page to CRM Publishing.
  const isEmailDesignRoute = isActive(CRM_EMAIL_PATH) && !isActive(`${CRM_EMAIL_PATH}/review`);
  const isCrmPublishingSubroute =
    isActive("/app/distribution") || isActive("/app/crm-publishing") ||
    (isActive(CRM_EMAIL_PATH) && !isEmailDesignRoute);
  const templatesActive = isActive("/app/templates") || isEmailDesignRoute;
  const isPromotedAdminRoute =
    (promotePiClaimsNav && (isActive(PI_DOCUMENTS_PATH) || isActive(CLAIMS_LIBRARY_PATH))) ||
    isActive(CRM_EMAIL_PATH);
  const inLogs =
    isActive("/app/admin/email-log") ||
    isActive("/app/admin/audit-log") ||
    isActive("/app/admin/error-log");
  const inAdminConsole = inAdmin && !isPromotedAdminRoute;

  // Collapsible top-level groups. The flat list of ~20 destinations below
  // "Documents" was the single biggest source of sidebar length, so it is
  // split into two accordions the same way Administration already splits
  // into Reference Data / Logs — same mechanics (a useState + an effect that
  // force-opens the section when navigation lands inside it), just one level
  // higher, so a user landing on e.g. Mission Control via a deep link still
  // sees the section open and highlighted rather than collapsed and mysterious.
  const inAnalytics =
    isActive("/app/insights") || isActive("/app/dashboard") ||
    isActive("/app/mission-control") || isActive("/app/analytics/velocity") ||
    isActive("/app/analytics/coverage") || isActive("/app/analytics/modules") ||
    isActive("/app/translation-coverage") || isActive("/app/compliance-scoring");
  const inContentCreation =
    isActive("/app/briefs") || isActive("/app/generate-from-brief") ||
    isActive("/app/ai-assistant") || isActive("/app/ai-localization") ||
    isActive("/app/ai-repurposing") || templatesActive ||
    // F4 — a campaign is the plan a brief's output belongs to, so it opens the
    // same section the brief tools live in.
    isActive("/app/campaigns");
  const inDam = DAM_NAV_ITEMS.some((item) => isActive(item.path));
  const inPublishingNav = PUBLISHING_NAV_ITEMS.some((item) => isActive(item.path)) || isCrmPublishingSubroute;
  // Only ONE item may be active: the sliding pill sits behind a single element,
  // so a second "active" item renders white text on a white background.
  // Dashboard (/app/publishing) prefixes its siblings, so the longest match wins.
  // The CRM email review page belongs to Publish Content (its CRM · Email tab).
  const activePublishingPath = isCrmPublishingSubroute ? PUBLISH_CONTENT_PATH : PUBLISHING_NAV_ITEMS.filter((item) => isActive(item.path))
    .sort((a, b) => b.path.length - a.path.length)[0]?.path;

  // Designer-only users (Wockhardt external agency): see only My Tasks and
  // their assigned document detail. All library/admin/analytics nav is hidden.
  // Defined as holding the 'designer' role but NOT any elevated role that would
  // grant broader access (admin, brand-manager, etc.).
  const ELEVATED_ROLES = ["tenant-admin", "brand-manager", "marketing-head", "medical-reviewer", "legal-reviewer", "regulatory-reviewer", "author"];
  const isDesignerOnly =
    (user?.roles ?? []).includes("designer") &&
    !ELEVATED_ROLES.some((r) => (user?.roles ?? []).includes(r));
  // F1: Internal Designers keep the Documents nav item (view-only, assigned
  // docs); External Designers see My Tasks only. Legacy designers with no
  // designer_type behave as external (most restrictive default was the
  // pre-F1 behaviour: everything except My Tasks hidden).
  const isInternalDesigner = isDesignerOnly && user?.designer_type === "internal";

  // CMS-132: view-only roles (Stakeholder) never own a stage or a
  // transition, so My Tasks is always empty for them — hide the tab rather
  // than show a permanently-empty list.
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");

  // Distribution Lists is an admin route that is also listed under Publishing.
  // When it is, Publishing owns the highlight and Admin Console must not claim it.
  const publishingOwnsRoute =
    !isViewOnly && !isDesignerOnly &&
    publishingItems.some((item) => item.path.startsWith("/app/admin") && isActive(item.path));
  const adminConsoleActive = inAdminConsole && !publishingOwnsRoute;

  // Step 19: read current user's delegation state for the chip(s).
  // 60s poll matches my-tasks refresh interval - the two views stay in sync.
  const delegationQ = useQuery({
    queryKey: ["my-delegation"],
    queryFn: () => apiFetch<{
      outbound: { id: number; delegate_name: string; end_date: string } | null;
      inbound: Array<{ id: number; delegator_name: string }>;
    }>("/api/my-delegation"),
    enabled: userType === "user",
    refetchInterval: 60_000,
  });
  const delegation = delegationQ.data;

  // Unread in-app notifications — shared cache with NotificationBell.
  const notifQ = useQuery({
    queryKey: ["in-app-notifications"],
    queryFn: () => apiFetch<{ notifications: unknown[]; unread_count: number }>("/api/notifications"),
    enabled: userType === "user",
    refetchInterval: 30_000,
    staleTime: 20_000,
    refetchOnWindowFocus: true,
  });
  const notifUnread = notifQ.data?.unread_count ?? 0;
  // Cart badge (migration 107) — shares the ["cart", …] cache with every
  // +/− toggle, so it updates the moment a document is added or removed.
  const cartCountQ = useCartCount();
  const cartCount = cartCountQ.data?.count ?? 0;

  // Pending source-download approvals + open tasks for this user.
  // Shares cache with the My Tasks page.
  const tasksQ = useQuery({
    queryKey: ["my-tasks"],
    queryFn: () => apiFetch<{
      count?: number;
      download_approvals?: unknown[];
      tasks?: Array<{ priority?: string; is_overdue?: boolean; sla_breached?: boolean }>;
    }>("/api/my-tasks"),
    enabled: userType === "user",
    refetchInterval: 60_000,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
  const downloadApprovalCount = tasksQ.data?.download_approvals?.length ?? 0;
  const openTaskCount = tasksQ.data?.count ?? 0;
  const myTasksHint = downloadApprovalCount + openTaskCount;
  // Migration 051: the counter turns RED when anything in the list is urgent
  // or already overdue, so the sidebar says "something needs you now" rather
  // than just "you have items".
  const hasUrgentOrOverdue = (tasksQ.data?.tasks ?? []).some(
    (t) => t.priority === "urgent" || t.is_overdue === true || t.sla_breached === true,
  );

  // Team Queue is visible only to reviewer-team managers (and tenant admins);
  // the endpoint 403s for everyone else, which is exactly the signal we need.
  const teamQueueQ = useQuery({
    queryKey: ["team-queue-visibility"],
    queryFn: () => apiFetch<{ teams: { id: number; name: string }[] }>("/api/team-tasks"),
    enabled: userType === "user",
    retry: false,
    staleTime: 5 * 60_000,
  });
  const managesTeam = (teamQueueQ.data?.teams?.length ?? 0) > 0;

  const [adminOpen, setAdminOpen] = useState(inAdminConsole);
  const [refDataOpen, setRefDataOpen] = useState(inRefData);
  const [logsOpen, setLogsOpen] = useState(inLogs);
  const [analyticsOpen, setAnalyticsOpen] = useState(inAnalytics);
  const [contentOpen, setContentOpen] = useState(inContentCreation);
  const [damOpen, setDamOpen] = useState(inDam);
  const [publishingNavOpen, setPublishingNavOpen] = useState(inPublishingNav);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("app-sidebar-collapsed") === "true");
  // Tracks the same breakpoint the `lg:` classes use, for the two things CSS
  // cannot express: the inert/aria-hidden state of a closed drawer, and whether
  // tapping a nav link should dismiss it.
  const [isNarrowViewport, setIsNarrowViewport] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023.98px)").matches,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 1023.98px)");
    const onChange = (e: MediaQueryListEvent) => setIsNarrowViewport(e.matches);
    setIsNarrowViewport(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [adminFlyoutOpen, setAdminFlyoutOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const [activePill, setActivePill] = useState({
    top: 0,
    left: 0,
    width: 0,
    height: 0,
    ready: false,
  });

  useEffect(() => {
    localStorage.setItem("app-sidebar-collapsed", String(collapsed));
  }, [collapsed]);

  useEffect(() => {
    if (!collapsed) setAdminFlyoutOpen(false);
  }, [collapsed]);

  useEffect(() => {
    if (!inLogs) return;
    setAdminOpen(true);
    setLogsOpen(true);
  }, [inLogs]);

  // Same "force it open on arrival" rule as inLogs above, one per new
  // top-level section — a deep link or a fresh page load on, say, Publishing
  // Analytics must not land inside a collapsed accordion with no visible cue.
  useEffect(() => { if (inAnalytics) setAnalyticsOpen(true); }, [inAnalytics]);
  useEffect(() => { if (inContentCreation) setContentOpen(true); }, [inContentCreation]);
  useEffect(() => { if (inDam) setDamOpen(true); }, [inDam]);
  useEffect(() => { if (inPublishingNav) setPublishingNavOpen(true); }, [inPublishingNav]);

  // Auto-expand Admin Console & Reference Data when navigating to their routes,
  // preventing submenu items from disappearing during client-side route transitions.
  useEffect(() => {
    if (inAdminConsole) setAdminOpen(true);
  }, [inAdminConsole]);

  useEffect(() => {
    if (inRefData && !isPromotedAdminRoute) {
      setAdminOpen(true);
      setRefDataOpen(true);
    }
  }, [inRefData, isPromotedAdminRoute]);

  // Documents filter section - open by default; active-filter count badge
  // (search excluded - it has its own visible input above the list).
  const [filtersOpen, setFiltersOpen] = useState(true);
  const { filters } = useDocumentFilters();
  const activeFilterCount = (Object.keys(DEFAULT_FILTERS) as Array<keyof typeof DEFAULT_FILTERS>)
    .filter((k) => k !== "search" && filters[k] !== DEFAULT_FILTERS[k]).length;

  // Sliding active pill: measure [data-sidebar-active] vs the nav box.
  // Pill MUST be absolute with top/left 0 — transform is applied from that origin.
  // (Without top/left 0, transform stacks on the pill's flex-flow position and drifts.)
  const syncActivePill = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const activeEl = nav.querySelector<HTMLElement>("[data-sidebar-active='true']");
    if (!activeEl) {
      setActivePill((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }

    const navRect = nav.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    const top = elRect.top - navRect.top + nav.scrollTop;
    const left = elRect.left - navRect.left + nav.scrollLeft;
    const size = 36;
    const next = collapsed
      ? {
          top,
          left: (nav.clientWidth - size) / 2,
          width: size,
          height: size,
          ready: true,
        }
      : {
          top,
          left,
          width: elRect.width,
          height: elRect.height,
          ready: true,
        };
    const px = (n: number) => Math.round(n);
    setActivePill((prev) => {
      if (
        prev.ready === next.ready &&
        px(prev.top) === px(next.top) &&
        px(prev.left) === px(next.left) &&
        px(prev.width) === px(next.width) &&
        px(prev.height) === px(next.height)
      ) {
        return prev;
      }
      return next;
    });
  }, [collapsed]);

  useLayoutEffect(() => {
    syncActivePill();
    // Second frame after collapse/expand so CSS width rules have applied.
    const raf = requestAnimationFrame(() => syncActivePill());
    const nav = navRef.current;
    if (!nav) return () => cancelAnimationFrame(raf);
    const ro = new ResizeObserver(() => syncActivePill());
    ro.observe(nav);
    // Observe the active item too (accordion open/close changes neighbors, not always nav size).
    const activeEl = nav.querySelector("[data-sidebar-active='true']");
    if (activeEl) ro.observe(activeEl);
    // Links that appear after data loads (Team Queue, CRM Publishing) push the
    // active item down without resizing the nav, which would leave the pill
    // behind and the active label white on white.
    const mo = new MutationObserver(() => syncActivePill());
    mo.observe(nav, { childList: true, subtree: true });
    nav.addEventListener("scroll", syncActivePill, { passive: true });
    window.addEventListener("resize", syncActivePill);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      nav.removeEventListener("scroll", syncActivePill);
      window.removeEventListener("resize", syncActivePill);
    };
  }, [
    syncActivePill,
    location.pathname,
    collapsed,
    isDesignerOnly,
    isInternalDesigner,
    promotePiClaimsNav,
    isTenantAdmin,
    adminOpen,
    refDataOpen,
    logsOpen,
    inAdminConsole,
    analyticsOpen,
    contentOpen,
    damOpen,
    publishingNavOpen,
    filtersOpen,
  ]);

  const navItemClass = (active: boolean) =>
    cn(
      "sidebar-nav-item relative z-[1] flex items-center gap-2.5 h-9 px-3 rounded-md text-sm font-medium",
      "transition-colors duration-200 ease-out",
      active
        ? "text-primary-foreground"
        : "text-muted-foreground hover:text-foreground hover:bg-muted/70",
    );

  const refDataItems = REF_DATA_ITEMS.filter(
    (item) => shown(item.path) && !(promotePiClaimsNav && item.path === PI_DOCUMENTS_PATH),
  );

  // With none of the newer analytics pages switched on, Insights & Analytics is
  // the single link prod has, not a section holding one item.
  const analyticsSection =
    ["/app/mission-control", "/app/analytics/velocity", "/app/analytics/coverage",
      "/app/analytics/modules", "/app/translation-coverage"].some(shown) ||
    (!isViewOnly && shown("/app/compliance-scoring"));
  const contentCreationSection =
    ["/app/briefs", "/app/generate-from-brief", "/app/ai-assistant", "/app/ai-localization",
      "/app/ai-repurposing", "/app/templates", "/app/campaigns"].some(shown) || canDesignEmail;

  /**
   * A top-level collapsible section header, styled exactly like the
   * Administration button (same height, weight and chevron) since these are
   * peers of it, not sub-items within it.
   *
   * Collapsed-rail behaviour deliberately differs from Administration's: that
   * one opens a hover Popover flyout because its list is ~35 items and would
   * otherwise be unreachable at 64px wide. These sections are 5-7 items, so
   * the simpler, lower-risk choice — already how Digital Assets / Publishing
   * behaved before this change — is to just always show their children in
   * the collapsed rail and skip the accordion there entirely; `open` only
   * governs visibility at full width.
   */
  const renderSectionToggle = (
    label: string,
    icon: React.ReactNode,
    open: boolean,
    setOpen: (v: boolean | ((prev: boolean) => boolean)) => void,
    active: boolean,
    testId: string,
  ) => (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      aria-label={label}
      aria-expanded={collapsed ? undefined : open}
      data-sidebar-active={active && !open ? "true" : undefined}
      className={cn(
        "sidebar-nav-item relative z-[1] flex w-full items-center gap-2.5 h-9 px-3 rounded-md text-sm font-medium",
        "transition-colors duration-200 ease-out",
        active && !open
          ? "text-primary-foreground"
          : open
            ? "text-foreground bg-muted/60"
            : "text-muted-foreground hover:text-foreground hover:bg-muted/70",
      )}
      data-testid={testId}
    >
      {icon}
      <span className="sidebar-label flex-1 text-left">{label}</span>
      {!collapsed && (
        open ? <ChevronDown className="sidebar-disclosure h-3.5 w-3.5" /> : <ChevronRight className="sidebar-disclosure h-3.5 w-3.5" />
      )}
    </button>
  );

  const renderAdminLeaf = (item: NavLeaf, onNavigate?: () => void) => (
    <Link
      key={item.path}
      to={item.path}
      onClick={onNavigate}
      className={adminLeafClass(isActive(item.path))}
      data-testid={`link-${item.path.replace(/\//g, "-").slice(1)}`}
    >
      {item.icon}
      <span className="truncate">{item.label}</span>
    </Link>
  );

  const insightsLink = (
    <SidebarTip label={t("nav.insightsAnalytics")} enabled={collapsed}>
      <Link
        to="/app/insights"
        aria-label={t("nav.insightsAnalytics")}
        data-sidebar-active={isActive("/app/insights") || isActive("/app/dashboard") ? "true" : undefined}
        className={navItemClass(isActive("/app/insights") || isActive("/app/dashboard"))}
      >
        <BarChart3 className="h-4 w-4 flex-shrink-0" />
        <span className="sidebar-label">Insights &amp; Analytics</span>
      </Link>
    </SidebarTip>
  );

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  const tenantBrandName = tenant?.logo_display_name || tenant?.name || PRODUCT.name;
  const tenantTagline = tenant?.tagline || PRODUCT.tagline;
  const tenantLogoUrl = tenant?.logo_path
    ? `/api/tenants/${tenant.id}/logo?v=${encodeURIComponent(tenant.logo_path)}`
    : null;

  // The Publishing section (when the tenant has it and the user can act on material) also holds CRM Publishing.
  const showPublishingSection = !isViewOnly && publishingItems.length > 0;
  // Without the Publishing section (view-only users with CRM email review), Publish Content stands on its own.
  const crmPublishingLink = (
    <SidebarTip label="Publish Content" enabled={collapsed}>
      <Link
        to={PUBLISH_CONTENT_PATH}
        aria-label="Publish Content"
        data-sidebar-active={isCrmPublishingSubroute ? "true" : undefined}
        className={navItemClass(isCrmPublishingSubroute)}
        data-testid="nav-distribution"
      >
        <Send className="h-4 w-4 flex-shrink-0" />
        <span className="sidebar-label">Publish Content</span>
      </Link>
    </SidebarTip>
  );

  return (
    <>
      {/* Drawer backdrop — phone/tablet only. Tapping outside closes, which is
          what every user expects of a slide-over and is also the escape hatch
          when the drawer covers the page. */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={onMobileClose}
          aria-hidden
          data-testid="sidebar-backdrop"
        />
      )}
    <aside
      className={cn(
        "app-sidebar relative flex flex-col overflow-x-hidden border-r border-border bg-card",
        "transition-[width,min-width,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        // Below lg: a fixed off-canvas drawer, always at full width (a 64px
        // "collapsed" drawer would be a pointless state on a phone).
        "fixed inset-y-0 left-0 z-50 w-60 min-w-60 max-w-[85vw] shadow-2xl",
        mobileOpen ? "translate-x-0" : "-translate-x-full",
        // lg and up: back to the original in-flow column, unchanged — including
        // the collapse-to-64px behaviour, which only applies at this breakpoint.
        "lg:static lg:z-auto lg:max-w-none lg:translate-x-0 lg:shadow-none",
        collapsed ? "lg:w-16 lg:min-w-16" : "lg:w-60 lg:min-w-60",
      )}
      data-collapsed={collapsed}
      // Hidden from assistive tech (and from tab order, via inert) while the
      // drawer is closed, so a screen reader on a phone does not walk an
      // invisible off-screen nav.
      aria-hidden={mobileOpen ? undefined : isNarrowViewport}
      inert={!mobileOpen && isNarrowViewport ? true : undefined}
    >
      {/* Brand header - stacked when collapsed so the toggle never crowds the logo.
          Collapsed: logo monogram doubles as the notification bell trigger. */}
      <div
        className={cn(
          "sidebar-header flex border-b border-border",
          collapsed
            ? "flex-col items-center gap-1.5 px-2 py-2.5"
            : "h-14 flex-row items-center gap-2.5 px-3",
        )}
      >
        <div
          className={cn(
            "sidebar-brand flex min-w-0 items-center",
            collapsed ? "justify-center" : "flex-1 gap-2.5",
          )}
        >
          {collapsed ? (
            userType === "user" ? (
              <SidebarTip
                label={notifUnread > 0 ? `Notifications (${notifUnread} unread)` : "Notifications"}
                enabled
              >
                <div>
                  <NotificationBell
                    panelSide="right-start"
                    triggerClassName="hover:bg-transparent hover:opacity-90"
                  >
                    {tenantLogoUrl ? (
                      <span className="sidebar-tenant-monogram" aria-hidden>
                        {tenantBrandName.trim().charAt(0).toUpperCase()}
                      </span>
                    ) : (
                      <img
                        src="/assets/sciagen-logo.png"
                        alt=""
                        className="h-8 w-8 object-contain rounded-md"
                      />
                    )}
                  </NotificationBell>
                </div>
              </SidebarTip>
            ) : tenantLogoUrl ? (
              <div
                className="sidebar-tenant-monogram"
                role="img"
                aria-label={`${tenantBrandName} logo`}
                title={tenantBrandName}
              >
                {tenantBrandName.trim().charAt(0).toUpperCase()}
              </div>
            ) : (
              <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-8 w-8 object-contain flex-shrink-0" />
            )
          ) : tenantLogoUrl ? (
            <img
              src={tenantLogoUrl}
              alt={tenantBrandName}
              className="h-9 max-w-[150px] object-contain flex-shrink-0"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
            />
          ) : (
            <>
              <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-8 w-8 object-contain flex-shrink-0" />
              <div className="sidebar-brand-copy min-w-0 flex-1">
                <div className="text-sm font-bold text-foreground leading-none truncate">{tenantBrandName}</div>
                <div className="text-[10px] text-muted-foreground leading-tight mt-0.5 truncate tracking-wide uppercase">
                  {tenantTagline}
                </div>
              </div>
            </>
          )}
        </div>
        <div
          className={cn(
            "sidebar-header-actions flex items-center",
            collapsed ? "justify-center" : "ml-auto gap-1",
          )}
        >
          {!collapsed && userType === "user" && (
            <NotificationBell panelSide="bottom-start" />
          )}
          {/* On a phone this is a drawer, so the control is "close", not
              "collapse" — a 64px drawer would be a state nobody wants. 44px
              square: a real tap target. */}
          <button
            type="button"
            onClick={onMobileClose}
            className="sidebar-close inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
            aria-label={t("nav.closeMenu")}
            data-testid="button-sidebar-close"
          >
            <X className="h-5 w-5" />
          </button>
          <SidebarTip label={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")} enabled>
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              className="sidebar-toggle hidden h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:inline-flex"
              aria-label={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
              aria-pressed={collapsed}
              data-testid="button-sidebar-toggle"
            >
              {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            </button>
          </SidebarTip>
        </div>
      </div>

      {/* Step 19: delegation status chips - surface OOO / acting-for state at every page. */}
      {delegation && (delegation.outbound || (delegation.inbound?.length ?? 0) > 0) && (
        <div className="sidebar-delegation px-3 pt-2.5 pb-1 space-y-1.5">
          {delegation.outbound && (
            <Link
              to="/app/settings/delegation"
              className="block rounded-md border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-[11px] hover:border-violet-300"
            >
              <div className="flex items-center gap-1.5 font-semibold text-violet-900">
                <PlaneTakeoff className="h-3 w-3" />
                Out of office
              </div>
              <div className="text-violet-800 mt-0.5 truncate">
                → {delegation.outbound.delegate_name}
              </div>
            </Link>
          )}
          {(delegation.inbound ?? []).map((d) => (
            <Link
              key={d.id}
              to="/app/settings/delegation"
              className="block rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] hover:border-indigo-300"
            >
              <div className="flex items-center gap-1.5 font-semibold text-indigo-900">
                <UserCheck className="h-3 w-3" />
                Acting for
              </div>
              <div className="text-indigo-800 mt-0.5 truncate">{d.delegator_name}</div>
            </Link>
          ))}
        </div>
      )}

      {/* Navigation */}
      <nav
        ref={navRef}
        className="sidebar-nav relative flex flex-1 flex-col gap-1 overflow-y-auto overflow-x-hidden px-2 py-3"
        // Tapping a destination dismisses the drawer. Delegated from the nav
        // rather than added to each of the ~50 links, and scoped to anchors so
        // the section expanders (Admin, Reference Data, Logs) still work as
        // expanders. No-op at lg and up, where there is no drawer.
        onClick={(e) => {
          if (!isNarrowViewport || !onMobileClose) return;
          if ((e.target as HTMLElement).closest("a")) onMobileClose();
        }}
      >
        {/* Sliding selection pill — origin must be top-left of nav (top/left 0). */}
        <span
          aria-hidden
          className={cn(
            "sidebar-active-pill pointer-events-none absolute top-0 left-0 z-0 rounded-md bg-primary shadow-sm",
            "transition-[transform,width,height,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
            "motion-reduce:transition-none",
          )}
          style={{
            transform: `translate3d(${activePill.left}px, ${activePill.top}px, 0)`,
            width: activePill.width,
            height: activePill.height,
            opacity: activePill.ready ? 1 : 0,
          }}
        />

        {tenant && shown("/app/agent-studio") &&
          (user?.agent_capabilities?.manage || user?.agent_capabilities?.run) && (
            <SidebarTip label="Agent Studio" enabled={collapsed}>
              <Link
                to="/app/agent-studio"
                aria-label="Agent Studio"
                data-sidebar-active={isActive("/app/agent-studio") ? "true" : undefined}
                className={navItemClass(isActive("/app/agent-studio"))}
              >
                <Workflow className="h-4 w-4 flex-shrink-0" />
                <span className="sidebar-label flex-1">Agent Studio</span>
              </Link>
            </SidebarTip>
          )}

        {/* My Tasks — hidden for view-only roles, who never own a stage or
            transition and so would only ever see a permanently-empty list. */}
        {!isViewOnly && (
          <SidebarTip label={t("nav.myTasks")} enabled={collapsed}>
            <Link
              to="/app/tasks"
              aria-label={t("nav.myTasks")}
              data-sidebar-active={isActive("/app/tasks") ? "true" : undefined}
              className={navItemClass(isActive("/app/tasks"))}
            >
              <Inbox className="h-4 w-4 flex-shrink-0" />
              <span className="sidebar-label flex-1">{t("nav.myTasks")}</span>
              {myTasksHint > 0 && (
                <span
                  className={cn(
                    "sidebar-badge inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none",
                    isActive("/app/tasks")
                      ? "bg-primary-foreground text-primary"
                      : hasUrgentOrOverdue
                        ? "bg-red-600 text-white"
                        : downloadApprovalCount > 0
                          ? "bg-sky-600 text-white"
                          : "bg-primary text-primary-foreground",
                  )}
                  title={
                    downloadApprovalCount > 0
                      ? `${openTaskCount} task${openTaskCount === 1 ? "" : "s"}, ${downloadApprovalCount} download request${downloadApprovalCount === 1 ? "" : "s"}`
                      : `${openTaskCount} open task${openTaskCount === 1 ? "" : "s"}`
                  }
                  data-testid="badge-my-tasks"
                >
                  {myTasksHint > 99 ? "99+" : myTasksHint}
                </span>
              )}
            </Link>
          </SidebarTip>
        )}

        {/* Team Queue — migration 051. Only reviewer-team managers (and tenant
            admins) can read /api/team-tasks, so the link appears only for them. */}
        {!isViewOnly && managesTeam && shown("/app/team-queue") && (
          <SidebarTip label={t("nav.teamQueue")} enabled={collapsed}>
            <Link
              to="/app/team-queue"
              aria-label={t("nav.teamQueue")}
              data-sidebar-active={isActive("/app/team-queue") ? "true" : undefined}
              className={navItemClass(isActive("/app/team-queue"))}
              data-testid="link-team-queue"
            >
              <Users className="h-4 w-4 flex-shrink-0" />
              <span className="sidebar-label flex-1">{t("nav.teamQueue")}</span>
            </Link>
          </SidebarTip>
        )}

        {/* Review Meetings — Roadmap #24. Hidden for view-only roles, who can
            never run a batch transition; every action on the page is a
            reviewer's, and the backend gates each one regardless. */}
        {!isViewOnly && shown("/app/review-meetings") && (
          <SidebarTip label={t("nav.reviewMeetings")} enabled={collapsed}>
            <Link
              to="/app/review-meetings"
              aria-label={t("nav.reviewMeetings")}
              data-sidebar-active={isActive("/app/review-meetings") ? "true" : undefined}
              className={navItemClass(isActive("/app/review-meetings"))}
              data-testid="link-review-meetings"
            >
              <CalendarDays className="h-4 w-4 flex-shrink-0" />
              <span className="sidebar-label flex-1">{t("nav.reviewMeetings")}</span>
            </Link>
          </SidebarTip>
        )}

        {/* Notifications - user-scoped, visible to every user incl. designers */}
        <SidebarTip label={t("nav.notifications")} enabled={collapsed}>
          <Link
            to="/app/notifications"
            aria-label={t("nav.notifications")}
            data-sidebar-active={isActive("/app/notifications") ? "true" : undefined}
            className={cn(navItemClass(isActive("/app/notifications")), "relative")}
          >
            <span className="relative flex-shrink-0">
              <Bell className="h-4 w-4" />
              {notifUnread > 0 && (
                <span
                  className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-red-500 ring-2 ring-card"
                  aria-hidden
                  data-testid="dot-notifications-unread"
                />
              )}
            </span>
            <span className="sidebar-label flex-1">{t("nav.notifications")}</span>
            {notifUnread > 0 && (
              <span
                className={cn(
                  "sidebar-badge inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none",
                  isActive("/app/notifications")
                    ? "bg-primary-foreground text-primary"
                    : "bg-red-500 text-white",
                )}
                data-testid="badge-notifications-unread"
              >
                {notifUnread > 99 ? "99+" : notifUnread}
              </span>
            )}
          </Link>
        </SidebarTip>

        {/* F1: Internal Designers get Documents (view-only, assigned docs) */}
        {isInternalDesigner && (
          <SidebarTip label={t("nav.documents")} enabled={collapsed}>
            <Link
              to="/app/documents"
              aria-label={t("nav.documents")}
              data-sidebar-active={isActive("/app/documents") ? "true" : undefined}
              className={navItemClass(isActive("/app/documents"))}
            >
              <FileText className="h-4 w-4 flex-shrink-0" />
              <span className="sidebar-label">{t("nav.documents")}</span>
            </Link>
          </SidebarTip>
        )}

        {/* Insights, Delegation, Documents, Claims - hidden for designer-only users */}
        {!isDesignerOnly && (
          <>
            {/* Analytics & Insights — every dashboard/reporting destination,
                grouped so the ~15-item flat list this used to be doesn't push
                Documents and the creation tools below the fold. */}
            {!analyticsSection && insightsLink}
            {analyticsSection && renderSectionToggle(
              "Analytics & Insights",
              <BarChart3 className="h-4 w-4 flex-shrink-0" />,
              collapsed || analyticsOpen,
              setAnalyticsOpen,
              inAnalytics,
              "button-nav-analytics",
            )}
            {analyticsSection && (collapsed || analyticsOpen) && (
              <div className={collapsed ? "space-y-1" : "ml-3.5 space-y-0.5 border-l border-border pl-2.5"}>
                {insightsLink}

                {shown("/app/mission-control") && (
                  <SidebarTip label={t("nav.missionControl")} enabled={collapsed}>
                    <Link
                      to="/app/mission-control"
                      aria-label={t("nav.missionControl")}
                      data-sidebar-active={isActive("/app/mission-control") ? "true" : undefined}
                      className={navItemClass(isActive("/app/mission-control"))}
                    >
                      <Activity className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.missionControl")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/analytics/velocity") && (
                  <SidebarTip label={t("nav.contentVelocity")} enabled={collapsed}>
                    <Link
                      to="/app/analytics/velocity"
                      aria-label={t("nav.contentVelocity")}
                      data-sidebar-active={isActive("/app/analytics/velocity") ? "true" : undefined}
                      className={navItemClass(isActive("/app/analytics/velocity"))}
                    >
                      <GaugeIcon className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.contentVelocity")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/analytics/coverage") && (
                  <SidebarTip label={t("nav.contentCoverage")} enabled={collapsed}>
                    <Link
                      to="/app/analytics/coverage"
                      aria-label={t("nav.contentCoverage")}
                      data-sidebar-active={isActive("/app/analytics/coverage") ? "true" : undefined}
                      className={navItemClass(isActive("/app/analytics/coverage"))}
                    >
                      <Grid3x3 className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.contentCoverage")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {/* Modular content analytics — translated like every sibling
                    entry here, with the key added to both catalogues. Shipping
                    a literal would have made this the one nav item that stays
                    English when a reviewer switches the interface to Hindi. */}
                {shown("/app/analytics/modules") && (
                  <SidebarTip label={t("nav.moduleAnalytics")} enabled={collapsed}>
                    <Link
                      to="/app/analytics/modules"
                      aria-label={t("nav.moduleAnalytics")}
                      data-sidebar-active={isActive("/app/analytics/modules") ? "true" : undefined}
                      className={navItemClass(isActive("/app/analytics/modules"))}
                    >
                      <Blocks className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.moduleAnalytics")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/translation-coverage") && (
                  <SidebarTip label={t("nav.translationCoverage")} enabled={collapsed}>
                    <Link
                      to="/app/translation-coverage"
                      aria-label={t("nav.translationCoverage")}
                      data-sidebar-active={isActive("/app/translation-coverage") ? "true" : undefined}
                      className={navItemClass(isActive("/app/translation-coverage"))}
                    >
                      <Globe className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.translationCoverage")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {!isViewOnly && shown("/app/compliance-scoring") && (
                  <SidebarTip label="Compliance Scoring" enabled={collapsed}>
                    <Link
                      to="/app/compliance-scoring"
                      aria-label="Compliance Scoring"
                      data-sidebar-active={isActive("/app/compliance-scoring") ? "true" : undefined}
                      className={navItemClass(isActive("/app/compliance-scoring"))}
                    >
                      <Gauge className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">Compliance Scoring</span>
                    </Link>
                  </SidebarTip>
                )}
              </div>
            )}

            {/* Delegation - nothing to delegate for a role with no actionable
                stage, so hidden for view-only roles too. */}
            {!isViewOnly && (
              <SidebarTip label={t("nav.delegation")} enabled={collapsed}>
                <Link
                  to="/app/settings/delegation"
                  aria-label={t("nav.delegation")}
                  data-sidebar-active={isActive("/app/settings/delegation") ? "true" : undefined}
                  className={navItemClass(isActive("/app/settings/delegation"))}
                >
                  <UserCheck className="h-4 w-4 flex-shrink-0" />
                  <span className="sidebar-label">{t("nav.delegation")}</span>
                </Link>
              </SidebarTip>
            )}

            <SidebarTip label={t("nav.documents")} enabled={collapsed}>
              <Link
                to="/app/documents"
                aria-label={t("nav.documents")}
                data-sidebar-active={isActive("/app/documents") ? "true" : undefined}
                className={navItemClass(isActive("/app/documents"))}
              >
                <FileText className="h-4 w-4 flex-shrink-0" />
                <span className="sidebar-label">{t("nav.documents")}</span>
              </Link>
            </SidebarTip>

            {/* Binders — the binder list page (search / filter / sort), a peer
                of Documents. Binder pages themselves (/app/binders/:id) keep
                this entry highlighted. */}
            {shown("/app/binders") && (
              <SidebarTip label={t("nav.binders")} enabled={collapsed}>
                <Link
                  to="/app/binders"
                  aria-label={t("nav.binders")}
                  data-sidebar-active={isActive("/app/binders") ? "true" : undefined}
                  className={navItemClass(isActive("/app/binders"))}
                  data-testid="link-binders"
                >
                  <Library className="h-4 w-4 flex-shrink-0" />
                  <span className="sidebar-label">{t("nav.binders")}</span>
                </Link>
              </SidebarTip>
            )}

            {/* Cart (migration 107) — the user's private working set of
                documents, with a live count badge (99+). */}
            {shown("/app/cart") && (
              <SidebarTip label={t("nav.cart")} enabled={collapsed}>
                <Link
                  to="/app/cart"
                  aria-label={t("nav.cart")}
                  data-sidebar-active={isActive("/app/cart") ? "true" : undefined}
                  className={cn(navItemClass(isActive("/app/cart")), "relative")}
                  data-testid="link-cart"
                >
                  <span className="relative flex-shrink-0">
                    <ShoppingCart className="h-4 w-4" />
                    {cartCount > 0 && collapsed && (
                      <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary ring-2 ring-card" aria-hidden />
                    )}
                  </span>
                  <span className="sidebar-label flex-1">{t("nav.cart")}</span>
                  {cartCount > 0 && (
                    <span
                      className={cn(
                        "sidebar-badge inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none",
                        isActive("/app/cart") ? "bg-primary-foreground text-primary" : "bg-primary text-primary-foreground",
                      )}
                      data-testid="badge-cart-count"
                    >
                      {cartCount > 99 ? "99+" : cartCount}
                    </span>
                  )}
                </Link>
              </SidebarTip>
            )}

            {/* Content Creation — the brief/generation/AI-drafting toolchain,
                grouped for the same reason Analytics & Insights is above. */}
            {!isViewOnly && contentCreationSection && renderSectionToggle(
              "Content Creation",
              <Wand2 className="h-4 w-4 flex-shrink-0" />,
              collapsed || contentOpen,
              setContentOpen,
              inContentCreation,
              "button-nav-content-creation",
            )}
            {!isViewOnly && contentCreationSection && (collapsed || contentOpen) && (
              <div className={collapsed ? "space-y-1" : "ml-3.5 space-y-0.5 border-l border-border pl-2.5"}>
                {/* Two brief surfaces, deliberately both present: "Briefs" is
                    the guided, savable wizard (Roadmap #58) and "Generate from
                    Brief" is the existing one-page shortcut for when the
                    author already knows what they want. See
                    pages/briefs/index.tsx. */}
                {shown("/app/briefs") && (
                  <SidebarTip label={t("nav.briefs")} enabled={collapsed}>
                    <Link
                      to="/app/briefs"
                      aria-label={t("nav.briefs")}
                      data-sidebar-active={isActive("/app/briefs") ? "true" : undefined}
                      className={navItemClass(isActive("/app/briefs"))}
                    >
                      <ClipboardList className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.briefs")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/generate-from-brief") && (
                  <SidebarTip label={t("nav.generateFromBrief")} enabled={collapsed}>
                    <Link
                      to="/app/generate-from-brief"
                      aria-label={t("nav.generateFromBrief")}
                      data-sidebar-active={isActive("/app/generate-from-brief") ? "true" : undefined}
                      className={navItemClass(isActive("/app/generate-from-brief"))}
                    >
                      <Wand2 className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.generateFromBrief")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/ai-assistant") && (
                  <SidebarTip label={t("nav.aiAssistant")} enabled={collapsed}>
                    <Link
                      to="/app/ai-assistant"
                      aria-label={t("nav.aiAssistant")}
                      data-sidebar-active={isActive("/app/ai-assistant") ? "true" : undefined}
                      className={navItemClass(isActive("/app/ai-assistant"))}
                    >
                      <Sparkles className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">{t("nav.aiAssistant")}</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/ai-localization") && (
                  <SidebarTip label="AI Localization" enabled={collapsed}>
                    <Link
                      to="/app/ai-localization"
                      aria-label="AI Localization"
                      data-sidebar-active={isActive("/app/ai-localization") ? "true" : undefined}
                      className={navItemClass(isActive("/app/ai-localization"))}
                    >
                      <Languages className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">AI Localization</span>
                    </Link>
                  </SidebarTip>
                )}

                {shown("/app/ai-repurposing") && (
                  <SidebarTip label="AI Repurposing" enabled={collapsed}>
                    <Link
                      to="/app/ai-repurposing"
                      aria-label="AI Repurposing"
                      data-sidebar-active={isActive("/app/ai-repurposing") ? "true" : undefined}
                      className={navItemClass(isActive("/app/ai-repurposing"))}
                    >
                      <Recycle className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">AI Repurposing</span>
                    </Link>
                  </SidebarTip>
                )}

                {showTemplatesLink && (
                  <SidebarTip label="Templates" enabled={collapsed}>
                    <Link
                      to={shown("/app/templates") ? "/app/templates" : "/app/templates?tab=email"}
                      aria-label="Templates"
                      data-testid="nav-templates"
                      data-sidebar-active={templatesActive ? "true" : undefined}
                      className={navItemClass(templatesActive)}
                    >
                      <LayoutTemplate className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">Templates</span>
                    </Link>
                  </SidebarTip>
                )}

                {/* F4 — campaigns sit with the brief/generation tools because a
                    variant set generated from a brief IS a campaign. */}
                {shown("/app/campaigns") && (
                  <SidebarTip label="Campaigns" enabled={collapsed}>
                    <Link
                      to="/app/campaigns"
                      aria-label="Campaigns"
                      data-sidebar-active={isActive("/app/campaigns") ? "true" : undefined}
                      className={navItemClass(isActive("/app/campaigns"))}
                    >
                      <Megaphone className="h-4 w-4 flex-shrink-0" />
                      <span className="sidebar-label">Campaigns</span>
                    </Link>
                  </SidebarTip>
                )}
              </div>
            )}

            {/* CRM publishing is part of Publish Content; without the Publishing section that page stands on its own. */}
            {canSeeCrmPublishing && !showPublishingSection && crmPublishingLink}

            {/* Digital Asset Management — the library and everything that hangs
                off it. Hidden from view-only users, who have nothing to upload
                or curate. Now a collapsible section like the ones above,
                instead of a static header, for the same length reasons. */}
            {!isViewOnly && damItems.length > 0 && renderSectionToggle(
              "Digital Assets",
              <Images className="h-4 w-4 flex-shrink-0" />,
              collapsed || damOpen,
              setDamOpen,
              inDam,
              "button-nav-digital-assets",
            )}
            {!isViewOnly && damItems.length > 0 && (collapsed || damOpen) && (
              <div className={collapsed ? "space-y-1" : "ml-3.5 space-y-0.5 border-l border-border pl-2.5"}>
                {damItems.map((item) => (
                  <SidebarTip key={item.path} label={item.label} enabled={collapsed}>
                    <Link
                      to={item.path}
                      aria-label={item.label}
                      data-sidebar-active={isActive(item.path) ? "true" : undefined}
                      className={navItemClass(isActive(item.path))}
                    >
                      {item.icon}
                      <span className="sidebar-label">{item.label}</span>
                    </Link>
                  </SidebarTip>
                ))}
              </div>
            )}

            {/* Publishing / Distribution (migration 091). Hidden from view-only
                users for the same reason the DAM section is: there is nothing
                here for someone who cannot act on material. */}
            {showPublishingSection && renderSectionToggle(
              "Publishing",
              <Send className="h-4 w-4 flex-shrink-0" />,
              collapsed || publishingNavOpen,
              setPublishingNavOpen,
              inPublishingNav,
              "button-nav-publishing",
            )}
            {showPublishingSection && (collapsed || publishingNavOpen) && (
              <div className={collapsed ? "space-y-1" : "ml-3.5 space-y-0.5 border-l border-border pl-2.5"}>
                {publishingItems.map((item) => (
                  <Fragment key={item.path}>
                    <SidebarTip label={item.label} enabled={collapsed}>
                      <Link
                        to={item.path}
                        aria-label={item.label}
                        data-sidebar-active={item.path === activePublishingPath ? "true" : undefined}
                        className={navItemClass(item.path === activePublishingPath)}
                      >
                        {item.icon}
                        <span className="sidebar-label">{item.label}</span>
                      </Link>
                    </SidebarTip>
                  </Fragment>
                ))}
              </div>
            )}

            {/* CMS-173: PI Documents + Claims Library promoted below Documents when the tenant's nav flag is on */}
            {promotePiClaimsNav && (
              <>
                <SidebarTip label={t("nav.piDocuments")} enabled={collapsed}>
                  <Link
                    to={PI_DOCUMENTS_PATH}
                    aria-label={t("nav.piDocuments")}
                    data-sidebar-active={isActive(PI_DOCUMENTS_PATH) ? "true" : undefined}
                    className={navItemClass(isActive(PI_DOCUMENTS_PATH))}
                  >
                    <BookOpen className="h-4 w-4 flex-shrink-0" />
                    <span className="sidebar-label">{t("nav.piDocuments")}</span>
                  </Link>
                </SidebarTip>
                <SidebarTip label={t("nav.claimsLibrary")} enabled={collapsed}>
                  <Link
                    to={CLAIMS_LIBRARY_PATH}
                    aria-label={t("nav.claimsLibrary")}
                    data-sidebar-active={isActive(CLAIMS_LIBRARY_PATH) ? "true" : undefined}
                    className={navItemClass(isActive(CLAIMS_LIBRARY_PATH))}
                  >
                    <MessageSquareQuote className="h-4 w-4 flex-shrink-0" />
                    <span className="sidebar-label">{t("nav.claimsLibrary")}</span>
                  </Link>
                </SidebarTip>
              </>
            )}
          </>
        )}

        {/* Documents filters - collapsible section directly below Documents /
            PI Documents / Claims Library. Only rendered on the Documents list
            route (filters apply to that list) and only at lg+ - narrower
            screens use the slide-out drawer on the Documents page itself.
            Filter state lives in DocumentFiltersProvider
            (localStorage-persisted), so it survives navigation and refresh. */}
        {(!isDesignerOnly || isInternalDesigner) && location.pathname === "/app/documents" && !collapsed && (
          <div className="hidden lg:block pt-2">
            <button
              onClick={() => setFiltersOpen((v) => !v)}
              className="w-full flex items-center gap-2.5 h-9 px-3 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors duration-150"
              data-testid="button-sidebar-filters"
            >
              <SlidersHorizontal className="h-4 w-4 flex-shrink-0" />
              <span className="flex-1 text-left">Filters</span>
              {activeFilterCount > 0 && (
                <span className="inline-flex items-center justify-center min-w-5 h-5 px-1.5 rounded-full bg-primary/10 text-primary text-[10px] font-semibold">
                  {activeFilterCount}
                </span>
              )}
              {filtersOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            {filtersOpen && (
              <div className="mt-1 px-1">
                <DocumentFilterPanel />
              </div>
            )}
          </div>
        )}

        {isTenantAdmin && (
          <>
            <div className="sidebar-section-label pt-2 pb-1">
              <div className="sidebar-label px-3 text-[10px] font-semibold text-muted-foreground uppercase tracking-widest">
                Administration
              </div>
            </div>

            {/* Admin Console: accordion when expanded; flyout when collapsed so
                the long nested list stays reachable without blowing up the rail. */}
            <div className="sidebar-admin">
              {collapsed ? (
                <Popover open={adminFlyoutOpen} onOpenChange={setAdminFlyoutOpen}>
                  <Tooltip delayDuration={0} open={adminFlyoutOpen ? false : undefined}>
                    <TooltipTrigger asChild>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          aria-label={t("nav.adminConsole")}
                          aria-expanded={adminFlyoutOpen}
                          data-sidebar-active={adminConsoleActive ? "true" : undefined}
                          className={cn(
                            "sidebar-nav-item relative z-[1] flex w-full items-center justify-center gap-0 h-9 rounded-md text-sm font-medium",
                            "transition-colors duration-200 ease-out",
                            // Selected (primary pill) ONLY on real admin/reference/console routes.
                            // Opening the flyout alone must not steal selection from Documents etc.
                            adminConsoleActive
                              ? "text-primary-foreground"
                              : adminFlyoutOpen
                                ? "text-foreground bg-muted ring-1 ring-border"
                                : "text-muted-foreground hover:text-foreground hover:bg-muted/70",
                          )}
                          data-testid="button-admin-console"
                        >
                          <Settings className="h-4 w-4 flex-shrink-0" />
                        </button>
                      </PopoverTrigger>
                    </TooltipTrigger>
                    <TooltipContent
                      side="right"
                      align="center"
                      sideOffset={8}
                      className="z-[200] border border-border/60 bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-lg"
                    >
                      {t("nav.adminConsole")}
                    </TooltipContent>
                  </Tooltip>
                  <PopoverContent
                    side="right"
                    align="start"
                    sideOffset={8}
                    avoidCollisions
                    className="z-[200] w-56 p-0 border border-border bg-popover shadow-xl rounded-lg overflow-hidden"
                  >
                    <div className="border-b border-border px-3 py-2.5 bg-muted/40">
                      <div className="text-xs font-semibold text-foreground">{t("nav.adminConsole")}</div>
                      <div className="text-[10px] text-muted-foreground">Administration tools</div>
                    </div>
                    <div className="max-h-[min(26rem,72vh)] overflow-y-auto p-1.5 space-y-px">
                      <p className="px-2 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                        {t("nav.referenceData")}
                      </p>
                      {refDataItems.map((item) => renderAdminLeaf(item, () => setAdminFlyoutOpen(false)))}
                      {!promotePiClaimsNav && (
                        renderAdminLeaf(
                          {
                            label: t("nav.claimsLibrary"),
                            path: CLAIMS_LIBRARY_PATH,
                            icon: <MessageSquareQuote className="h-3.5 w-3.5" />,
                          },
                          () => setAdminFlyoutOpen(false),
                        )
                      )}
                      <div className="my-1 border-t border-border/60" />
                      <p className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                        Console
                      </p>
                      {adminConsoleLinks.map((item) =>
                        renderAdminLeaf(item, () => setAdminFlyoutOpen(false)),
                      )}
                      {canSeeLogs && (
                        <>
                          <div className="my-1 border-t border-border/60" />
                          <p className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                            {t("nav.logs")}
                          </p>
                          {logLinks.map((item) =>
                            renderAdminLeaf(item, () => setAdminFlyoutOpen(false)),
                          )}
                        </>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setAdminOpen((v) => !v)}
                    aria-label={t("nav.adminConsole")}
                    aria-expanded={adminOpen}
                    data-sidebar-active={adminConsoleActive && !adminOpen ? "true" : undefined}
                    className={cn(
                      "sidebar-nav-item relative z-[1] flex w-full items-center gap-2.5 h-9 px-3 rounded-md text-sm font-medium",
                      "transition-colors duration-200 ease-out",
                      adminConsoleActive && !adminOpen
                        ? "text-primary-foreground"
                        : adminOpen
                          ? "text-foreground bg-muted/60"
                          : "text-muted-foreground hover:text-foreground hover:bg-muted/70",
                    )}
                    data-testid="button-admin-console"
                  >
                    <Settings className="h-4 w-4 flex-shrink-0" />
                    <span className="sidebar-label flex-1 text-left">{t("nav.adminConsole")}</span>
                    {adminOpen
                      ? <ChevronDown className="sidebar-disclosure h-3.5 w-3.5" />
                      : <ChevronRight className="sidebar-disclosure h-3.5 w-3.5" />}
                  </button>

                  {adminOpen && (
                    <div className="ml-3.5 mt-0.5 space-y-0.5 border-l border-border pl-2.5">
                      <button
                        type="button"
                        onClick={() => setRefDataOpen((v) => !v)}
                        className={cn(
                          "w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-medium transition-colors",
                          inRefData && !isPromotedAdminRoute
                            ? "text-foreground font-semibold"
                            : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                        )}
                        data-testid="button-reference-data"
                      >
                        <Database className="h-3.5 w-3.5 flex-shrink-0" />
                        <span className="flex-1 text-left">{t("nav.referenceData")}</span>
                        {refDataOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                      </button>

                      {refDataOpen && (
                        <div className="ml-3 space-y-0.5" data-testid="ref-data-children">
                          {refDataItems.map((item) => renderAdminLeaf(item))}
                        </div>
                      )}

                      {!promotePiClaimsNav &&
                        renderAdminLeaf({
                          label: t("nav.claimsLibrary"),
                          path: CLAIMS_LIBRARY_PATH,
                          icon: <MessageSquareQuote className="h-3.5 w-3.5" />,
                        })}

                      {adminConsoleLinks.map((item) => renderAdminLeaf(item))}

                      {canSeeLogs && (
                        <>
                          <button
                            type="button"
                            onClick={() => setLogsOpen((v) => !v)}
                            className={cn(
                              "w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-medium transition-colors",
                              inLogs
                                ? "text-foreground"
                                : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                            )}
                          >
                            <ScrollText className="h-3.5 w-3.5 flex-shrink-0" />
                            <span className="flex-1 text-left">{t("nav.logs")}</span>
                            {logsOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                          </button>
                          {logsOpen && (
                            <div className="ml-3 space-y-0.5">
                              {logLinks.map((item) => renderAdminLeaf(item))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>            
          </>
        )}

        {!isTenantAdmin && !isDesignerOnly && canSeeLogs && (
          <>
            <div className="sidebar-section-label pt-2 pb-1">
              <div className="sidebar-label px-3 text-[10px] font-semibold text-muted-foreground uppercase tracking-widest">
                {t("nav.logs")}
              </div>
            </div>
            {logLinks.map((item) => (
              <SidebarTip key={item.path} label={item.label} enabled={collapsed}>
                <Link
                  to={item.path}
                  aria-label={item.label}
                  data-sidebar-active={isActive(item.path) ? "true" : undefined}
                  className={navItemClass(isActive(item.path))}
                >
                  <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center [&>svg]:h-4 [&>svg]:w-4">
                    {item.icon}
                  </span>
                  <span className="sidebar-label">{item.label}</span>
                </Link>
              </SidebarTip>
            ))}
          </>
        )}
      </nav>

      {/* Footer - Sciagen attribution + session controls */}
      <div className="sidebar-footer flex flex-col gap-1 border-t border-border px-2 py-3">
        {/* Step 22 (profile page): avatar + display_name as clickable
            profile entry. Replaces the plain "My Profile" link. */}
        <SidebarTip label="My Profile" enabled={collapsed}>
          <Link
            to="/app/profile"
            aria-label="My Profile"
            className={cn(
              "sidebar-nav-item flex items-center gap-2.5 h-9 px-2 rounded-md transition-[background-color] duration-150",
              isActive("/app/profile") || isActive("/app/settings/profile")
                ? "bg-primary/10"
                : "hover:bg-muted/70",
            )}
          >
            <UserAvatar
              userId={user?.id ?? null}
              name={user?.effective_display_name ?? user?.name}
              avatarPath={user?.avatar_path}
              size={28}
              className="!bg-primary"
            />
            <div className="sidebar-profile-copy min-w-0 flex-1">
              <div className="text-xs font-semibold text-foreground truncate">
                {user?.effective_display_name ?? user?.name ?? "-"}
              </div>
              <div className="text-[10px] text-muted-foreground truncate">{user?.email}</div>
            </div>
          </Link>
        </SidebarTip>
        <RaiseRequestButton collapsed={collapsed} />
        <SidebarTip label={t("nav.signOut")} enabled={collapsed}>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleLogout}
            className="sidebar-nav-item w-full justify-start gap-2 text-xs text-muted-foreground h-9 px-3"
            aria-label={t("nav.signOut")}
          >
            <LogOut className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="sidebar-label">{t("nav.signOut")}</span>
          </Button>
        </SidebarTip>
        <div className="sidebar-product-attribution pt-2 mt-1 border-t border-border/60 flex items-center gap-2 px-2 opacity-60">
          <img
            src={PRODUCT_OWNER.logo_url}
            alt={PRODUCT_OWNER.name}
            className="h-3.5 w-auto"
          />
          <span className="text-[10px] text-muted-foreground tracking-wide">
            {PRODUCT.name} <span className="opacity-70">by {PRODUCT_OWNER.name}</span>
          </span>
        </div>
        <AppVersionLabel className="sidebar-version block px-2 text-[10px] text-muted-foreground/70" />
      </div>
    </aside>
    </>
  );
}
