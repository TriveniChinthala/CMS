import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readFront = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "../../frontend/src", rel), "utf8").replace(/\r\n/g, "\n");

describe("CRM Publishing Consolidated Hub (CLM Distribution + Email Distribution)", () => {
  const distPage = readFront("pages/distribution/index.tsx");
  const emailTab = readFront("pages/distribution/EmailDistributionTab.tsx");
  const crmEmailTemplates = readFront("pages/admin/crm-email-templates.tsx");
  const editorPage = readFront("pages/admin/crm-email/crm-template-editor.tsx");
  const appRoutes = readFront("App.tsx");
  const requireCrm = readFront("components/RequireCrmFunction.tsx");

  it("provides separate CLM Distribution and Email Distribution tabs with direct creation CTAs", () => {
    assert.ok(distPage.includes('testId="tab-crm-clm"') && distPage.includes("CLM Distribution"));
    assert.ok(distPage.includes('testId="tab-crm-email"') && distPage.includes("Email Distribution"));
    assert.ok(distPage.includes('to="/app/documents/new"') && distPage.includes('data-testid="button-create-document"'));
    // Emails are designed under Content Creation → Templates (Email tab); CRM Publishing only sends approved ones.
    assert.ok(distPage.includes('data-testid="button-design-email"') && distPage.includes('to="/app/templates?tab=email"'));
    assert.ok(distPage.includes('stage="publish"'));
    assert.ok(!distPage.includes('data-testid="button-create-email-template"'));
  });

  it("puts email design under Content Creation → Templates, reusing the same email list", () => {
    const templatesPage = readFront("pages/templates/index.tsx");
    assert.ok(templatesPage.includes('data-testid={`tab-templates-${v}`}') && templatesPage.includes('"email", "Email"'));
    assert.ok(templatesPage.includes("<EmailDistributionTab") && templatesPage.includes('stage="design"'));
    assert.ok(templatesPage.includes('data-testid="button-create-email-template"'));
    assert.ok(templatesPage.includes('data-testid="button-email-tools"') && templatesPage.includes("Email tools"));
    assert.ok(editorPage.includes('"/app/templates?tab=email"'), "the designer returns to Templates → Email");
    const wizard = readFront("pages/distribution/NewTemplateDialog.tsx");
    const library = readFront("pages/admin/TemplateManager.tsx");
    // A new email layout is one click from its own section, and the Email subtype says it opens the email designer.
    assert.ok(library.includes('data-testid="button-new-email-layout"'));
    assert.ok(library.includes('(email designer)'));
    assert.ok(library.includes('data-testid="new-template-not-email"'), "Emailer and other mail-like zone subtypes point to Email");
    const menu = readFront("lib/tenantMenu.ts");
    assert.ok(wizard.includes('data-testid="button-design-new-layout"') && wizard.includes("designLayoutMut.mutate(key)"), "the layout step always offers a new layout");
    assert.ok(library.includes('searchParams.get("new") === "email"'), "the library opens its create form on Email");
    assert.ok(menu.includes('pathname.startsWith("/app/admin/template-manager/email/")'), "Approved Email opens the email layout builder");
    // Fewer clicks: the wizard picks what has one answer, Submit sends to the first reviewer, reviewers are pre-picked.
    assert.ok(wizard.includes("autoSkipped") && wizard.includes("publishedLayouts.length === 1"), "wizard skips one-answer steps");
    assert.ok(templatesPage.includes("TEMPLATES_TAB_KEY"), "Templates remembers its tab");
    assert.ok(editorPage.includes("sendToFirstReviewer") && editorPage.includes('data-testid="select-send-to"'), "Submit can send to the first reviewer");
    assert.ok(editorPage.includes("/claim-suggestions/scan"), "Submit links the claims the email quotes");
    const confirmDialog = readFront("components/documents/TransitionConfirmDialog.tsx");
    assert.ok(confirmDialog.includes("r.suggested_id") && !confirmDialog.includes("setSelectedCandidateId("), "the confirm dialog pre-picks the reviewer");
    assert.ok(emailTab.includes('const DESIGN_STATUSES = new Set<string>(["pending_approval", "in_mlr_review", "returned_to_creator", "rejected"])'));
  });

  it("reuses shared template creation, review detail, link checker, and required content components without duplication", () => {
    assert.ok(emailTab.includes("NewTemplateDialog"), "EmailDistributionTab reuses NewTemplateDialog");
    assert.ok(emailTab.includes("<CrmEmailTab"), "EmailDistributionTab reuses CrmEmailTab in embedded detail mode");
    assert.ok(emailTab.includes("embedded"), "EmailDistributionTab passes embedded mode to CrmEmailTab");
    assert.ok(emailTab.includes('<LinkChecker variant="panel"'), "EmailDistributionTab reuses LinkChecker in panel mode");
    assert.ok(emailTab.includes("<RequiredContentRulesSection"), "EmailDistributionTab reuses RequiredContentRulesSection");
    assert.ok(emailTab.includes("<SenderSettingsSection"), "EmailDistributionTab reuses SenderSettingsSection");
    assert.ok(emailTab.includes("<TestAddressSettingsSection"), "EmailDistributionTab reuses TestAddressSettingsSection");
    assert.ok(emailTab.includes('data-testid="tab-email-tool-required"'));
    assert.ok(emailTab.includes('data-testid="tab-email-tool-sender"'));
    assert.ok(emailTab.includes('data-testid="tab-email-tool-links"'));
    assert.ok(emailTab.includes("h-[min(640px,86dvh)]"), "EmailToolsDialog keeps a fixed height across tab switches");
    assert.ok(emailTab.includes("/app/admin/template-manager"), "Email tools modal links to Standard Template Library");
    assert.ok(crmEmailTemplates.includes("embedded = false"), "CrmEmailTab supports embedded split-pane mode");
    assert.ok(crmEmailTemplates.includes("compact />"), "Embedded detail uses compact ReviewDocumentCard");
    const reviewDocSrc = readFront("pages/admin/crm-email/review-document.tsx");
    const compactBranch = reviewDocSrc.match(/if \(compact\) \{[\s\S]*?return \([\s\S]*?\n  \}/)?.[0] ?? "";
    assert.ok(compactBranch.length > 0 && !compactBranch.includes("<ReviewStageBadge"), "Compact ReviewDocumentCard does not duplicate the header ReviewStageBadge");
    const embeddedBlock = crmEmailTemplates.match(/data-testid="crm-email-embedded-detail"[\s\S]*?\{detailBody\}/)?.[0] ?? "";
    assert.ok(embeddedBlock.length > 0 && !embeddedBlock.includes("detailQuery.refetch()"), "Embedded detail omits duplicate refresh button");
  });

  it("shows the CRM connection signal globally for both CLM and Email Publishing", () => {
    const headerActionsBlock = distPage.match(/\{\/\* Global CRM signal[\s\S]*?<\/header>/)?.[0] ?? "";
    assert.ok(headerActionsBlock.length > 0, "DistributionPage header defines global CRM signal block");
    assert.ok(headerActionsBlock.includes("<CrmConnectionFlag"), "Global header renders CrmConnectionFlag");
    assert.ok(
      headerActionsBlock.indexOf("<CrmConnectionFlag") < headerActionsBlock.indexOf('activeTab === "clm"'),
      "CrmConnectionFlag renders before tab-specific action checks so both CLM and Email tabs show it",
    );
    assert.ok(distPage.includes("useSalesforceConnection(isTenantAdmin)"), "Admin queries CRM status across both tabs");
    assert.ok(distPage.includes("tenant?.crm_connected"), "Falls back to session tenant crm_connected for non-admin publishers");
  });

  it("unifies drafts and MLR review / publishing statuses in a single Master-Detail view safely", () => {
    assert.ok(emailTab.includes('value: "draft"') && emailTab.includes('label: "Drafts"'));
    assert.ok(emailTab.includes('value: "in_mlr_review"') && emailTab.includes('label: "In MLR review"'));
    assert.ok(emailTab.includes('value: "approved"') && emailTab.includes('label: "Approved"'));
    assert.ok(emailTab.includes('value: "published"') && emailTab.includes('label: "Published"'));
    assert.ok(!emailTab.includes("dangerouslySetInnerHTML"), "EmailDistributionTab never uses dangerouslySetInnerHTML");
    assert.ok(emailTab.includes("<EmailPreviewFrame"), "Draft previews render inside sandboxed EmailPreviewFrame");
    assert.ok(emailTab.includes("totalPagesToFetch"), "EmailDistributionTab fetches all server pages so pagination covers the full list");
    assert.ok(emailTab.includes("b.row.id - a.row.id"), "EmailDistributionTab uses deterministic tie-breaking when sorting items");
    assert.ok(emailTab.includes("syncedKeyRef"), "EmailDistributionTab keeps deep-link page selection synced safely");
  });

  it("routes legacy CRM Email and CRM Publishing links to the CRM tabs of Publish Content", () => {
    assert.ok(appRoutes.includes("<LegacyCrmEmailRedirect />"));
    assert.ok(appRoutes.includes("/app/publishing/queue?${next.toString()}"));
    assert.ok(appRoutes.includes('<Route path="distribution" element={<CrmPublishingRedirect />} />'));
    assert.ok(appRoutes.includes('<Route path="crm-publishing" element={<CrmPublishingRedirect />} />'));
    assert.ok(appRoutes.includes('if (!next.get("tab")) next.set("tab", "crm");'), "an old link with no tab opens the first CRM tab");
    assert.ok(requireCrm.includes('fn: "distribution" | "email_template" | "any"'));
    assert.ok(editorPage.includes('/app/publishing/queue?tab=email&lifecycleId='), "the designer's Publish to CRM opens Publish Content -> CRM · Email");
    // The "passed MLR review" notification links with ?lifecycle=<id>: it must open that email, not the newest.
    assert.ok(appRoutes.includes('next.set("lifecycleId", String(lifecycle))'));
  });

  it("sends an approved email from the Publishing dashboard and Publish Content straight to its CRM publish checklist", () => {
    const emailPublish = "/app/publishing/queue?tab=email&documentId=${p.document_id}&publish=1";
    assert.ok(readFront("pages/publishing/Dashboard.tsx").includes(emailPublish));
    const queue = readFront("pages/publishing/PublishQueue.tsx");
    assert.ok(queue.includes('crmPublishLink("email", { documentId: r.document_id, publish: 1 })'));
    assert.ok(queue.includes("r.is_crm_email ? ("), "an email row has no generic Publish and no CLM Send to CRM");
  });
  it("designs a new layout from the New email dialog and comes back to the same email", () => {
    const dialog = readFront("pages/distribution/NewTemplateDialog.tsx");
    assert.ok(!dialog.includes('navigate("/app/admin/template-manager?new=email")'), "no longer sends the author to the Standard Template Library");
    assert.ok(dialog.includes('apiPost<{ layout: { id: number } }>("/api/admin/email-layouts"'), "the layout is created from the dialog");
    assert.ok(dialog.includes("saveNewEmailWizard({"), "what the author chose waits for the trip");
    assert.ok(dialog.includes("const saved = resume ? loadNewEmailWizard() : null;"), "only the way back restores; a fresh dialog starts clean");
    const builder = readFront("pages/admin/EmailLayoutBuilder.tsx");
    assert.ok(builder.includes('data-testid="button-continue-to-email"'), "after publishing, the designer offers Continue to my email");
    assert.ok(builder.includes("backTo: wizard ? resumeNewEmailUrl(wizard)"), "the designer's back arrow returns to the email, not the library");
    assert.ok(readFront("pages/distribution/EmailDistributionTab.tsx").includes("searchParams.get(RESUME_PARAM)"), "the return address reopens the dialog");
  });
});
