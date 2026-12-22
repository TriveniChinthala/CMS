import agentJobsRouter from './agentJobs.js';
import agentApprovalsRouter from './agentApprovals.js';
import { Router, type IRouter } from "express";
import { blockAgencyUsers } from "../middleware/blockAgencyUsers";
import healthRouter from "./health";
import testRouter from "./test";
import authRouter from "./auth";
import ssoRouter from "./sso";
import adminRouter from "./admin/index";
import stagesRouter from "./stages";
import myTasksRouter from "./my-tasks";
import approvalCodesRouter from "./approval-codes";
import teamTasksRouter from "./team-tasks";
import myDelegationRouter from "./my-delegation";
import documentsRouter from "./documents";
import documentsBulkRouter from "./documents-bulk";
import objectTypesRouter from "./object-types";
import referenceDataRouter from "./reference-data";
import assetsRouter from "./assets";
import usersRouter from "./users";
import tenantLogoRouter from "./tenant-logo";
import userAvatarRouter from "./user-avatar";
import insightsRouter from "./insights";
import meRouter from "./me";
import skusRouter from "./skus";
import productsRouter from "./products";
import contentTypesRouter from "./content-types";
import divisionsRouter from "./divisions";
import methodsOfDeliveryRouter from "./methods-of-delivery";
import documentStatesRouter from "./document-states";
import languagesRouter from "./languages";
import notificationsRouter from "./notifications";
import cartRouter from "./cart";
import supportRequestsRouter from "./support-requests";
import downloadRequestsRouter from "./download-requests";
import platformRouter from "./platform";
import platformLogsRouter from "./platformLogs";
import platformEmailConfigRouter from "./platformEmailConfig";
import platformCrmOAuthRouter from "./platformCrmOAuth";
import platformAnthropicRouter from "./platformAnthropic";
import platformDocumentCopyRouter from "./platformDocumentCopy";
import distributionRouter from "./distribution";
import searchRouter from "./search";
import appVersionRouter from "./app-version";
import mfaRouter from "./mfa";
import docsRouter from "./docs";
import mcpRouter from "./mcp";
import publicViewRouter from "./publicView";
import publicUnsubscribeRouter from "./publicUnsubscribe";
import publicTemplateRouter from "./publicTemplate";
import publicBrandRouter from "./publicBrand";
import publicAssetRouter from "./publicAsset";
import aiRouter from "./ai";
import templatesRouter from "./templates";
import designTemplatesRouter from "./design-templates";
import designInstancesRouter from "./design-instances";
import mlrRouter from "./mlr";
import documentsMlrRouter from "./documents-mlr";
import documentsRegulatoryRouter from "./documents-regulatory";
import documentTranslationsRouter from "./document-translations";
import damRouter from "./dam/index";
import packShotsRouter from "./dam/packshots";
import custodyRouter from "./dam/custody";
import portalRouter from "./dam/portal";
import agencyPortalRouter from "./portal/agency";
import agencyAssignmentsRouter from "./agency-assignments";
import analyticsRouter from "./analytics";
import terminologyRulesRouter from "./terminology-rules";
import preMlrRouter, { preMlrApiKeyRouter } from "./pre-mlr";
import documentsTerminologyRouter from "./documents-terminology";
import documentsAiPrecheckRouter from "./documents-ai-precheck";
import documentsAiChatRouter from "./documents-ai-chat";
import documentsAiSummaryRouter from "./documents-ai-summary";
import documentBindersRouter from "./document-binders";
import compliancePackagesRouter from "./compliance-packages";
import pushRouter from "./push";
import reviewMeetingsRouter from "./review-meetings";
import campaignsRouter from "./campaigns.js";
import briefsRouter from "./briefs";
import canvaRouter from "./canva";
import webCaptureRouter from "./web-capture";
import reportsRouter from "./reports";
import reportSchedulesRouter from "./report-schedules";
import eventsRouter from "./events";
import documentModulesRouter from "./document-modules";
import emailDistributionRouter from "./email-distribution";
import publicationsRouter from "./publications";
import documentsPublishRouter from "./documents-publish";
import trackingRouter from "./tracking";
import distributionListsRouter from "./distribution-lists";
import integrationsRouter from "./integrations";
import agentStudioRouter from "./agentStudio";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// DEFAULT DENY for external agency users (Innovation Feature 7).
//
// Mounted FIRST, before any other router, so it applies to every route in this
// file — present and future. An agency user is refused everything except an
// explicit allowlist (/portal/agency, /auth, /me, /notifications, health).
// See middleware/blockAgencyUsers.ts for why this is a global gate rather than
// a per-route check.
// ---------------------------------------------------------------------------
router.use(blockAgencyUsers);

router.use(healthRouter);
router.use(docsRouter);
router.use(authRouter);
// Public SSO start/callback (no auth by definition — they mint the session).
router.use(ssoRouter);
router.use(appVersionRouter);
// Distribution tracking (migration 091). The pixel and click endpoints are
// PUBLIC by necessity — a mail client has no session and never will — so this
// mounts early, before any router-wide requireUser would swallow them with a
// 401 the client renders as a broken image. Same hazard tenant-logo and
// user-avatar document below. POST /tracking/event carries its own requireUser.
router.use(trackingRouter);
// API-key authenticated (not session) — see mcp/auth.ts. Mounted early,
// before any router-wide `requireUser` (assetsRouter, usersRouter, ...)
// which — same hazard as tenant-logo/user-avatar below — would otherwise
// swallow every /api/mcp request with a session-based 401 before it ever
// reaches mcpRouter's own API-key check.
router.use(mcpRouter);
// Same reason: the Pre-MLR agents call /pre-mlr/... with an API key and no
// session. Requests without a bearer header fall through to preMlrRouter.
router.use(preMlrApiKeyRouter);
// Public, view-only document links in approved emails (doctors have no session):
// MUST mount before any router-wide `requireUser`, like trackingRouter above.
router.use("/public-view", publicViewRouter);
// Migration 183: the doctor's unsubscribe page (public; the signed token is the credential).
router.use("/public/unsubscribe", publicUnsubscribeRouter);
// Template files for Salesforce and the iPad (assetUrl of a published Approved Email template); token-signed, no session.
router.use("/public-template", publicTemplateRouter);
// Brand images (logos, key visuals) the themed emails show; public, a fixed set of files.
router.use("/public-brand", publicBrandRouter);
// Email-ready image copies from the asset library (migration 167); public, token-named, bytes never change.
router.use("/public-asset", publicAssetRouter);
// CRM email integration endpoints (Approved Email workflow):
//   POST /integrations/crm/send-email — Salesforce -> CMS send (Bearer API key)
//   GET  /integrations/crm/ping       — connection test / heartbeat (Bearer API key)
//   POST /integrations/crm/email-templates/:id/publish — admin session (own requireUser)
// API-key authenticated, so it MUST mount before any router-wide `requireUser`
// (same hazard as mcpRouter above): mounted later, every Salesforce call got a
// session-based 401 {"error":"unauthenticated"} and never reached the key check.
router.use("/integrations", integrationsRouter);
router.use("/admin", adminRouter);
router.use("/stages", stagesRouter);
router.use("/my-tasks", myTasksRouter);
router.use("/approval-codes", approvalCodesRouter);
router.use("/team-tasks", teamTasksRouter);
router.use("/my-delegation", myDelegationRouter);
router.use("/insights", insightsRouter);
router.use("/platform", platformRouter);
router.use("/platform", platformLogsRouter);
router.use("/platform", platformEmailConfigRouter);
router.use("/platform", platformCrmOAuthRouter);
router.use("/platform", platformAnthropicRouter);
// Roadmap #100 — cross-tenant document copy. A platform router, not a tenant
// one: it is the single operation in this codebase that deliberately spans two
// tenants, and it sits behind the same requireSuperAdmin gate as the rest of
// /platform. See routes/platformDocumentCopy.ts's header.
router.use("/platform", platformDocumentCopyRouter);
router.use("/distribution", distributionRouter);
router.use("/me", meRouter);
router.use("/mfa", mfaRouter);
router.use("/search", searchRouter);
// tenant-logo is public (no auth) and must be mounted BEFORE assetsRouter,
// which mounts a router-wide requireUser that would swallow it otherwise.
router.use("/tenants", tenantLogoRouter);
// user-avatar is public (no auth) — MUST mount BEFORE usersRouter, which
// applies requireUser router-wide and would otherwise swallow GET /users/:id/avatar.
router.use("/users", userAvatarRouter);
router.use("/users", usersRouter);
// assetsRouter must be mounted BEFORE documentsRouter so it can claim
// /documents/:id/assets before documentsRouter would otherwise see it.
router.use(assetsRouter);
// Canva Connect (Roadmap #50). Mounted here for the same reason assetsRouter
// is: it claims /documents/:id/canva/* before documentsRouter's /:id patterns
// would swallow it. It also carries the top-level /canva/* connect flow.
router.use(canvaRouter);
// Same reason: claim /documents/:id/design and /documents/:id/mlr-* before documentsRouter.
router.use(designInstancesRouter);
router.use(documentsMlrRouter);
// Web capture from a link: claims /documents/:id/web-capture (same reason as
// assetsRouter) and serves /web-capture/status.
router.use(webCaptureRouter);
// Same reason: claim /documents/:id/modules before documentsRouter (Roadmap #97).
router.use(documentModulesRouter);
// Same reason: claim /documents/:id/publications and
// /documents/:id/publication-summary before documentsRouter's /:id catch-alls.
// It also carries the top-level /publications/* reads.
router.use(publicationsRouter);
// Same reason: claim /documents/:id/publish* before documentsRouter.
router.use(documentsPublishRouter);
// Same reason: claim /documents/:id/regulatory-checks before documentsRouter.
router.use(documentsRegulatoryRouter);
// Same reason: claim /documents/:id/terminology-scan* before documentsRouter.
router.use(documentsTerminologyRouter);
// Same reason: claim /documents/:id/ai-precheck/* before documentsRouter.
router.use(documentsAiPrecheckRouter);
// Same reason: claim /documents/:id/ai-chat/* before documentsRouter.
router.use(documentsAiChatRouter);
// Same reason: claim /documents/:id/ai-review-summary before documentsRouter.
router.use(documentsAiSummaryRouter);
// Same reason: claim /documents/:id/translations and /analytics/translation-coverage before documentsRouter.
router.use(documentTranslationsRouter);
// Claims /documents/:id/chain-of-custody before documentsRouter would see it.
router.use(custodyRouter);
// Bulk operations + full-text search. Must precede documentsRouter so it can
// claim /documents/bulk/* before that router's /:id patterns, and so its GET /
// can serve `?q=` before (and otherwise fall through to) the browse list.
router.use("/documents", documentsBulkRouter);
router.use("/documents", documentsRouter);
// Binders / folders (Roadmap #15). Its own top-level resource rather than a
// participant in the hand-sequenced /documents mounts above — see the header
// comment in routes/document-binders.ts.
router.use("/document-binders", documentBindersRouter);
// Compliance package binders + Form 2253 data sheets (migration 111).
router.use("/compliance-packages", compliancePackagesRouter);
// Review meetings / batch review (Roadmap #24). Its own top-level resource for
// the same reason binders are: the /documents mounts above are hand-sequenced,
// and a meeting is not a document.
router.use("/review-meetings", reviewMeetingsRouter);
// Campaigns (F4). A top-level resource like review meetings — not a document.
router.use("/campaigns", campaignsRouter);
// Smart Brief Wizard (Roadmap #58). Its own top-level resource for the same
// reason binders and review meetings are: the /documents mounts above are
// hand-sequenced, and a brief is not a document — it is the input that may or
// may not produce one.
router.use("/briefs", briefsRouter);
// Events management (Roadmap #103). Its own top-level resource for the same
// reason binders, review meetings and briefs are: the /documents mounts above
// are hand-sequenced, and an event is not a document — it is the occasion a
// bundle of documents is authored for.
router.use("/events", eventsRouter);
// Approved Email distribution (Roadmap #102). Its own top-level resource for
// the same reason: the /documents mounts above are hand-sequenced, and a
// distribution list is not a document. Its two document-scoped reads are
// namespaced under this router rather than added to that ordering.
router.use("/email-distribution", emailDistributionRouter);
// Publishing / Distribution. Its own top-level resource for the same reason:
// the /documents mounts above are hand-sequenced, and a distribution list is
// not a document. Reads are open to any tenant user (the publish dialog needs
// them); writes carry requireTenantAdmin inside the router. Deliberately
// SEPARATE from /email-distribution's lists — that model is email-only, this
// one is channel-agnostic. See migration 091's header.
router.use("/distribution-lists", distributionListsRouter);
// Custom Report Builder (Roadmap #69). Its own top-level resource for the same
// reason binders, review meetings and briefs are: the /documents mounts above
// are hand-sequenced, and a report is not a document — it is a saved question
// that may be asked of documents OR of claims.
// Scheduled delivery (Roadmap #101) mounts FIRST so it claims
// /reports/schedules before reportsRouter's /:id patterns would see it — the
// same hand-sequencing the /documents mounts above use.
router.use("/reports/schedules", reportSchedulesRouter);
router.use("/reports", reportsRouter);
router.use("/design-templates", designTemplatesRouter);
router.use("/mlr", mlrRouter);
router.use("/object-types", objectTypesRouter);
router.use("/reference-data", referenceDataRouter);
router.use("/skus", skusRouter);
router.use("/products", productsRouter);
router.use("/content-types", contentTypesRouter);
router.use("/divisions", divisionsRouter);
router.use("/methods-of-delivery", methodsOfDeliveryRouter);
router.use("/document-states", documentStatesRouter);
router.use("/languages", languagesRouter);
router.use("/notifications", notificationsRouter);
// Personal document cart (migration 107). Its own top-level resource: a cart
// is one user's private working set, not a document, and the /documents
// mounts above are hand-sequenced.
router.use("/cart", cartRouter);
// Web Push device registration (Roadmap #17). Personal preference, not admin
// configuration — every route is scoped to the calling user.
router.use("/push", pushRouter);
router.use("/support-requests", supportRequestsRouter);
router.use(downloadRequestsRouter);
router.use("/dam", damRouter);
router.use("/packshots", packShotsRouter);
// Agency portal — the ONLY surface an agency user may reach. Mounted BEFORE
// the DAM brand portal so /portal/agency/* is claimed by this router; the DAM
// portal at /portal/* is an internal brand surface and is deliberately not
// available to agency users (see the allowlist in blockAgencyUsers.ts).
router.use("/portal/agency", agencyPortalRouter);
router.use("/portal", portalRouter);
// Internal side of the agency workflow (assign, review, approve).
router.use("/agency", agencyAssignmentsRouter);
// Innovation analytics. Mounted AFTER documentTranslationsRouter, which already
// owns /analytics/translation-coverage at the top level.
router.use("/analytics", analyticsRouter);
router.use(testRouter);
router.use("/ai", aiRouter);
// AI Feature 1 — the tenant's terminology rulebook (allowed / prohibited terms).
router.use("/terminology-rules", terminologyRulesRouter);
// Pre-MLR AI review: one product's customer-authored context for the agents.
router.use("/pre-mlr", preMlrRouter);
router.use("/agent-studio", agentStudioRouter);
router.use("/agent-jobs", agentJobsRouter);
router.use("/agent-approvals", agentApprovalsRouter);
router.use("/templates", templatesRouter);

export default router;
