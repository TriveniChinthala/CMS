// ---------------------------------------------------------------------------
// Where a SKU is used
//
// A SKU is "used" when something in the CMS refers to it:
//
//   1. a document's `sku_id` column (the first SKU the document picked),
//   2. a document version's `data_json["sku"]` array (the SKU picker is multi-select; the column keeps only the first),
//   3. an Approved Email template that stores the SKU's code (`crm_email_template_lifecycle.product_sku_code`, the code of
//      the SKU its source document held).
//
// A used SKU keeps its code and its identity (brand, strength, pack size, dosage form, product, code type and template):
// the admin can still change its label and deactivate it, but it can neither be deleted nor have its identity changed.
// The usage count of the SKU list and the delete guard count all three.
//
// Raw SQL with explicit tenant predicates, like the document list queries (services/documentSearch.ts): it uses the
// JSON helpers of migration 119, which read a malformed data_json as "no value" instead of failing the whole query.
// ---------------------------------------------------------------------------

import type { Db } from "../db/pg/index.js";

export interface SkuUsage {
  /** Documents that name the SKU, by the column or in any version's data_json (a document counts once). */
  documents: number;
  /** Approved Email templates (any status) that store the SKU's code. */
  emailTemplates: number;
  total: number;
}

const NONE: SkuUsage = { documents: 0, emailTemplates: 0, total: 0 };

/** Usage of every SKU of the tenant that has any, or of one SKU (`onlyId`). A SKU that is not used has no entry. */
export async function skuUsageCounts(db: Db, tenantId: number, onlyId: number | null = null): Promise<Map<number, SkuUsage>> {
  const one = onlyId != null;
  const documents = await db.all<{ sku_id: number; n: number }>(
    `SELECT u.sku_id, COUNT(*) AS n
       FROM (
         SELECT d.sku_id, d.id AS document_id
           FROM documents d
          WHERE d.tenant_id = ? AND d.sku_id IS NOT NULL ${one ? "AND d.sku_id = ?" : ""}
         UNION
         SELECT n.sku_id, n.document_id
           FROM (
             SELECT CASE WHEN e ~ '^[0-9]{1,9}$' THEN e::int END AS sku_id, dv.document_id
               FROM document_versions dv
              CROSS JOIN LATERAL unnest(cms_jsonb_key_values(cms_try_jsonb(dv.data_json), 'sku')) AS e
              WHERE dv.tenant_id = ? AND dv.data_json LIKE '%"sku"%'
           ) n
          WHERE n.sku_id IS NOT NULL ${one ? "AND n.sku_id = ?" : ""}
       ) u
      GROUP BY u.sku_id`,
    one ? [tenantId, onlyId, tenantId, onlyId] : [tenantId, tenantId],
  );
  const templates = await db.all<{ sku_id: number; n: number }>(
    `SELECT s.id AS sku_id, COUNT(*) AS n
       FROM skus s
       JOIN crm_email_template_lifecycle l ON l.tenant_id = s.tenant_id AND l.product_sku_code = s.code
      WHERE s.tenant_id = ? ${one ? "AND s.id = ?" : ""}
      GROUP BY s.id`,
    one ? [tenantId, onlyId] : [tenantId],
  );

  const usage = new Map<number, SkuUsage>();
  const entry = (id: number) => {
    let u = usage.get(id);
    if (!u) usage.set(id, (u = { documents: 0, emailTemplates: 0, total: 0 }));
    return u;
  };
  for (const r of documents) entry(Number(r.sku_id)).documents = Number(r.n);
  for (const r of templates) entry(Number(r.sku_id)).emailTemplates = Number(r.n);
  for (const u of usage.values()) u.total = u.documents + u.emailTemplates;
  return usage;
}

export const usageOf = (usage: Map<number, SkuUsage>, id: number): SkuUsage => usage.get(id) ?? NONE;

export async function skuUsage(db: Db, tenantId: number, skuId: number): Promise<SkuUsage> {
  return usageOf(await skuUsageCounts(db, tenantId, skuId), skuId);
}

/** "3 documents and 1 Approved Email template", for the messages that say why a SKU is locked or cannot be deleted. */
export function describeSkuUsage(u: SkuUsage): string {
  const parts: string[] = [];
  if (u.documents > 0) parts.push(`${u.documents} document${u.documents === 1 ? "" : "s"}`);
  if (u.emailTemplates > 0) parts.push(`${u.emailTemplates} Approved Email template${u.emailTemplates === 1 ? "" : "s"}`);
  return parts.join(" and ");
}
