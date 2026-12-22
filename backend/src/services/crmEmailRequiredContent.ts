/**
 * The content every Approved Email must carry (sprint 2: P0-6).
 *
 * A tenant admin sets, per product or for all products, the required fragments:
 *   isi              the safety / important safety information text
 *   fair_balance     the fair-balance statement
 *   pi_link          the Prescribing Information document the email must link
 *   company_address  the company address for the footer (lines)
 * Each one points at an MLR-approved, current document, the approved source of the wording. A product's own row
 * replaces the all-products row of the same kind.
 *
 * Submit and publish refuse an email missing any of them (assertRequiredContent). A template without a footer of its
 * own takes the product's company address at submit (companyAddressFor), so the address always comes from here and
 * never from code. Nothing is required until a tenant configures it, except that a branded email must carry an
 * address in its footer.
 */
import type { TenantDb } from "../db/pg/tenantDb.js";
import { isDocumentEligible, loadDistributionDocument } from "./crmDistribution.js";
import { CrmEmailTemplateServiceError } from "./crmEmailTemplateError.js";
import { templateDocumentNumbers, type CrmEmailTemplateLifecycle } from "./crmEmailTemplates.js";

export const REQUIRED_KINDS = ["isi", "fair_balance", "pi_link", "company_address"] as const;
export type RequiredKind = (typeof REQUIRED_KINDS)[number];

export const KIND_LABELS: Record<RequiredKind, string> = {
  isi: "Safety information (ISI)",
  fair_balance: "Fair-balance statement",
  pi_link: "Prescribing Information link",
  company_address: "Company address",
};

export interface RequiredContentRow {
  id: number;
  tenant_id: number;
  product_id: number | null;
  kind: RequiredKind;
  document_id: number;
  text: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  /** G3 (migration 190): promotional | non_promotional | both. */
  content_scope?: string;
}

export interface RequiredContentIssue {
  kind: RequiredKind;
  message: string;
}

const MAX_TEXT = 4000;
const nowText = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/** Text as a reader sees it: tags and entities gone, spaces collapsed, case ignored. */
export function normaliseForMatch(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[·•|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export async function listRequiredContent(tdb: TenantDb): Promise<Array<RequiredContentRow & { document_number: string | null; document_title: string | null; product_name: string | null }>> {
  return tdb.all(
    `SELECT r.*, d.document_number, d.title AS document_title, p.name AS product_name
       FROM crm_email_required_content r
       LEFT JOIN documents d ON d.id = r.document_id
       LEFT JOIN products p ON p.id = r.product_id
      ORDER BY p.name NULLS FIRST, r.kind`,
  );
}

/** Create or replace the fragment of one kind for a product (or all products). The document must be approved and current. */
export async function saveRequiredContent(
  tdb: TenantDb,
  input: { productId: number | null; kind: string; documentId: number; text?: string | null; actorId: number; contentScope?: string | null },
): Promise<RequiredContentRow> {
  if (!(REQUIRED_KINDS as readonly string[]).includes(input.kind)) {
    throw new CrmEmailTemplateServiceError("invalid_required_content", `Unknown kind. Use one of: ${REQUIRED_KINDS.join(", ")}.`);
  }
  const kind = input.kind as RequiredKind;
  const text = typeof input.text === "string" ? input.text.replace(/\r\n?/g, "\n").trim().slice(0, MAX_TEXT) : "";
  if (kind !== "pi_link" && !text) {
    throw new CrmEmailTemplateServiceError("invalid_required_content", `${KIND_LABELS[kind]} needs its approved wording.`);
  }
  if (kind === "company_address" && (text.split("\n").length > 4 || /[<>]/.test(text))) {
    throw new CrmEmailTemplateServiceError("invalid_required_content", "The company address is plain text of at most 4 lines.");
  }
  if (input.productId !== null) {
    const p = await tdb.get<{ id: number }>("SELECT id FROM products WHERE id = ?", [input.productId]);
    if (!p) throw new CrmEmailTemplateServiceError("invalid_required_content", "That product does not exist.");
  }
  const doc = await loadDistributionDocument(tdb, input.documentId);
  if (!doc || !isDocumentEligible(doc)) {
    throw new CrmEmailTemplateServiceError(
      "invalid_required_content",
      "The source document must be approved and current (MLR-approved), so the required wording is approved wording.",
    );
  }
  const scope = input.contentScope === "non_promotional" || input.contentScope === "both" ? input.contentScope : "promotional";
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM crm_email_required_content WHERE kind = ? AND COALESCE(product_id, 0) = ? AND content_scope = ?",
    [kind, input.productId ?? 0, scope],
  );
  if (existing) {
    return (await tdb.get<RequiredContentRow>(
      "UPDATE crm_email_required_content SET document_id = ?, text = ?, updated_at = ?, created_by = ? WHERE id = ? RETURNING *",
      [input.documentId, text || null, nowText(), input.actorId, existing.id],
    ))!;
  }
  return (await tdb.get<RequiredContentRow>(
    `INSERT INTO crm_email_required_content (product_id, kind, document_id, text, created_by, content_scope)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
    [input.productId, kind, input.documentId, text || null, input.actorId, scope],
  ))!;
}

export async function deleteRequiredContent(tdb: TenantDb, id: number): Promise<boolean> {
  const row = await tdb.get<{ id: number }>("DELETE FROM crm_email_required_content WHERE id = ? RETURNING id", [id]);
  return !!row;
}

/** The fragments that apply to a product: its own rows, else the all-products row, per kind. */
export async function requiredContentFor(tdb: TenantDb, productId: number | null, contentType: string | null = "promotional"): Promise<RequiredContentRow[]> {
  // G3: an item applies to promotional templates (the default), non-promotional ones, or both.
  const scope = contentType === "non_promotional" ? "non_promotional" : "promotional";
  const rows = await tdb.all<RequiredContentRow>(
    "SELECT * FROM crm_email_required_content WHERE (product_id IS NULL OR product_id = ?) AND content_scope IN (?, 'both')",
    [productId ?? -1, scope],
  );
  const byKind = new Map<RequiredKind, RequiredContentRow>();
  for (const r of rows) {
    const current = byKind.get(r.kind);
    if (!current || (current.product_id === null && r.product_id !== null)) byKind.set(r.kind, r);
  }
  return REQUIRED_KINDS.map((k) => byKind.get(k)).filter((r): r is RequiredContentRow => !!r);
}

/** The footer lines a template without its own footer takes at submit, or null when none is configured. */
export async function companyAddressFor(tdb: TenantDb, productId: number | null, contentType: string | null = "promotional"): Promise<string | null> {
  const row = (await requiredContentFor(tdb, productId, contentType)).find((r) => r.kind === "company_address");
  return row?.text?.trim() || null;
}

/** What required content an email is missing. Empty when it carries everything its product requires. */
export async function requiredContentIssues(tdb: TenantDb, lc: CrmEmailTemplateLifecycle): Promise<RequiredContentIssue[]> {
  // G1 (decision D-7): required content always sits in the template, never in a fragment, so a fragment is neither
  // checked for it nor ever counted towards a template's required content.
  if (lc.crm_kind === "fragment") return [];
  const issues: RequiredContentIssue[] = [];
  const rows = await requiredContentFor(tdb, lc.product_id, lc.content_type ?? "promotional");
  const emailText = normaliseForMatch([lc.render_frozen ?? lc.body_html_snapshot, lc.body_text_frozen, lc.footer_text].filter(Boolean).join(" "));
  const footer = normaliseForMatch(lc.footer_text);
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const linked = new Set(templateDocumentNumbers(lc.allowed_content_ids, source?.document_number ?? null));

  for (const r of rows) {
    const label = KIND_LABELS[r.kind];
    const doc = await loadDistributionDocument(tdb, r.document_id);
    if (!doc || !isDocumentEligible(doc)) {
      issues.push({ kind: r.kind, message: `${label}: its source document is no longer approved. Ask your admin to update the required content.` });
      continue;
    }
    if (r.kind === "pi_link") {
      if (!linked.has(doc.document_number)) {
        issues.push({ kind: r.kind, message: `${label}: link ${doc.document_number} (${doc.title}) as one of the email's documents.` });
      }
      continue;
    }
    if (r.kind === "company_address") {
      const lines = (r.text ?? "").split("\n").map((l) => normaliseForMatch(l)).filter(Boolean);
      if (lines.some((l) => !footer.includes(l))) {
        issues.push({ kind: r.kind, message: `${label}: the footer must carry the approved company address.` });
      }
      continue;
    }
    if (!emailText.includes(normaliseForMatch(r.text))) {
      issues.push({ kind: r.kind, message: `${label}: the email must contain the approved wording from ${doc.document_number}.` });
    }
  }
  // A branded email always names its sender in the footer.
  if (lc.theme_id && !footer) {
    issues.push({ kind: "company_address", message: "Company address: the footer is empty. Add the company address, or ask your admin to set it for this product." });
  }
  return issues;
}

/** Refuse a submit or publish that is missing required content. */
export async function assertRequiredContent(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, action: "submit" | "publish" | "re-send"): Promise<void> {
  const issues = await requiredContentIssues(tdb, lc);
  if (issues.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "mandatory_content_missing",
      `Cannot ${action}: ${issues.map((i) => i.message).join(" ")}`,
      { issues },
    );
  }
}
