import { Router, type IRouter } from "express";
import { requireUser } from "../../middleware/auth";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin";
import { requireCrmEmailAccess } from "../../middleware/requireCrmEmailAccess";
import referenceRouter from "./reference/index";
import brandsRouter from "./reference/brands";
import countriesRouter from "./reference/countries";
import languagesRouter from "./reference/languages";
import piDocumentsRouter from "./reference/pi-documents";
import moleculesRouter from "./reference/molecules";
import indicationsRouter from "./reference/indications";
import objectTypesRouter from "./object-types";
import rolesRouter from "./roles";
import lifecyclesRouter from "./lifecycles";
import teamsRouter from "./teams";
import approvalCodeTemplatesRouter from "./approval-code-templates";
import materialIdTemplatesRouter from "./material-id-templates";
import usersRouter from "./users";
import claimsRouter from "./claims";
import solutionTemplateRouter from "./solution-template";
import masterDataRouter from "./master-data";
import emailLogRouter from "./email-log";
import aiAuditRouter from "./ai-audit";
import personasRouter from "./personas";
import retentionRouter from "./retention";
import integrationsRouter from "./integrations";
import brandingRouter from "./branding";
import delegationsRouter from "./delegations";
import calendarsRouter from "./calendars";
import settingsRouter from "./settings";
import emailLayoutsRouter from "./email-layouts";
import emailTemplatesRouter from "./email-templates";
import ssoRouter from "./sso";
import storageRouter from "./storage";
import emailConfigRouter from "./email-config";
import esignMeaningsRouter from "./esign-meanings";
import mfaRouter from "./mfa";
import tenantLogsRouter from "./tenantLogs";
import mcpKeysRouter from "./mcp-keys";
import mcpConfigRouter from "./mcp-config";
import mcpConnectorsRouter from "./mcp-connectors";
import aiPlaygroundRouter from "./ai-playground";
import brandGuidelinesRouter from "./brand-guidelines";
import mlrProfilesRouter from "./mlr-profiles";
import mlrItemsRouter from "./mlr-items";
import regulatoryRulesRouter from "./regulatory-rules";
import productRegistrationsRouter from "./product-registrations";
import publishingChannelsRouter from "./publishing-channels";
import complianceTermsRouter from "./compliance-terms";
import legalHoldsRouter from "./legal-holds";
import binderTemplatesRouter from "./binder-templates";
import privacyRouter from "./privacy";
import portalConfigRouter from "./portal-config";
import riskConfigRouter from "./risk-config";
import agenciesRouter from "./agencies";
import webhooksRouter from "./webhooks";
import controlledVocabulariesRouter from "./controlled-vocabularies";
import textAssetsRouter from "./text-assets";
import briefGuidanceRouter from "./brief-guidance";
import canvaRouter from "./canva";
import crmEmailTemplatesRouter from "./crm-email-templates";

const router: IRouter = Router();

router.use(requireUser);

// Open-read reference surfaces (PI Documents / Claims Library are top-level
// for Wockhardt users; claims-new also needs brands + molecules + PI lists).
// Countries are also needed by the PI creation form. Writes stay
// tenant-admin-gated inside each router.
router.use("/reference/brands", brandsRouter);
router.use("/reference/molecules", moleculesRouter);
router.use("/reference/countries", countriesRouter);
// Language options are needed by user-facing pickers such as AI Localization.
// The router gates its mutations, so only its GET endpoint is open to tenant users.
router.use("/reference/languages", languagesRouter);
router.use("/reference/pi-documents", piDocumentsRouter);
// Roadmap #25: the claim detail page's indication picker. Read-only router.
router.use("/reference/indications", indicationsRouter);

// Tenant-admin-gated configuration surfaces.
router.use("/reference", requireTenantAdmin, referenceRouter);
router.use("/object-types", requireTenantAdmin, objectTypesRouter);
router.use("/roles", requireTenantAdmin, rolesRouter);
router.use("/lifecycles", requireTenantAdmin, lifecyclesRouter);
// Reviewer teams (migration 051) — the router applies requireTenantAdmin itself.
router.use("/teams", teamsRouter);
// "Workflows" is the new user-facing name for lifecycles; keep the old
// /lifecycles mount as a backwards-compatible alias.
router.use("/workflows", requireTenantAdmin, lifecyclesRouter);
// Visual email layouts (migration 168) — the Standard Template Library's email builder.
router.use("/email-layouts", requireTenantAdmin, emailLayoutsRouter);
router.use("/approval-code-templates", requireTenantAdmin, approvalCodeTemplatesRouter);
// Roadmap #71 — Material ID templates. Mounted next to approval-code-templates
// and behind the same gate: it is the same kind of tenant-wide identifier
// configuration, for a third, separate identifier.
router.use("/material-id-templates", requireTenantAdmin, materialIdTemplatesRouter);
router.use("/calendars", requireTenantAdmin, calendarsRouter);

// Sub-routers below own their own role gates (see each file):
//   users           — full Tenant Admin gate at router.use level
//   solution-template — full Tenant Admin gate at router.use level
//   claims          — read open to any tenant user (needed for doc creation
//                     wizard's claims picker); writes require Medical Reviewer
//                     or Tenant Admin role. See routes/admin/claims.ts.
router.use("/users", usersRouter);
router.use("/claims", claimsRouter);
//   text-assets    — Roadmap #27. Same split as claims: reads open to any
//                     tenant user (the design editor's snippet picker needs
//                     them), writes require Medical Reviewer or Tenant Admin.
router.use("/text-assets", textAssetsRouter);
router.use("/solution-template", solutionTemplateRouter);
router.use("/master-data", masterDataRouter);
router.use("/email-log", requireTenantAdmin, emailLogRouter);
// AI interaction audit trail (F13). Tenant-admin only — these rows carry the
// system prompts, which hold claim and PI text by design.
router.use("/ai-audit", requireTenantAdmin, aiAuditRouter);
// HCP personas (F10). Admin-only because ai_instructions is injected into the
// system prompt of every generation for that audience.
router.use("/personas", requireTenantAdmin, personasRouter);
// Retention (F16/F19). Two mounts onto one router so the policy CRUD reads as
// /retention-policies (matching the other reference-data mounts) while the
// dashboard reads as /retention/status.
router.use("/retention-policies", requireTenantAdmin, retentionRouter);
router.use("/retention", requireTenantAdmin, retentionRouter);
// F20 — integration catalog status. Reports only whether things are configured;
// several of the tables it reads hold encrypted secrets, none of which leave it.
router.use("/integrations", requireTenantAdmin, integrationsRouter);
router.use("/tenants/branding", requireTenantAdmin, brandingRouter);
router.use("/delegations", requireTenantAdmin, delegationsRouter);
router.use("/settings", requireTenantAdmin, settingsRouter);
router.use("/email-templates", requireTenantAdmin, emailTemplatesRouter);
// CRM email template lifecycle (submit for approval, approve, reject, publish, withdraw).
// Mounted next to email-templates; open to tenant admins and holders of the CRM Email Approver permission.
router.use("/crm-email-templates", requireCrmEmailAccess, crmEmailTemplatesRouter);
router.use("/sso", requireTenantAdmin, ssoRouter);
router.use("/mfa", requireTenantAdmin, mfaRouter);
router.use("/storage", requireTenantAdmin, storageRouter);
router.use("/email-config", requireTenantAdmin, emailConfigRouter);
router.use("/esign-meanings", requireTenantAdmin, esignMeaningsRouter);
router.use("/mcp-keys", requireTenantAdmin, mcpKeysRouter);
// Outbound webhooks (Roadmap #16). Tenant-admin only for the same reason
// mcp-keys is: creating one mints a credential an external system will trust.
router.use("/webhooks", requireTenantAdmin, webhooksRouter);
// Canva Connect app credentials (Roadmap #50). Tenant-admin for the same
// reason webhooks and mcp-keys are: this is where the tenant's Canva client
// secret is stored, and the redirect URI registered here is what every user's
// OAuth consent is bound to.
router.use("/canva", requireTenantAdmin, canvaRouter);
router.use("/mcp-config", requireTenantAdmin, mcpConfigRouter);
// Connector configs (Roadmap #38). Tenant-admin for the same reason mcp-keys
// is: POST here mints a live credential.
router.use("/mcp-connectors", requireTenantAdmin, mcpConnectorsRouter);
router.use("/ai-playground", requireTenantAdmin, aiPlaygroundRouter);
router.use("/brand-guidelines", requireTenantAdmin, brandGuidelinesRouter);
router.use("/mlr-profiles", requireTenantAdmin, mlrProfilesRouter);
router.use("/mlr-items", requireTenantAdmin, mlrItemsRouter);
router.use("/regulatory-rules", requireTenantAdmin, regulatoryRulesRouter);
// Roadmap #85 — which products are authorised in which markets. Next to the
// country regulatory rules because it is the other half of the same question.
router.use("/product-registrations", requireTenantAdmin, productRegistrationsRouter);
// Publishing channels (migration 091). Tenant-admin for the same reason
// /webhooks and /canva are: `config` holds a channel's endpoint and
// credentials, and enabling a channel decides where this tenant's approved
// material is allowed to go. The AUTHORING read — which channels may I publish
// this document to — is a different, ungated endpoint on documentsPublishRouter
// that returns no credentials.
router.use("/publishing-channels", requireTenantAdmin, publishingChannelsRouter);
router.use("/compliance-terms", requireTenantAdmin, complianceTermsRouter);
router.use("/legal-holds", legalHoldsRouter);
// Binder templates (migration 110) — the router applies requireTenantAdmin itself.
router.use("/binder-templates", binderTemplatesRouter);
router.use("/privacy", privacyRouter);
router.use("/risk-config", requireTenantAdmin, riskConfigRouter);
router.use("/agencies", requireTenantAdmin, agenciesRouter);
// Controlled vocabularies (Roadmap #23). Mounted WITHOUT a router-wide
// requireTenantAdmin: reads are open to any tenant user (the field editor and
// any surface rendering a vocabulary's labels need to list them) while every
// write inside the router carries its own requireTenantAdmin. Same shape as
// the claims router above.
router.use("/controlled-vocabularies", controlledVocabulariesRouter);
// Brief type guidance (Roadmap #59). Mounted WITHOUT a router-wide
// requireTenantAdmin for the same reason controlled-vocabularies is: every
// author opening the Smart Brief Wizard must READ this configuration to be
// shown the right fields, while every write inside the router carries its own
// requireTenantAdmin.
router.use("/brief-guidance", briefGuidanceRouter);
router.use("/portal", portalConfigRouter);
router.use(tenantLogsRouter);

export default router;
