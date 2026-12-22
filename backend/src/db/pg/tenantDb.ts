import { Db, RunResult, toPgPlaceholders } from "./index";
import nodeSqlParser from "node-sql-parser";

// node-sql-parser is CJS; under ESM/tsx the named exports aren't directly
// available, so destructure from the default export.
const { Parser } = nodeSqlParser;

/**
 * Tables that hold per-tenant data. Every SELECT/UPDATE/DELETE that touches one
 * of these tables (at any nesting depth) gets a `tenant_id = <id>` predicate
 * injected. Every INSERT into one of these tables gets a `tenant_id` column +
 * value injected automatically.
 *
 * Use the `.raw` escape hatch ONLY for platform-level tables (tenants,
 * super_admins, schema_migrations) or for queries that legitimately span all
 * tenants (e.g. boot-time setup, migrations, the seed runner).
 *
 * This list is the PG port of the SQLite `src/db/tenantDb.ts` set — kept in
 * lockstep with it (64-table wockhardt schema).
 */
export const TENANT_SCOPED_TABLES = new Set([
  "country_calendars",
  "country_holidays",
  "delegations",
  "users",
  "document_upload_batches",
  "roles",
  "user_roles",
  "permissions",
  "brands",
  "skus",
  "products",
  "sku_code_templates",
  "molecules",
  "therapy_areas",
  "countries_in_scope",
  "regulatory_authorities",
  "indications",
  "content_taxonomy",
  "pi_documents",
  "pi_sections",
  "object_types",
  "field_definitions",
  "lifecycles",
  "lifecycle_designer_history",
  "stages",
  "transitions",
  "stage_permissions",
  "approval_code_templates",
  "approval_codes",
  "documents",
  "document_versions",
  "document_list_views",
  "email_templates",
  "document_transitions",
  "esignatures",
  "esignature_meanings",
  "stage_esignature_meanings",
  "intent_labels",
  "re_review_schedule",
  "assets",
  "asset_fingerprints",
  "business_units",
  "divisions",
  "user_divisions",
  "division_brands",
  "object_type_document_types",
  "methods_of_delivery",
  "document_methods_of_delivery",
  "languages",
  "annotations",
  "annotation_replies",
  "claims",
  "claim_pi_sections",
  "claim_pairings",
  "claim_anchors",
  "claim_references",
  "document_claims",
  "claim_approvals",
  "email_log",
  "in_app_notifications",
  "download_requests",
  "tenant_settings",
  "support_requests",
  "tenant_sso_settings",
  "tenant_s3_settings",
  "tenant_email_ses_settings",
  "tenant_email_smtp_settings",
  "tenant_email_ms_graph_settings",
  "tenant_crm_oauth_settings",
  "tenant_anthropic_settings",
  "crm_distribution_log",
  "crm_email_template_lifecycle",
  "crm_email_template_reviewers",
  "crm_email_review_events",
  "crm_workflow_instances", // pg-migrations/172 — the CRM Email workflow runtime
  "crm_workflow_tasks",
  "crm_workflow_transitions",
  "crm_email_states", // pg-migrations/173 — CRM Email Template States (like document_states)
  "crm_workflow_esignatures", // pg-migrations/175 — signed workflow decisions
  "crm_email_annotations", // pg-migrations/177 — review comments / annotations on an email template
  "crm_email_annotation_replies", // pg-migrations/177 — their reply threads
  "crm_email_send_log",
  "crm_email_connections",
  "crm_email_connection_events",
  "crm_email_view_links",
  "crm_email_unsubscribes", // migration 183
  "crm_email_view_events",
  "crm_email_status_outbox", // pg-migrations/184 — Withdrawn / Expired statuses the CRM must hear (P0-4)
  "crm_email_required_content", // pg-migrations/186 — the fragments every Approved Email must carry (P0-6)
  "crm_content_status_outbox", // pg-migrations/191 — distributed content withdrawn / expired, for the CRM (N1)
  "crm_email_test_addresses", // pg-migrations/192 — who may receive a staged Approved Email (G2)
  "crm_email_send_log_fragments", // pg-migrations/194 — the fragments each Approved Email carried (G1)
  "tenant_mfa_settings",
  "user_mfa_methods",
  "user_registered_ips",
  "user_daily_logins",
  "document_references",
  "document_states",
  "document_comments",
  "role_permissions",
  "mcp_api_keys",
  "mcp_audit_log",
  "mcp_server_config",
  "brand_voice_guidelines",
  "regulatory_rules",
  "content_templates",
  "design_templates",
  "design_instances",
  "design_instance_images",
  "brand_design_guidelines",
  "mlr_checklist_items",
  "mlr_check_results",
  "mlr_ai_review_runs",
  "mlr_checklist_profiles",
  "compliance_screening_terms",
  "document_translations",
  "translation_comments",
  // DAM (pg-migrations/044_dam_core.sql, 045_dam_saved_searches.sql,
  // 046_dam_video_renditions_and_export_jobs.sql).
  // asset_collection_items is deliberately absent: it has no tenant_id column,
  // and is scoped through its parent asset_collections row.
  "rendition_profiles",
  "asset_renditions",
  "asset_rights",
  "pack_shots",
  "asset_usage",
  "asset_collections",
  "asset_downloads",
  "asset_share_links",
  "asset_expiry_notifications",
  "asset_similarity_cache",
  "asset_captions",
  "cdn_asset_urls",
  "email_public_assets", // pg-migrations/167 — email-ready public copies of approved images
  "email_layouts", // pg-migrations/168 — visual email builder layouts
  "email_layout_versions",
  "legal_holds",
  "legal_hold_items",
  "legal_hold_item_cascades", // pg-migrations/121 (M6)
  "privacy_consent_records",
  "dsar_requests",
  "brand_portal_config",
  "saved_searches",
  "export_jobs",
  // Workflow gaps (pg-migrations/048_parallel_review.sql,
  // 050_emergency_bypass_and_amendments.sql, 052_task_priority_and_teams.sql).
  "parallel_review_assignments",
  "document_amendments",
  "reviewer_teams",
  "task_reassignments",
  // Innovation features (pg-migrations/053_compliance_risk_score.sql onwards).
  "risk_score_config",
  "velocity_snapshots",
  "sla_predictions",
  "document_regulatory_checks",
  "content_reuse_suggestions",
  "content_reuse_metrics",
  "activity_feed",
  // Agency portal (pg-migrations/059_agency_portal.sql). Every one of these is
  // tenant-scoped; agency_users additionally carries the external trust
  // boundary, so a missing entry here would be a cross-tenant leak on top of a
  // cross-agency one.
  "agency_accounts",
  "agency_users",
  "agency_assignments",
  "agency_performance",
  // AI pre-review agents (pg-migrations/060_terminology_rules.sql onwards).
  "terminology_rules",
  "term_scan_results",
  "ai_precheck_runs",
  "ai_precheck_findings",
  "ai_chat_sessions",
  "ai_review_summaries",
  // Saved filter sets for the document search (pg-migrations/064). Distinct
  // from `saved_searches` above, which is the DAM asset library's own table.
  // Plain columns only — no tsvector and no ::jsonb cast in any query against
  // it — so ordinary tenantDb rewriting applies, unlike the raw-Db workaround
  // services/documentSearch.ts needs for its full-text query.
  "document_saved_searches",
  // Binders / folders (pg-migrations/065_document_binders.sql). The join table
  // carries its own tenant_id and is registered here too — unlike
  // reviewer_team_members / asset_collection_items, which are scoped only
  // through their parent row. A membership row names a DOCUMENT, so it is
  // worth the column to have the wrapper fail closed on it.
  "document_binders",
  "document_binder_members",
  // Outbound webhooks (pg-migrations/066_webhooks.sql). webhook_deliveries
  // carries its own tenant_id for the same reason the binder join table does:
  // the delivery log holds event payloads built from document metadata, so it
  // gets the wrapper's fail-closed predicate rather than being scoped only
  // through its parent webhook row.
  "webhooks",
  "webhook_deliveries",
  // Web Push device registrations (pg-migrations/067_push_subscriptions.sql).
  "push_subscriptions",
  // Controlled vocabularies (pg-migrations/069). The values table carries its
  // own tenant_id, like document_binder_members does, so it gets the automatic
  // predicate rather than being scoped only through its parent vocabulary row.
  "controlled_vocabularies",
  "controlled_vocabulary_values",
  // Review meetings / batch review (pg-migrations/070). The agenda join table
  // carries its own tenant_id, like document_binder_members, because an agenda
  // row names a DOCUMENT.
  "review_meetings",
  "review_meeting_documents",
  // Advanced Claims Library (pg-migrations/071). Both carry their own
  // tenant_id rather than being scoped only through their parent claim row:
  // a variation and a localization are each claim TEXT that can be surfaced
  // on its own (the scan-and-suggest matcher reads variations directly), so
  // they get the wrapper's fail-closed predicate.
  "claim_text_variations",
  "claim_localizations",
  // Automated claims linking (pg-migrations/072). A suggestion row names both
  // a DOCUMENT and a CLAIM, so it gets the wrapper's fail-closed predicate.
  "document_claim_suggestions",
  // Reusable text assets (pg-migrations/073). The usage log carries its own
  // tenant_id, like document_binder_members, because a usage row names a
  // DOCUMENT.
  "text_assets",
  "text_asset_usages",
  // Module localization (migration 095). Registered for the same reason
  // claim_localizations above is: a localization is separately approved copy
  // that the picker surfaces on its own, so it gets the wrapper's fail-closed
  // predicate rather than being scoped only through its parent module row.
  "text_asset_localizations",
  // Optional module approval ceremony (migration 096). The signature table
  // holds a 21 CFR Part 11 record naming a real person, so it belongs here for
  // the same reason `esignatures` above does; the sequence table is per-tenant
  // identifier state, listed for the same reason approval_code_templates is —
  // and a cross-tenant read of it would let one tenant's counter be advanced
  // by another's approvals.
  "text_asset_esignatures",
  "text_asset_code_sequences",
  // Modular Content assembly (migration 089). document_modules is what a
  // document is MADE OF, as distinct from text_asset_usages, which records that
  // a use happened. It carries its own tenant_id, like document_binder_members,
  // because the row names a DOCUMENT — and because a cross-tenant read here
  // would expose one tenant's approved copy as the composition of another's
  // material.
  "document_modules",
  // Structured per-content-type brief guidance (pg-migrations/075). A row is
  // a tenant's own configuration of what its authors must fill in, so it gets
  // the wrapper's fail-closed predicate like every other per-tenant rulebook
  // (terminology_rules, regulatory_rules, controlled_vocabularies).
  "brief_type_guidance",
  // Smart Brief Wizard (pg-migrations/076). A brief names a brand, a content
  // type and a set of CLAIMS, and once generated it names a document — so it
  // gets the wrapper's fail-closed predicate rather than relying on its
  // creator reference for scoping.
  "briefs",
  // Category-based document security (pg-migrations/078). A category IS an
  // access-control rule, so the wrapper's fail-closed predicate matters here
  // more than almost anywhere else in this list: a cross-tenant read of this
  // table would let one tenant's category id be used to scope another
  // tenant's users.
  "document_categories",
  // Canva Connect integration (pg-migrations/079). All four are tenant-scoped,
  // and three of them carry secrets or capability tokens:
  //   tenant_canva_settings   — the tenant's Canva app client secret
  //   user_canva_connections  — per-user access/refresh tokens
  //   canva_oauth_states      — in-flight PKCE code_verifiers
  //   document_canva_designs  — names a DOCUMENT, like document_binder_members
  // A cross-tenant read of user_canva_connections would hand one tenant a
  // bearer token for another tenant's user's Canva account, so the wrapper's
  // fail-closed predicate is doing real work on every one of these.
  "tenant_canva_settings",
  "user_canva_connections",
  "canva_oauth_states",
  "document_canva_designs",

  // Roadmap #71 (migration 080). Listed for the same reason
  // approval_code_templates is: it is per-tenant identifier configuration, and
  // a cross-tenant read would let one tenant see — or, through nextMaterialId's
  // UPDATE ... RETURNING, CONSUME a number from — another tenant's Material ID
  // series.
  "material_id_templates",

  // Roadmap #85 (migration 081). Which of a tenant's products are authorised
  // in which markets is commercially sensitive on its own, and the gate that
  // reads it decides whether material may be distributed — a cross-tenant read
  // would both leak a portfolio and let one tenant's data unblock another's.
  "product_registrations",

  // Roadmap #69 (migration 082). A saved report is a stored QUERY over the
  // content library — its `filters` name brands, countries and owners, and its
  // `fields` name columns. A cross-tenant read would both leak one tenant's
  // reporting shape and, worse, let a report id from one tenant be run in
  // another. Every CRUD statement in services/savedReport.ts goes through this
  // wrapper for exactly that reason; the RUNNER uses the raw Db and writes its
  // own tenant predicates by hand (see services/reportBuilder.ts's header).
  "saved_reports",

  // Roadmap #101 (migration 083). A schedule names a report AND a list of
  // outside email addresses, so a cross-tenant write would be a way to have one
  // tenant's data mailed to an address of another tenant's choosing. The
  // delivery tick is the ONE caller that deliberately crosses tenants; it uses
  // the raw Db for exactly that query and then scopes everything downstream to
  // a per-schedule TenantDb (see services/reportSchedule.ts).
  "report_schedules",

  // Roadmap #70 (migration 084). A tenant's performance targets are its own
  // internal standard — what it has decided "good" means for MLR cycle time —
  // and it is commercially sensitive in exactly the way a benchmark is. Listed
  // here so a cross-tenant read cannot surface it and a cross-tenant write
  // cannot move it.
  "metric_benchmarks",

  // Events management (migration 088). An event names a set of DOCUMENTS and,
  // through them, describes what a tenant is taking to a congress — its
  // commercial plan for the quarter. event_documents carries its own tenant_id
  // for the same reason review_meeting_documents does: the row names a
  // document, so it gets the wrapper's fail-closed predicate rather than
  // relying on every future query remembering to join through `events`.
  "events",
  "event_documents",

  // Approved Email distribution (migration 090). All four hold data that is
  // sharply tenant-sensitive: a distribution list IS a tenant's HCP audience,
  // and the send log holds the exact message delivered to each named address.
  // A cross-tenant read of either would be a data-protection incident, not
  // merely a leak of configuration — and a cross-tenant WRITE would be a way to
  // have one tenant's approved material mailed to an address of another
  // tenant's choosing.
  "email_distribution_lists",
  "email_distribution_recipients",
  "email_sends",
  "email_send_recipients",

  // Roadmap #124 (migration 085). What a tenant's people go looking for — and
  // fail to find — describes its pipeline and its gaps. Registered here so the
  // gap report's aggregates are tenant-scoped automatically; the WRITE side
  // uses the raw Db with an explicit tenant id, because it is called from the
  // search endpoint, which already works that way.
  "search_query_log",

  // Publishing / Distribution (migration 091). Every one of these is a record
  // of what a tenant put IN MARKET, which is the most externally-consequential
  // data this system holds:
  //   publishing_channels     — per-tenant channel configuration, and `config`
  //                             is where a channel's endpoint/credentials live
  //   publication_records     — names a DOCUMENT and the approval code it went
  //                             out under, like document_binder_members does
  //   publication_recipients  — WHO received approved promotional material, by
  //                             name and address; a cross-tenant read here is
  //                             a data-protection incident, exactly as it is
  //                             for email_send_recipients above
  //   distribution_lists      — a tenant's standing audience
  //   distribution_tracking   — per-recipient engagement events; a cross-tenant
  //                             WRITE would let one tenant forge another's
  //                             distribution evidence, which is why the public
  //                             tracking-pixel endpoint resolves the tenant
  //                             from the publication row rather than the URL
  //
  // distribution_list_members is deliberately ABSENT: it has no tenant_id
  // column and is scoped through its parent distribution_lists row — the same
  // arrangement asset_collection_items has with asset_collections.
  "publishing_channels",
  "publication_records",
  "publication_recipients",
  "distribution_lists",
  "distribution_tracking",

  // Change type to review route mapping (migration 098). A routing rule IS a
  // tenant's compliance policy on which changes may skip a full MLR review —
  // listed here for the same reason risk_score_config and metric_benchmarks
  // are, and because a cross-tenant READ would let one tenant's looser policy
  // decide another tenant's safety-update routing.
  "amendment_routing_rules",

  // AI interaction audit trail (migration 100). The single most sensitive new
  // table in this list: its system_prompt column deliberately holds the claim
  // text, PI content and brand guidelines a generation was grounded in (see the
  // migration's header for why storing it IS the requirement). A cross-tenant
  // read here would hand one pharmaceutical company another's approved claims
  // library, verbatim, alongside what its people asked an AI to do with it.
  "ai_audit_trail",

  // Campaigns (migration 102). A campaign IS a tenant's commercial plan for a
  // brand in a period — what it is taking to market, to whom, when — which is
  // the same class of data `events` above is listed for. campaign_documents
  // carries its own tenant_id for the reason review_meeting_documents does: the
  // row names a DOCUMENT, so it gets the wrapper's fail-closed predicate rather
  // than relying on every future query remembering to join through `campaigns`.
  "campaigns",
  "campaign_documents",

  // HCP personas (migration 103). Per-tenant configuration of how its material
  // addresses each audience, listed for the same reason brand_voice_guidelines
  // and terminology_rules are — and because `ai_instructions` is injected
  // directly into generation prompts, so a cross-tenant read would let one
  // tenant's instructions shape another tenant's regulated copy.
  "hcp_personas",

  // Retention (migration 105). A retention policy is a tenant's own record-keeping
  // rule — how long it keeps evidence of what it put in market — and the review
  // queue names DOCUMENTS, so it gets the wrapper's fail-closed predicate for the
  // same reason review_meeting_documents does. A cross-tenant write to either
  // would be a way to have one tenant's records flagged for disposal on another
  // tenant's schedule.
  "retention_policies",
  "retention_review_items",

  // Bulk document jobs (migration 106). A job row names up to a thousand
  // DOCUMENTS and records, per document, what happened and why — including
  // the reason a document could not be acted on. A cross-tenant read would
  // disclose another tenant's document ids and workflow outcomes; a
  // cross-tenant write could forge them. The job service reads and writes
  // through the raw Db with an explicit tenant clause (jsonb casts do not
  // survive the SQL rewriter), so registration here is the fail-closed
  // backstop for every other caller.
  "bulk_jobs",

  // Document cart (migration 107). A cart row names a DOCUMENT and a USER —
  // one person's private working set. A cross-tenant read would disclose
  // which documents someone in another tenant is gathering; a cross-tenant
  // write would let one tenant plant ids in another's cart.
  "cart_items",

  // Binder version binding + lock (migration 109). A snapshot names every
  // DOCUMENT and version a binder held when it was locked — the record of what
  // was assembled and approved together. Append-only (trigger), and scoped here
  // so a cross-tenant read cannot disclose another tenant's binder contents.
  "binder_versions",

  // Auto-filing, templates, planned slots (migration 110). A filing rule and a
  // template are a tenant's own filing policy; a planned slot names a binder
  // and, once filled, a DOCUMENT — all three get the fail-closed predicate.
  "binder_filing_rules",
  "binder_templates",
  "binder_planned_documents",

  // Compliance packages / Form 2253 data sheets (migration 111). A package
  // holds user-entered submission details (applicant, responsible official);
  // a form row records exactly which documents and versions were transmitted.
  // The form table is append-only; both get the fail-closed predicate.
  "compliance_packages",
  "compliance_package_forms",
]);

const parser = new Parser();
// node-sql-parser's PostgreSQL grammar. It rejects bare `?` placeholders, so
// prepareSql converts `?` -> `$n` (via toPgPlaceholders) BEFORE parsing.
const PARSE_OPT = { database: "postgresql" } as const;

// node-sql-parser ships loose types; we treat AST nodes as `any` and rely on
// the test suite (incl. the structural cases in tenant-isolation-pg.test.ts)
// to catch shape regressions on upgrade.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AstNode = any;

function tenantPredicate(tableRef: string, tenantId: number): AstNode {
  return {
    type: "binary_expr",
    operator: "=",
    left: { type: "column_ref", table: tableRef, column: "tenant_id" },
    right: { type: "number", value: tenantId },
  };
}

function andWith(existing: AstNode | null | undefined, extra: AstNode): AstNode {
  if (!existing) return extra;
  // `existing` may itself be a lower-precedence expression (most commonly an
  // OR) parsed from the original query with no parentheses of its own. AND
  // binds tighter than OR, so naively producing `existing AND extra` would
  // stringify as `a OR b AND tenant_id = ?`, which Postgres parses as
  // `a OR (b AND tenant_id = ?)` — the tenant predicate would then scope only
  // the right-hand branch of the OR, leaking every other tenant's rows
  // through the left-hand branch. Force parens around `existing` so the
  // combined expression always reads as `(existing) AND extra` regardless of
  // what operator `existing` itself uses.
  const wrapped = { ...existing, parentheses: true };
  return { type: "binary_expr", operator: "AND", left: wrapped, right: extra, parentheses: false };
}

/**
 * Recursively walk an expression looking for nested SELECT/UPDATE/DELETE
 * subqueries (e.g. inside IN, EXISTS, scalar subqueries, ON clauses). When one
 * is found, hand it off to `walkStatement` so it gets its own tenant predicate.
 */
function walkExpression(expr: AstNode, tenantId: number, mark: (table: string) => void): void {
  if (!expr || typeof expr !== "object") return;

  // Subquery wrapped as { ast: <stmt>, tableList, columnList } — emitted for
  // IN (SELECT ...), EXISTS (SELECT ...), scalar subqueries, etc.
  if (expr.ast) {
    const inner = expr.ast;
    if (Array.isArray(inner)) {
      for (const s of inner) walkStatement(s, tenantId, mark);
    } else {
      walkStatement(inner, tenantId, mark);
    }
    return;
  }

  // Bare statement node embedded in expression position.
  if (expr.type === "select" || expr.type === "update" || expr.type === "delete") {
    walkStatement(expr, tenantId, mark);
    return;
  }

  // Recurse into every child object/array — covers binary_expr left/right,
  // expr_list values, function args, case branches, etc.
  for (const key of Object.keys(expr)) {
    const child = expr[key];
    if (Array.isArray(child)) {
      for (const item of child) walkExpression(item, tenantId, mark);
    } else if (child && typeof child === "object") {
      walkExpression(child, tenantId, mark);
    }
  }
}

function walkExpressionList(list: unknown, tenantId: number, mark: (table: string) => void): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (item && typeof item === "object") {
      // groupby/orderby items have shape { expr, type } or are bare exprs.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const candidate = (item as any).expr ?? item;
      walkExpression(candidate, tenantId, mark);
    }
  }
}

function walkSelect(node: AstNode, tenantId: number, mark: (table: string) => void): void {
  // CTEs first — each WITH branch is its own SELECT.
  if (Array.isArray(node.with)) {
    for (const cte of node.with) {
      const stmtAst = cte?.stmt?.ast ?? cte?.stmt;
      if (stmtAst) walkStatement(stmtAst, tenantId, mark);
    }
  }

  // Collect every tenant-scoped table reference appearing in THIS SELECT's
  // FROM clause. Also recurse into FROM-clause subqueries and JOIN ON clauses.
  const scopedRefs: Array<{ ref: string; name: string }> = [];
  if (Array.isArray(node.from)) {
    for (const ref of node.from) {
      if (ref?.expr) {
        const sub = ref.expr.ast ?? ref.expr;
        walkStatement(sub, tenantId, mark);
      } else if (ref?.table) {
        const tableName = String(ref.table).toLowerCase();
        if (TENANT_SCOPED_TABLES.has(tableName)) {
          // An outer-joined table (LEFT/RIGHT/FULL JOIN) must get its tenant
          // predicate in the join's own ON clause, not the query's WHERE.
          // Adding `v.tenant_id = ?` to WHERE for a LEFT JOIN silently turns
          // it into an INNER JOIN: when the joined row doesn't exist, every
          // column from it (including tenant_id) is NULL, and `NULL = ?` is
          // NULL (falsy) in WHERE, so the whole base row gets dropped instead
          // of surviving with NULLs. Bug found via getDocumentDetails's
          // `LEFT JOIN document_versions` returning "not found" for documents
          // with no version row yet.
          const isOuterJoin = typeof ref.join === "string" && ref.join.toUpperCase() !== "INNER JOIN" && ref.join.toUpperCase() !== "JOIN";
          if (isOuterJoin) {
            ref.on = andWith(ref.on, tenantPredicate(ref.as || ref.table, tenantId));
            mark(tableName);
          } else {
            scopedRefs.push({ ref: ref.as || ref.table, name: tableName });
          }
        }
      }
      if (ref?.on) walkExpression(ref.on, tenantId, mark);
    }
  }

  // Recurse into subqueries living in WHERE / HAVING / projection / ORDER BY /
  // GROUP BY (groupby is `{ columns: [...] }`) / RETURNING.
  if (node.where) walkExpression(node.where, tenantId, mark);
  if (node.having) walkExpression(node.having, tenantId, mark);
  if (Array.isArray(node.columns)) {
    for (const col of node.columns) {
      if (col?.expr) walkExpression(col.expr, tenantId, mark);
    }
  }
  walkExpressionList(node.orderby, tenantId, mark);
  if (node.groupby && Array.isArray(node.groupby.columns)) {
    walkExpressionList(node.groupby.columns, tenantId, mark);
  } else {
    walkExpressionList(node.groupby, tenantId, mark);
  }
  walkExpressionList(node.returning, tenantId, mark);

  // Inject one predicate per scoped table reference at THIS depth's WHERE.
  for (const { ref, name } of scopedRefs) {
    node.where = andWith(node.where, tenantPredicate(ref, tenantId));
    mark(name);
  }

  // UNION / UNION ALL / INTERSECT / EXCEPT continuation — each branch is its
  // own SELECT and must be walked independently.
  if (node._next) walkStatement(node._next, tenantId, mark);
}

function walkUpdate(node: AstNode, tenantId: number, mark: (table: string) => void): void {
  const scopedRefs: Array<{ ref: string; name: string }> = [];
  if (Array.isArray(node.table)) {
    for (const ref of node.table) {
      if (ref?.expr) {
        const sub = ref.expr.ast ?? ref.expr;
        walkStatement(sub, tenantId, mark);
      } else if (ref?.table) {
        const tableName = String(ref.table).toLowerCase();
        if (TENANT_SCOPED_TABLES.has(tableName)) {
          scopedRefs.push({ ref: ref.as || ref.table, name: tableName });
        }
      }
      if (ref?.on) walkExpression(ref.on, tenantId, mark);
    }
  }
  // Walk SET expressions — they can hold scalar subqueries that would
  // otherwise escape tenant scoping (e.g. `SET x=(SELECT ...)`).
  if (Array.isArray(node.set)) {
    for (const assignment of node.set) {
      if (assignment?.value) walkExpression(assignment.value, tenantId, mark);
    }
  }
  if (node.where) walkExpression(node.where, tenantId, mark);
  walkExpressionList(node.returning, tenantId, mark);
  for (const { ref, name } of scopedRefs) {
    node.where = andWith(node.where, tenantPredicate(ref, tenantId));
    mark(name);
  }
}

function walkDelete(node: AstNode, tenantId: number, mark: (table: string) => void): void {
  const scopedRefs: Array<{ ref: string; name: string }> = [];
  const tables = node.table ?? node.from ?? [];
  if (Array.isArray(tables)) {
    for (const ref of tables) {
      if (ref?.table) {
        const tableName = String(ref.table).toLowerCase();
        if (TENANT_SCOPED_TABLES.has(tableName)) {
          scopedRefs.push({ ref: ref.as || ref.table, name: tableName });
        }
      }
    }
  }
  if (node.where) walkExpression(node.where, tenantId, mark);
  walkExpressionList(node.returning, tenantId, mark);
  for (const { ref, name } of scopedRefs) {
    node.where = andWith(node.where, tenantPredicate(ref, tenantId));
    mark(name);
  }
}

function walkInsert(node: AstNode, tenantId: number, mark: (table: string) => void): void {
  if (!Array.isArray(node.table) || node.table.length === 0) return;
  const targetTable = String(node.table[0].table).toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(targetTable)) {
    // Target itself is not tenant-scoped, but the VALUES / SELECT source can
    // still reference scoped tables (INSERT INTO other SELECT ... FROM docs).
    // Walk it so those references get scoped instead of escaping silently.
    const src = node.values;
    if (src && src.type === "select") {
      walkStatement(src, tenantId, mark);
    } else {
      const rows = src?.values ?? src;
      if (Array.isArray(rows)) {
        for (const row of rows) walkExpression(row, tenantId, mark);
      }
    }
    walkExpressionList(node.returning, tenantId, mark);
    return;
  }

  if (!Array.isArray(node.columns) || node.columns.length === 0) {
    throw new Error(
      `INSERT into tenant-scoped table '${targetTable}' must use explicit column list: ` +
        `INSERT INTO ${targetTable} (col1, ...) VALUES (?, ...)`,
    );
  }

  // Refuse silent override: if the caller specified tenant_id explicitly we
  // must not duplicate the column nor overwrite their intent. Force them to
  // remove it so the wrapper is the sole authority on tenant_id.
  // In the PG grammar a column-list entry is an object ({type:'default',
  // value:'email'}) rather than a bare string, so extract the name explicitly.
  for (const col of node.columns) {
    const colName = typeof col === "string" ? col : (col?.value ?? col?.column ?? col?.expr?.value);
    if (String(colName).toLowerCase() === "tenant_id") {
      throw new Error(
        `INSERT into tenant-scoped table '${targetTable}' must NOT include tenant_id in the column list — ` +
          `it is injected automatically by the tenant wrapper. Use the .raw escape hatch for cross-tenant inserts.`,
      );
    }
  }

  node.columns.push("tenant_id");

  // Two shapes:
  //   VALUES (...)  -> node.values = { type: 'values', values: [{ type: 'expr_list', value: [...] }, ...] }
  //   INSERT ... SELECT -> node.values = <SELECT AST node>
  const v = node.values;
  if (v && v.type === "select") {
    // Walk the inner SELECT so its FROM tables get tenant-scoped, AND append
    // a tenant_id literal to its projection so column count matches.
    walkStatement(v, tenantId, mark);
    if (Array.isArray(v.columns)) {
      v.columns.push({
        expr: { type: "number", value: tenantId },
        as: null,
      });
    }
  } else {
    const rows = v?.values ?? v;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row && Array.isArray(row.value)) {
          // Scalar subqueries inside VALUES(...) must be tenant-scoped too.
          for (const cell of row.value) walkExpression(cell, tenantId, mark);
          row.value.push({ type: "number", value: tenantId });
        }
      }
    }
  }
  walkExpressionList(node.returning, tenantId, mark);
  mark(targetTable);
}

function walkStatement(node: AstNode, tenantId: number, mark: (table: string) => void): void {
  if (!node || typeof node !== "object") return;
  switch (node.type) {
    case "select":
      walkSelect(node, tenantId, mark);
      return;
    case "update":
      walkUpdate(node, tenantId, mark);
      return;
    case "delete":
      walkDelete(node, tenantId, mark);
      return;
    case "insert":
    case "replace":
      walkInsert(node, tenantId, mark);
      return;
    default:
      return;
  }
}

/**
 * Generic deep scan of the (pre-injection) AST for ANY reference to a
 * tenant-scoped table. This is deliberately independent of the walker above:
 * the walker only injects predicates at AST shapes it understands, so this
 * scan is the fail-closed safety net — if a scoped table appears anywhere the
 * walker didn't reach, prepareSql throws instead of running unscoped SQL.
 */
function collectScopedTableRefs(node: AstNode, found: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectScopedTableRefs(item, found);
    return;
  }
  const t = node.table;
  if (typeof t === "string") {
    const lower = t.toLowerCase();
    if (TENANT_SCOPED_TABLES.has(lower)) found.add(lower);
  }
  for (const key of Object.keys(node)) {
    const child = node[key];
    if (child && typeof child === "object") collectScopedTableRefs(child, found);
  }
}

/**
 * Parse the input SQL to an AST, inject tenant predicates / columns at every
 * level where a tenant-scoped table is referenced, then regenerate SQL from
 * the modified AST. Parameter binding order is preserved because the tenant
 * id is embedded into the AST as a literal number (it's a server-controlled
 * integer, never user input).
 *
 * `?` placeholders are converted to `$n` FIRST (the PG grammar rejects bare
 * `?`), so both the parse input and the emitted SQL are in PG placeholder form.
 *
 * Fail closed: if the statement references a tenant-scoped table but the walker
 * injected nothing for it, prepareSql throws instead of running unscoped SQL.
 */
function prepareSql(sql: string, tenantId: number): string {
  const pgSql = toPgPlaceholders(sql);
  let ast: AstNode;
  try {
    ast = parser.astify(pgSql, PARSE_OPT);
  } catch (err) {
    throw new Error(
      `tenantDb: refusing to run unparseable SQL (would bypass tenant isolation). ` +
        `Reason: ${(err as Error).message}\nSQL: ${pgSql}`,
    );
  }
  if (Array.isArray(ast)) {
    throw new Error("tenantDb: multi-statement SQL is not supported");
  }

  // Snapshot which scoped tables the ORIGINAL statement references (before the
  // walker mutates the AST by adding tenant_id column_refs).
  const referenced = new Set<string>();
  collectScopedTableRefs(ast, referenced);

  const injected = new Set<string>();
  walkStatement(ast, tenantId, (table) => {
    injected.add(table);
  });

  // Fail closed: every referenced scoped table must have received at least one
  // tenant_id injection somewhere in the statement. If the walker missed one
  // (unhandled statement type / AST shape), refuse to run rather than leak
  // cross-tenant data.
  if (referenced.size > 0) {
    const missing = [...referenced].filter((t) => !injected.has(t));
    if (missing.length > 0) {
      throw new Error(
        `tenantDb: tenant-scoped table(s) [${missing.join(", ")}] referenced without a ` +
          `tenant_id predicate being injected — refusing to run (fail closed). ` +
          `Use the .raw escape hatch for legitimate cross-tenant queries.\nSQL: ${pgSql}`,
      );
    }
  }

  return injected.size > 0 ? parser.sqlify(ast, PARSE_OPT) : pgSql;
}

export type TenantDb = ReturnType<typeof getTenantDb>;

export function getTenantDb(db: Db, tenantId: number) {
  return {
    all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      return db.all<T>(prepareSql(sql, tenantId), params);
    },
    get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      return db.get<T>(prepareSql(sql, tenantId), params);
    },
    run(sql: string, params: unknown[] = []): Promise<RunResult> {
      return db.run(prepareSql(sql, tenantId), params);
    },
    raw: db,
    /** The tenant every statement is scoped to. */
    tenantId,
  };
}
