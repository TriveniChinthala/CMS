import { createBrowserRouter, RouterProvider, Routes, Route, Navigate, useParams, useSearchParams } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/context/AuthContext";
import LanguageSync from "@/components/LanguageSync";
import AppLayout from "@/layouts/app-layout";
import { AgentStudioHost } from "@/features/agent-studio/host/AgentStudioHost";
import Login from "@/pages/login";
import AdminLogin from "@/pages/admin-login";
import ForgotPassword from "@/pages/forgot-password";
import EmailDocumentView from "@/pages/public/email-document-view";
import NotFound from "@/pages/not-found";
import ResetPassword from "@/pages/reset-password";
import PlatformLayout from "@/pages/platform/layout";
import PlatformDashboard from "@/pages/platform/dashboard";
import PlatformTenants from "@/pages/platform/tenants";
import PlatformTenantDetail from "@/pages/platform/tenant-detail";
import PlatformAppVersion from "@/pages/platform/app-version";
import PlatformAdoptionPage from "@/pages/platform/adoption";
import PlatformStoragePage from "@/pages/platform/storage";
import PlatformAuditLog from "@/pages/platform/audit-log";
import PlatformErrorLog from "@/pages/platform/error-log";
import InsightsPage from "@/pages/insights";
import MyTasks from "@/pages/tasks";
import NotificationsPage from "@/pages/notifications";
import Documents from "@/pages/documents";
import { RequireCrmFunction } from "@/components/RequireCrmFunction";
import NewDocument from "@/pages/documents/new";
import UploadMultipleDocuments from "@/pages/documents/upload-multiple";
import BulkJobsPage from "@/pages/bulk-jobs";
import CartPageView from "@/pages/cart";
import CartViewer from "@/pages/cart-viewer";
import BindersPage from "@/pages/binders";
import BinderPage from "@/pages/binders/detail";
import BinderViewerPage from "@/pages/binders/viewer";
import BinderTemplatesPage from "@/pages/admin/binder-templates";
import ExportStatusPage from "@/pages/export-status";
import DocumentDetail from "@/pages/documents/detail";
import AssetPageView from "@/pages/documents/AssetPageView";
import Brands from "@/pages/admin/reference/brands";
import ProductsPage from "@/pages/admin/reference/products";
import Molecules from "@/pages/admin/reference/molecules";
import TherapyAreas from "@/pages/admin/reference/therapy-areas";
import Countries from "@/pages/admin/reference/countries";
import RegulatoryAuthorities from "@/pages/admin/reference/regulatory-authorities";
import PiDocuments from "@/pages/admin/reference/pi-documents";
import ObjectTypes from "@/pages/admin/object-types/index";
import ObjectTypeDetail from "@/pages/admin/object-types/detail";
import RolesPage from "@/pages/admin/roles";
import SkusPage from "@/pages/admin/reference/skus";
import SkuCodeTemplatesPage from "@/pages/admin/reference/sku-code-templates";
import UsersPage from "@/pages/admin/users";
import Lifecycles from "@/pages/admin/lifecycles/index";
import LifecycleDetail from "@/pages/admin/lifecycles/detail";


// Legacy redirect: /app/admin/lifecycles/:id → /app/admin/workflows/:id
function LifecycleIdRedirect() {
  const { id } = useParams();
  return <Navigate to={`/app/admin/workflows/${id}`} replace />;
}

// Legacy redirect: /app/admin/object-types/:id → /app/admin/content-types/:id
// (object-types page renamed to content-types — see the route-name fix below).
function ObjectTypeIdRedirect() {
  const { id } = useParams();
  return <Navigate to={`/app/admin/content-types/${id}`} replace />;
}

/**
 * Legacy /app/admin/crm-email-templates redirect: Email template management and publishing
 * now live inside Publish Content -> CRM · Email (/app/publishing/queue?tab=email).
 * Preserves deep-linked review IDs (?id=123) and status/facet filters.
 */
/** /app/distribution and /app/crm-publishing: now the CRM tabs of Publish Content (same query, ?tab kept). */
function CrmPublishingRedirect() {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  if (!next.get("tab")) next.set("tab", "crm");
  return <Navigate to={`/app/publishing/queue?${next.toString()}`} replace />;
}

function LegacyCrmEmailRedirect() {
  const [params] = useSearchParams();
  const id = Number(params.get("id"));
  if (Number.isInteger(id) && id > 0) {
    return <Navigate to={`/app/admin/crm-email-templates/review/${id}`} replace />;
  }
  const next = new URLSearchParams(params);
  next.set("tab", "email");
  next.delete("id");
  // Notifications link ?lifecycle=<id> ("passed MLR review, ready to publish"): select that email.
  const lifecycle = Number(params.get("lifecycle"));
  next.delete("lifecycle");
  if (Number.isInteger(lifecycle) && lifecycle > 0 && !next.get("lifecycleId")) next.set("lifecycleId", String(lifecycle));
  return <Navigate to={`/app/publishing/queue?${next.toString()}`} replace />;
}
import ApprovalCodes from "@/pages/admin/approval-codes/index";
import ApprovalCodeRegistry from "@/pages/admin/ApprovalCodeRegistry";
import ReviewerTeams from "@/pages/admin/ReviewerTeams";
import TeamQueue from "@/pages/TeamQueue";
import ClaimsPage from "@/pages/admin/claims";
import EmailLogPage from "@/pages/admin/email-log";
import TenantAuditLogPage from "@/pages/admin/audit-log";
import AiAuditLogPage from "@/pages/admin/ai-audit-log";
import PersonasPage from "@/pages/admin/personas";
import RetentionDashboardPage from "@/pages/admin/retention-dashboard";
import IntegrationCatalogPage from "@/pages/admin/integration-catalog";
import CampaignsPage from "@/pages/campaigns";
import CampaignDetail from "@/pages/campaigns/detail";
import TenantErrorLogPage from "@/pages/admin/error-log";
import EmailTemplatesPage from "@/pages/admin/email-templates";
import CrmTemplateEditorPage from "@/pages/admin/crm-email/crm-template-editor";
import CrmEmailReviewPage from "@/pages/admin/crm-email-review";
import PlatformEmailConfigurationPage from "@/pages/platform/email-configuration";
import PlatformIntegrationsPage from "@/pages/platform/integrations";
import PlatformAnthropicPage from "@/pages/platform/anthropic";
import PlatformSalesforceOAuthPage from "@/pages/platform/salesforce-oauth";
import NewClaimPage from "@/pages/admin/claims-new";
import ClaimDetailPage from "@/pages/admin/claims-detail";
import TextAssetsPage from "@/pages/admin/text-assets";
import SolutionTemplatePage from "@/pages/admin/solution-template";
import MasterDataHubPage from "@/pages/admin/master-data-hub";
import BrandingPage from "@/pages/admin/branding";
import DelegationSettings from "@/pages/settings/delegation";
import AiConnectionsSettings from "@/pages/settings/ai-connections";
import McpConfigAdmin from "@/pages/admin/mcp-config";
import WebhooksAdmin from "@/pages/admin/webhooks";
import CanvaAdmin from "@/pages/admin/canva";
import ControlledVocabularies from "@/pages/admin/controlled-vocabularies";
import ReviewMeetingsPage from "@/pages/review-meetings";
import ReviewMeetingDetail from "@/pages/review-meetings/detail";
import AiAssistantPage from "@/pages/ai-assistant";
import ComplianceScoringPage from "@/pages/compliance-scoring";
import TemplatesIndexPage from "@/pages/templates/index";
import TemplateEditorPage from "@/pages/templates/editor";
import AiPlaygroundPage from "@/pages/admin/ai-playground";
import AiLocalizationPage from "@/pages/ai-localization";
import AiRepurposingPage from "@/pages/ai-repurposing";
import BrandGuidelinesPage from "@/pages/admin/BrandGuidelines";
import TemplateManagerPage from "@/pages/admin/TemplateManager";
import MLRChecklistsPage from "@/pages/admin/MLRChecklists";
import DesignEditorPage from "@/pages/DesignEditor";
import TranslationComparePage from "@/pages/TranslationCompare";
import TranslationCoveragePage from "@/pages/TranslationCoverage";
import ContentVelocityPage from "@/pages/analytics/ContentVelocity";
import ContentCoveragePage from "@/pages/analytics/ContentCoverage";
import MissionControlPage from "@/pages/analytics/MissionControl";
import ModuleAnalyticsPage from "@/pages/analytics/module-analytics";
import AgencyPortalPage from "@/pages/agency/AgencyPortal";
import AgenciesPage from "@/pages/admin/Agencies";
import AgencyPerformancePage from "@/pages/admin/AgencyPerformance";
import RegulatoryRulesPage from "@/pages/admin/RegulatoryRules";
import TerminologyManagementPage from "@/pages/admin/TerminologyManagement";
import RiskScoreConfigPage from "@/pages/admin/RiskScoreConfig";
import TemplateZoneEditorPage from "@/pages/admin/TemplateZoneEditor";
import EmailLayoutBuilderPage from "@/pages/admin/EmailLayoutBuilder";
import GenerateFromBriefPage from "@/pages/GenerateFromBrief";
import BriefsPage from "@/pages/briefs";
import BriefWizardPage from "@/pages/briefs/wizard";
import ProfilePage from "@/pages/profile";
import AdminDelegationsPage from "@/pages/admin/delegations";
import CalendarsPage from "@/pages/admin/calendars";
import AdminSettingsPage from "@/pages/admin/settings";
import AdminSecurityPage from "@/pages/admin/security";
import AdminMfaPolicyPage from "@/pages/admin/mfa-policy";
import MfaPrivacyPage from "@/pages/mfa-privacy";
import ContentTypesPage from "@/pages/admin/content-types";
import DivisionsPage from "@/pages/admin/reference/divisions";
import BusinessUnitsPage from "@/pages/admin/reference/business-units";
import DocumentCategoriesPage from "@/pages/admin/reference/document-categories";
import OrganizationPage from "@/pages/admin/organization";
import MethodsOfDeliveryPage from "@/pages/admin/reference/methods-of-delivery";
import LanguagesPage from "@/pages/admin/reference/languages";
import DocumentStatesPage from "@/pages/admin/reference/document-states";
import PackShotsPage from "@/pages/dam/PackShots";
import AssetLibraryPage from "@/pages/dam/AssetLibrary";
import CollectionsPage from "@/pages/dam/Collections";
import LegalHoldsPage from "@/pages/admin/legal-holds";
import PrivacyPage from "@/pages/admin/privacy";
import BrandPortalPage from "@/pages/dam/BrandPortal";
import DamDashboardPage from "@/pages/dam/Dashboard";
import PublishingChannelsPage from "@/pages/admin/PublishingChannels";
import DistributionListsPage from "@/pages/admin/DistributionLists";
import EmailRecipientListsPage from "@/pages/admin/EmailRecipientLists";
import PublishingDashboard from "@/pages/publishing/Dashboard";
import PublishQueuePage from "@/pages/publishing/PublishQueue";
import PublishingAnalyticsPage from "@/pages/publishing/Analytics";
import { PublicationCalendar } from "@/components/publishing/PublicationCalendar";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Never retry deterministic client errors (401/403/404 etc). Retrying a
      // 4xx can't succeed, but keeps `isLoading` true through exponential
      // backoff - which is what made screens like the document detail hang on
      // "Loading…" for several seconds after a permission-denied response.
      // Transient 5xx / network failures still get a couple of retries.
      retry: (failureCount, error) => {
        const status = (error as Error & { status?: number }).status;
        if (typeof status === "number" && status >= 400 && status < 500) return false;
        return failureCount < 2;
      },
    },
  },
});

function RootRedirect() {
  const { loading, userType, user } = useAuth();
  if (loading) return <div className="min-h-screen bg-background" />;
  if (userType === "user") {
    // Step 22 (profile page): honour the per-user default landing.
    const landing = user?.default_landing ?? "tasks";
    return <Navigate to={`/app/${landing}`} replace />;
  }
  if (userType === "admin") return <Navigate to="/platform-admin" replace />;
  return <Navigate to="/login" replace />;
}

function RequireAuth({
  children,
  requiredType,
}: {
  children: React.ReactElement;
  requiredType: "user" | "admin";
}) {
  const { loading, userType } = useAuth();
  if (loading) return <div className="min-h-screen bg-background" />;
  if (userType !== requiredType) {
    return <Navigate to={requiredType === "user" ? "/login" : "/login"} replace />;
  }
  return children;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<Login />} />
      <Route path="/mfa-privacy" element={<MfaPrivacyPage />} />
      <Route path="/admin/login" element={<AdminLogin />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      {/* Public, view-only document link in approved emails (no account needed). */}
      <Route path="/v/:token" element={<EmailDocumentView />} />
      {/* A link cut off before its token ("/v/"): the viewer's own "no longer available" page, not a blank screen. */}
      <Route path="/v" element={<EmailDocumentView />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route
        path="/app"
        element={
          <RequireAuth requiredType="user">
            <AppLayout />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="/app/tasks" replace />} />
        <Route path="agent-studio/*" element={<AgentStudioHost />} />
        <Route path="tasks" element={<MyTasks />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="insights" element={<InsightsPage />} />
        <Route path="dashboard" element={<InsightsPage />} />
        <Route path="documents" element={<Documents />} />
        <Route path="documents/new" element={<NewDocument />} />
        <Route path="documents/upload-multiple" element={<UploadMultipleDocuments />} />
        <Route path="bulk-jobs" element={<BulkJobsPage />} />
        <Route path="bulk-jobs/:id" element={<BulkJobsPage />} />
        <Route path="cart" element={<CartPageView />} />
        <Route path="cart/view" element={<CartViewer />} />
        <Route path="binders" element={<BindersPage />} />
        <Route path="binders/:id" element={<BinderPage />} />
        <Route path="binders/:id/view" element={<BinderViewerPage />} />
        <Route path="exports/:id" element={<ExportStatusPage />} />
        <Route path="documents/:id" element={<DocumentDetail />} />
        {/* CRM Publishing is part of Publish Content (its CRM tabs); the old addresses keep working for saved links. */}
        <Route path="distribution" element={<CrmPublishingRedirect />} />
        <Route path="crm-publishing" element={<CrmPublishingRedirect />} />
        <Route path="dam/assets" element={<AssetLibraryPage />} />
        <Route path="dam/pack-shots" element={<PackShotsPage />} />
        <Route path="dam/collections" element={<CollectionsPage />} />
        <Route path="portal" element={<BrandPortalPage />} />
        <Route path="dam/dashboard" element={<DamDashboardPage />} />
        <Route path="admin/reference/brands" element={<Brands />} />
        <Route path="admin/reference/products" element={<ProductsPage />} />
        <Route path="admin/reference/molecules" element={<Molecules />} />
        <Route path="admin/reference/therapy-areas" element={<TherapyAreas />} />
        <Route path="admin/reference/countries" element={<Countries />} />
        <Route path="admin/reference/regulatory-authorities" element={<RegulatoryAuthorities />} />
        <Route path="admin/reference/pi-documents" element={<PiDocuments />} />
        {/* "Content Types" (Promotional/Non-Promotional structure & fields) —
            was at admin/object-types, which collided with the OTHER admin
            page's own "Content Types" label. Renamed so the URL matches what
            the sidebar and page title actually call it. */}
        <Route path="admin/content-types" element={<ObjectTypes />} />
        <Route path="admin/content-types/:id" element={<ObjectTypeDetail />} />
        {/* Legacy path redirects - object-types renamed to content-types */}
        <Route path="admin/object-types" element={<Navigate to="/app/admin/content-types" replace />} />
        <Route path="admin/object-types/:id" element={<ObjectTypeIdRedirect />} />
        <Route path="admin/roles" element={<RolesPage />} />
        <Route path="admin/reference/skus" element={<SkusPage />} />
        <Route path="admin/reference/sku-code-templates" element={<SkuCodeTemplatesPage />} />
        <Route path="admin/reference/divisions" element={<DivisionsPage />} />
        <Route path="admin/reference/business-units" element={<BusinessUnitsPage />} />
        {/* Roadmap #12 — security categories (tenant-admin gated server-side). */}
        <Route path="admin/reference/document-categories" element={<DocumentCategoriesPage />} />
        <Route path="admin/organization" element={<OrganizationPage />} />
        <Route path="admin/reference/methods-of-delivery" element={<MethodsOfDeliveryPage />} />
        <Route path="admin/reference/languages" element={<LanguagesPage />} />
        <Route path="admin/reference/document-states" element={<DocumentStatesPage />} />
        <Route path="admin/skus" element={<Navigate to="/app/admin/reference/skus" replace />} />
        <Route path="admin/users" element={<UsersPage />} />
        <Route path="admin/workflows" element={<Lifecycles />} />
        <Route path="admin/workflows/:id" element={<LifecycleDetail />} />
        {/* Legacy path redirects - Lifecycles renamed to Workflows */}
        <Route path="admin/lifecycles" element={<Navigate to="/app/admin/workflows" replace />} />
        <Route path="admin/lifecycles/:id" element={<LifecycleIdRedirect />} />
        <Route path="admin/approval-codes" element={<ApprovalCodes />} />
        <Route path="admin/approval-code-registry" element={<ApprovalCodeRegistry />} />
        <Route path="admin/reviewer-teams" element={<ReviewerTeams />} />
        <Route path="team-queue" element={<TeamQueue />} />
        <Route path="admin/email-log" element={<EmailLogPage />} />
        <Route path="admin/audit-log" element={<TenantAuditLogPage />} />
        {/* F13 — AI interaction audit trail. Tenant-admin gated inside the page,
            like every other admin route in this file. */}
        <Route path="admin/ai-audit-log" element={<AiAuditLogPage />} />
        {/* F10 — HCP persona registry. Tenant-admin gated inside the page. */}
        <Route path="admin/personas" element={<PersonasPage />} />
        {/* F16/F19 — retention policies and the retention dashboard, one screen. */}
        <Route path="admin/retention" element={<RetentionDashboardPage />} />
        {/* F20 — the TENANT-admin integration catalog. Distinct from
            /platform-admin/integrations, which is the cross-tenant view. */}
        <Route path="admin/integrations" element={<IntegrationCatalogPage />} />
        <Route path="admin/error-log" element={<TenantErrorLogPage />} />
        <Route path="admin/email-templates" element={<EmailTemplatesPage />} />
        <Route path="admin/crm-email-templates" element={<RequireCrmFunction fn="email_template"><LegacyCrmEmailRedirect /></RequireCrmFunction>} />
        <Route path="admin/crm-email-templates/review/:id" element={<RequireCrmFunction fn="email_template"><CrmEmailReviewPage /></RequireCrmFunction>} />
        <Route path="admin/crm-email-templates/:key" element={<RequireCrmFunction fn="email_template" authorOnly><CrmTemplateEditorPage /></RequireCrmFunction>} />
        <Route path="admin/claims" element={<ClaimsPage />} />
        <Route path="admin/claims/new" element={<NewClaimPage />} />
        <Route path="admin/claims/:id" element={<ClaimDetailPage />} />
        {/* Roadmap #27 — the reusable copy library, alongside Claims. */}
        <Route path="admin/text-assets" element={<TextAssetsPage />} />
        <Route path="admin/solution-template" element={<SolutionTemplatePage />} />
        <Route path="admin/master-data" element={<MasterDataHubPage />} />
        <Route path="admin/branding" element={<BrandingPage />} />
        <Route path="admin/delegations" element={<AdminDelegationsPage />} />
        <Route path="admin/calendars" element={<CalendarsPage />} />
        <Route path="admin/settings" element={<AdminSettingsPage />} />
        <Route path="admin/security" element={<AdminSecurityPage />} />
        <Route path="admin/security/policy" element={<AdminMfaPolicyPage />} />
        {/* "Document Types" (Visual Aid / Brochure / Leave Behind... taxonomy) —
            was at admin/content-types, which is now content-types' correct
            home (the object-types page above). Moved so this URL matches its
            own "Document Types" label instead of the other page's. */}
        <Route path="admin/document-types" element={<ContentTypesPage />} />
        <Route path="settings/delegation" element={<DelegationSettings />} />
        <Route path="settings/ai-connections" element={<AiConnectionsSettings />} />
        <Route path="admin/mcp-config" element={<McpConfigAdmin />} />
        {/* Roadmap #16 — outbound webhooks (tenant-admin gated server-side). */}
        <Route path="admin/webhooks" element={<WebhooksAdmin />} />
        {/* Roadmap #50 — the tenant's Canva Developer app (tenant-admin gated
            server-side). Per-user Canva consent lives on /app/profile. */}
        <Route path="admin/canva" element={<CanvaAdmin />} />
        {/* Roadmap #23 — shared admin-managed picklists (tenant-admin gated
            server-side; reads are open so the field editor can list them). */}
        <Route path="admin/controlled-vocabularies" element={<ControlledVocabularies />} />
        {/* Roadmap #24 — review meetings. Not an admin surface: reviewers run
            the meetings, so it sits alongside documents. */}
        {/* F4 — campaigns. A content-creation surface, so it sits with briefs
            and review meetings rather than under admin. */}
        <Route path="campaigns" element={<CampaignsPage />} />
        <Route path="campaigns/:id" element={<CampaignDetail />} />
        <Route path="review-meetings" element={<ReviewMeetingsPage />} />
        <Route path="review-meetings/:id" element={<ReviewMeetingDetail />} />
        <Route path="ai-assistant" element={<AiAssistantPage />} />
        <Route path="compliance-scoring" element={<ComplianceScoringPage />} />
        <Route path="templates" element={<TemplatesIndexPage />} />
        <Route path="templates/:id" element={<TemplateEditorPage />} />
        <Route path="admin/ai-playground/*" element={<AiPlaygroundPage />} />
        <Route path="ai-localization" element={<AiLocalizationPage />} />
        <Route path="ai-repurposing" element={<AiRepurposingPage />} />
        <Route path="admin/brand-guidelines" element={<BrandGuidelinesPage />} />
        <Route path="admin/template-manager" element={<TemplateManagerPage />} />
        <Route path="admin/mlr-checklists" element={<MLRChecklistsPage />} />
        <Route path="documents/:id/design-editor" element={<DesignEditorPage />} />
        <Route path="documents/:id/translation-compare" element={<TranslationComparePage />} />
        <Route path="translation-coverage" element={<TranslationCoveragePage />} />
        <Route path="analytics/velocity" element={<ContentVelocityPage />} />
        <Route path="analytics/coverage" element={<ContentCoveragePage />} />
        <Route path="analytics/modules" element={<ModuleAnalyticsPage />} />
        <Route path="mission-control" element={<MissionControlPage />} />
        {/* Innovation Feature 7 — the external agency's own surface. Every
            request it makes goes to /api/portal/agency/*, which the server
            scopes to the caller's agency; a non-agency user reaching this
            route sees an explanatory card, not data. */}
        <Route path="agency-portal" element={<AgencyPortalPage />} />
        <Route path="admin/agencies" element={<AgenciesPage />} />
        <Route path="admin/agency-performance" element={<AgencyPerformancePage />} />
        <Route path="admin/regulatory-rules" element={<RegulatoryRulesPage />} />
        <Route path="admin/terminology" element={<TerminologyManagementPage />} />
        <Route path="admin/risk-config" element={<RiskScoreConfigPage />} />
        <Route path="admin/legal-holds" element={<LegalHoldsPage />} />
        <Route path="admin/binder-templates" element={<BinderTemplatesPage />} />
        <Route path="admin/privacy" element={<PrivacyPage />} />
        {/* Publishing / Distribution administration (migration 091). Both are
            tenant-admin gated SERVER-side; the routes themselves are open, the
            same as every other admin page in this file. */}
        <Route path="admin/publishing-channels" element={<PublishingChannelsPage />} />
        <Route path="admin/distribution-lists" element={<DistributionListsPage />} />
        <Route path="admin/email-recipient-lists" element={<EmailRecipientListsPage />} />
        {/* Publishing workspace (migration 091). NOT under /admin: publishing
            is operational work for marketing operations, and the two admin
            pages above are its CONFIGURATION. */}
        <Route path="publishing" element={<PublishingDashboard />} />
        <Route path="publishing/queue" element={<PublishQueuePage />} />
        <Route path="publishing/calendar" element={<PublicationCalendar />} />
        <Route path="publishing/analytics" element={<PublishingAnalyticsPage />} />
        <Route path="admin/template-manager/email/:id" element={<EmailLayoutBuilderPage />} />
        <Route path="admin/template-manager/:id/zones" element={<TemplateZoneEditorPage />} />
        <Route path="generate-from-brief" element={<GenerateFromBriefPage />} />
        {/* Smart Brief Wizard (Roadmap #58). A separate surface from the
            one-shot screen above — see pages/briefs/index.tsx for why. */}
        <Route path="briefs" element={<BriefsPage />} />
        <Route path="briefs/:id" element={<BriefWizardPage />} />
        <Route path="settings/profile" element={<ProfilePage />} />
        <Route path="profile" element={<ProfilePage />} />
      </Route>
      {/* Asset Page View - dedicated full-window viewer opened via window.open.
          Auth-gated like /app but deliberately outside AppLayout (no sidebar). */}
      <Route
        path="/asset-view/:assetId"
        element={
          <RequireAuth requiredType="user">
            <AssetPageView />
          </RequireAuth>
        }
      />
      {/* Migration 182: an email template's review comments and versions live in its review document. */}
      <Route
        path="/platform-admin"
        element={
          <RequireAuth requiredType="admin">
            <PlatformLayout />
          </RequireAuth>
        }
      >
        <Route index element={<PlatformDashboard />} />
        <Route path="tenants" element={<PlatformTenants />} />
        <Route path="tenants/:id" element={<PlatformTenantDetail />} />
        <Route path="tenants/:id/email-configuration" element={<PlatformEmailConfigurationPage />} />
        <Route path="integrations" element={<PlatformIntegrationsPage />} />
        <Route path="integrations/:tenantId/salesforce" element={<PlatformSalesforceOAuthPage />} />
        <Route path="integrations/:tenantId/anthropic" element={<PlatformAnthropicPage />} />
        <Route path="audit-log" element={<PlatformAuditLog />} />
        <Route path="error-log" element={<PlatformErrorLog />} />
        <Route path="app-version" element={<PlatformAppVersion />} />
        <Route path="adoption" element={<PlatformAdoptionPage />} />
        <Route path="storage" element={<PlatformStoragePage />} />
      </Route>
      {/* Back-compat: the old super-admin path now redirects to the platform module. */}
      <Route path="/superadmin" element={<Navigate to="/platform-admin" replace />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

function AppSession() {
  return (
    <>
      <AuthProvider>
        <LanguageSync />
        <AppRoutes />
      </AuthProvider>
      <Toaster />
    </>
  );
}

const base = import.meta.env.BASE_URL ?? "/";
const router = createBrowserRouter(
  [{ path: "*", element: <AppSession /> }],
  { basename: base.replace(/\/$/, "") || "/" },
);

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
