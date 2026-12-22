/**
 * Public template files for Approved Email — GET /api/public-template/:token.
 *
 * Salesforce and the iPad download a published template's file here (the `assetUrl` of the publish payload),
 * hash it, and compare with `contentHash`. There is no session: the signed token is the credential, and it
 * only opens a template that is still approved or published. See services/crmTemplateFileLinks.ts.
 */
import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { getStorageDriver } from "../services/storageConfig.js";
import { parseTemplateFileToken, templateFileKey } from "../services/crmTemplateFileLinks.js";

const router: IRouter = Router();

// Per-IP limiter: a sync downloads each template once; this only stops scraping.
const hits = new Map<string, number[]>();
const LIMIT = 120;
function allow(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= LIMIT) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 20_000) for (const [k, v] of hits) if (v.every((t) => now - t >= 60_000)) hits.delete(k);
  return true;
}
/** Test hook: forget all rate-limit history. */
export const resetPublicTemplateLimits = () => hits.clear();

interface LifecycleFileRow {
  cms_document_id: string | null;
  version: number;
  crm_status: string;
  content_hash: string | null;
  crm_staged_hash: string | null;
  crm_staged_at: string | null;
  crm_unstaged_at: string | null;
}

router.get("/:token", async (req: Request, res: Response): Promise<void> => {
  if (!allow(req.ip ?? "unknown")) {
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const token = parseTemplateFileToken(String(req.params.token ?? ""));
  if (!token) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    const tdb = getTenantDb(rawDb, token.tenantId);
    const lc = await tdb.get<LifecycleFileRow>(
      "SELECT cms_document_id, version, crm_status, content_hash, crm_staged_hash, crm_staged_at, crm_unstaged_at FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
      [token.lifecycleId, token.tenantId],
    );
    // The file exists from the moment publish pushes it, and stays while the template is on offer; a staged copy
    // (G2) is served while it stays staged, checked against its own hash.
    const staged = lc?.crm_staged_at != null && lc.crm_unstaged_at == null && lc.crm_staged_hash != null &&
      lc.crm_staged_hash.startsWith(token.hashPrefix);
    if (!lc?.cms_document_id || (!["approved", "published", "publish_failed"].includes(lc.crm_status) && !staged)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const expectedHash = staged ? lc.crm_staged_hash : lc.content_hash;
    if (expectedHash && !expectedHash.startsWith(token.hashPrefix)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const driver = await getStorageDriver(token.tenantId, tdb);
    const bytes = await driver.read(templateFileKey(token.tenantId, lc.cms_document_id, lc.version, token.hashPrefix));
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    if (!hash.startsWith(token.hashPrefix) || (expectedHash && hash !== expectedHash)) {
      logger.error({ tenantId: token.tenantId, lifecycleId: token.lifecycleId }, "CRM template file does not match its hash");
      res.status(500).json({ error: "integrity_check_failed" });
      return;
    }
    res
      .status(200)
      .set({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        ETag: `"${hash}"`,
        "X-Content-Type-Options": "nosniff",
      })
      .send(bytes);
  } catch (err) {
    const e = err as { code?: string; name?: string };
    if (e?.code === "ENOENT" || e?.name === "NoSuchKey") {
      res.status(404).json({ error: "not_found" });
      return;
    }
    logger.error({ err }, "CRM template file could not be served");
    res.status(500).json({ error: "server_error" });
  }
});

export default router;
