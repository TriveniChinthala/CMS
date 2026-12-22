// Step 16: tenant branding admin endpoints.
//   GET  /api/admin/tenants/branding    — read current tenant branding
//   POST /api/admin/tenants/branding    — multipart: logo + fields
// Both gated by requireTenantAdmin (mounted at admin/index.ts).

import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { db } from "../../db/pg/index";
import {
  BRANDING_UPLOAD_DIR,
  getTenantBranding,
  updateTenantBranding,
} from "../../services/branding";

const router: IRouter = Router();

const MAX_LOGO_BYTES = 2 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
});

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_EXTS = new Set(["png", "jpg", "jpeg", "svg"]);
// Map declared extension to acceptable magic-byte sniffs (svg sniffs as null/xml).
const EXT_TO_SNIFF: Record<string, Set<string | null>> = {
  png: new Set(["png"]),
  jpg: new Set(["jpg"]),
  jpeg: new Set(["jpg"]),
  svg: new Set([null, "xml"]),
};

function sanitizeText(v: unknown, max = 120): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  return s.slice(0, max);
}

function sanitizeHex(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return HEX_RE.test(s) ? s : undefined;
}

router.get("/", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const row = await getTenantBranding(db, tenantId);
  if (!row) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }
  res.json({
    tenant_id: row.id,
    tenant_name: row.name,
    tenant_slug: row.slug,
    logo_path: row.logo_path,
    logo_display_name: row.logo_display_name,
    tagline: row.tagline,
    primary_color: row.primary_color,
    secondary_color: row.secondary_color,
  });
});

router.post(
  "/",
  upload.single("logo"),
  async (req: Request, res: Response) => {
    const tenantId = req.tenantId!;
    const body = (req.body ?? {}) as Record<string, unknown>;

    const display_name = sanitizeText(body.display_name, 80);
    const tagline = sanitizeText(body.tagline, 160);
    const primary = sanitizeHex(body.primary_color);
    const secondary = sanitizeHex(body.secondary_color);

    if (primary === undefined && typeof body.primary_color === "string") {
      res.status(400).json({ error: "invalid_primary_color" });
      return;
    }
    if (secondary === undefined && typeof body.secondary_color === "string") {
      res.status(400).json({ error: "invalid_secondary_color" });
      return;
    }

    let newLogoPath: string | undefined;
    if (req.file) {
      const buf = req.file.buffer;
      const sniffed = await fileTypeFromBuffer(buf);
      const sniffExt = sniffed?.ext ?? null;
      const declaredExt = (path.extname(req.file.originalname || "").slice(1) || "").toLowerCase();
      const ext = declaredExt === "jpeg" ? "jpg" : declaredExt;
      if (!ALLOWED_EXTS.has(ext)) {
        res.status(415).json({ error: "unsupported_logo_format" });
        return;
      }
      const allowed = EXT_TO_SNIFF[ext] ?? new Set();
      if (!allowed.has(sniffExt)) {
        res.status(415).json({ error: "logo_magic_byte_mismatch", declared: ext, detected: sniffExt });
        return;
      }
      fs.mkdirSync(BRANDING_UPLOAD_DIR, { recursive: true });
      // Strip any previous tenant-N-logo* files to avoid stale extensions / orphans.
      for (const f of fs.readdirSync(BRANDING_UPLOAD_DIR)) {
        if (f.startsWith(`${tenantId}-logo`)) {
          try { fs.unlinkSync(path.join(BRANDING_UPLOAD_DIR, f)); } catch { /* ignore */ }
        }
      }
      // Timestamp suffix makes each upload a fresh URL so browser caches
      // (and our own Cache-Control max-age) can't serve a stale logo.
      const filename = `${tenantId}-logo-${Date.now()}.${ext}`;
      fs.writeFileSync(path.join(BRANDING_UPLOAD_DIR, filename), buf);
      newLogoPath = filename;
    }

    await updateTenantBranding(db, tenantId, {
      logo_path: newLogoPath,
      logo_display_name: display_name ?? undefined,
      primary_color: primary,
      secondary_color: secondary,
      tagline: tagline ?? undefined,
    });

    const updated = await getTenantBranding(db, tenantId);
    res.json({
      tenant_id: updated!.id,
      tenant_name: updated!.name,
      tenant_slug: updated!.slug,
      logo_path: updated!.logo_path,
      logo_display_name: updated!.logo_display_name,
      tagline: updated!.tagline,
      primary_color: updated!.primary_color,
      secondary_color: updated!.secondary_color,
    });
  },
);

// Error handler for multer 413 / 415 surfacing.
router.use((err: Error & { code?: string }, _req: Request, res: Response, _next: () => void) => {
  if (err?.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: "logo_too_large", max_bytes: MAX_LOGO_BYTES });
    return;
  }
  res.status(500).json({ error: "server_error", message: err.message });
});

export default router;
