// ---------------------------------------------------------------------------
// Canva Connect REST client — the endpoints "Open in Canva" and "Save to CMS"
// actually call. Roadmap #50.
//
// Split from services/canva.ts on purpose: that file owns credentials, consent
// and token lifetime; this one owns the product endpoints and assumes a bearer
// token has already been obtained for a specific user. Nothing here reads or
// writes the database, so every request/response shape below can be exercised
// against a loopback server in tests without dragging Postgres in.
//
// ---------------------------------------------------------------------------
// WHY AUTOFILL, AND NOT "create a design and put the text in it"
// ---------------------------------------------------------------------------
// The obvious reading of "Open in Canva pre-populated with the document's
// content" is: create a design, then add the claims and safety text to it as
// text elements. Canva's API cannot do that.
//
// POST /rest/v1/designs — the create-design endpoint — accepts only:
//   * type_and_asset: a design_type (preset doc/email/presentation/whiteboard,
//     or custom width/height) plus an OPTIONAL single image asset_id and title;
//   * design: copy an existing design_id;
//   * brand_template: copy a brand_template_id.
// There is no parameter anywhere on it for text content, and no separate
// "add element" or "update design content" endpoint in the Connect API.
//
// The primitive Canva provides for "make me a design containing MY data" is the
// AUTOFILL API: a Brand Template published with named autofill fields, plus
// POST /rest/v1/autofills carrying a value for each field. Field types are
// text, image (by asset_id) and chart. That is the correct — and the only —
// way to get CMS claim text into a new Canva design, so that is what
// createAutofillJob below does.
//
// The consequence is a real product constraint and is surfaced rather than
// hidden: seeding requires the tenant to have a Canva Brand Template with
// autofill fields, on a Canva plan that includes brand templates (Canva
// documents autofill as an Enterprise capability, with a limited trial for
// paid plans during development). When no template is available,
// createBlankDesign is the honest fallback — it opens a real, empty Canva
// design rather than pretending the content was carried across.
//
// ---------------------------------------------------------------------------
// WHY "SAVE TO CMS" POLLS
// ---------------------------------------------------------------------------
// Canva Connect has webhooks, but the documented event list is entirely
// collaboration-oriented (comment, design_access_requested,
// design_approval_requested, design_approval_response,
// design_approval_reviewer_invalidated, design_mention, folder_access_requested,
// share_design, share_folder, suggestion, team_invite). There is no
// design.published / design.updated / design.created and no export-completed
// event, so there is nothing to subscribe to that would tell this CMS a design
// is finished. Export is additionally an async JOB with no completion callback
// of its own. Poll-until-done is therefore the contract Canva offers, not a
// shortcut taken instead of a webhook. See migration 079 for the same note.
// ---------------------------------------------------------------------------

import { CANVA_API_BASE, CanvaApiError } from "./canva.js";
import { fetchWithRetry, formatNetworkError } from "./crmOAuth.js";
import { logger } from "../lib/logger.js";

export interface CanvaRequestContext {
  accessToken: string;
  /** Overridden only by tests pointing at a loopback server. */
  apiBase?: string;
}

interface CanvaErrorBody {
  code?: string;
  message?: string;
}

async function canvaFetch<T>(
  ctx: CanvaRequestContext,
  path: string,
  init: RequestInit & { rawBody?: Buffer } = {},
): Promise<T> {
  const base = ctx.apiBase ?? CANVA_API_BASE;
  const url = `${base}${path}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.accessToken}`,
    ...((init.headers as Record<string, string>) ?? {}),
  };

  let res: Response;
  try {
    res = await fetchWithRetry(url, { ...init, headers });
  } catch (e) {
    const msg = formatNetworkError(e, "canva_api");
    logger.warn({ err: msg, path }, "canva api request failed");
    throw new CanvaApiError(0, null, msg);
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    /* handled below */
  }

  if (!res.ok) {
    const err = (json as CanvaErrorBody | undefined) ?? {};
    // Canva returns { code, message } on errors across the Connect API.
    throw new CanvaApiError(
      res.status,
      err.code ?? null,
      err.message || `canva_http_${res.status}`,
    );
  }

  if (json === undefined) {
    throw new CanvaApiError(res.status, null, "canva_unparseable_response");
  }
  return json as T;
}

// ---------------------------------------------------------------------------
// Shared response shapes (exactly as documented)
// ---------------------------------------------------------------------------

export type CanvaJobStatus = "in_progress" | "success" | "failed";

export interface CanvaDesign {
  id: string;
  title?: string;
  urls?: { edit_url?: string; view_url?: string };
  thumbnail?: { width?: number; height?: number; url?: string };
  created_at?: number;
  updated_at?: number;
}

// ---------------------------------------------------------------------------
// Profile — GET /rest/v1/users/me and /rest/v1/users/me/profile
// ---------------------------------------------------------------------------

export interface CanvaUserIdentity {
  userId: string | null;
  displayName: string | null;
}

/**
 * Who consented. Display-only, and deliberately best-effort: a tenant whose
 * Canva app was not granted profile:read still gets a working connection, it
 * just cannot label it with an account name. Failing the whole connect flow
 * over a cosmetic field would be the wrong trade.
 */
export async function fetchUserIdentity(ctx: CanvaRequestContext): Promise<CanvaUserIdentity> {
  let userId: string | null = null;
  let displayName: string | null = null;
  try {
    const me = await canvaFetch<{ team_user?: { user_id?: string; team_id?: string } }>(
      ctx,
      "/users/me",
      { method: "GET" },
    );
    userId = me.team_user?.user_id ?? null;
  } catch (e) {
    logger.info({ err: (e as Error).message }, "canva users/me unavailable");
  }
  try {
    const profile = await canvaFetch<{ profile?: { display_name?: string } }>(
      ctx,
      "/users/me/profile",
      { method: "GET" },
    );
    displayName = profile.profile?.display_name ?? null;
  } catch (e) {
    logger.info({ err: (e as Error).message }, "canva users/me/profile unavailable");
  }
  return { userId, displayName };
}

// ---------------------------------------------------------------------------
// Brand templates — GET /rest/v1/brand-templates
// ---------------------------------------------------------------------------

export interface CanvaBrandTemplate {
  id: string;
  title?: string;
  view_url?: string;
  create_url?: string;
  thumbnail?: { width?: number; height?: number; url?: string };
  created_at?: number;
  updated_at?: number;
}

export interface ListBrandTemplatesResult {
  items: CanvaBrandTemplate[];
  continuation?: string;
}

/**
 * `dataset: "non_empty"` is the default here rather than "any" on purpose:
 * this feature can only seed a template that HAS autofill fields, so listing
 * templates without a dataset would offer the user choices that silently
 * produce an empty design.
 */
export async function listBrandTemplates(
  ctx: CanvaRequestContext,
  opts: { query?: string; limit?: number; continuation?: string; dataset?: "any" | "non_empty" } = {},
): Promise<ListBrandTemplatesResult> {
  const qs = new URLSearchParams();
  if (opts.query?.trim()) qs.set("query", opts.query.trim());
  qs.set("limit", String(Math.min(Math.max(opts.limit ?? 25, 1), 100)));
  if (opts.continuation) qs.set("continuation", opts.continuation);
  qs.set("dataset", opts.dataset ?? "non_empty");
  return canvaFetch<ListBrandTemplatesResult>(ctx, `/brand-templates?${qs.toString()}`, {
    method: "GET",
  });
}

export type CanvaDatasetFieldType = "text" | "image" | "chart";

export interface CanvaBrandTemplateDataset {
  dataset: Record<string, { type: CanvaDatasetFieldType }>;
}

/** GET /rest/v1/brand-templates/{id}/dataset — the template's autofill fields. */
export async function getBrandTemplateDataset(
  ctx: CanvaRequestContext,
  brandTemplateId: string,
): Promise<CanvaBrandTemplateDataset> {
  return canvaFetch<CanvaBrandTemplateDataset>(
    ctx,
    `/brand-templates/${encodeURIComponent(brandTemplateId)}/dataset`,
    { method: "GET" },
  );
}

// ---------------------------------------------------------------------------
// Autofill — POST /rest/v1/autofills, GET /rest/v1/autofills/{jobId}
// ---------------------------------------------------------------------------

export type CanvaAutofillValue =
  | { type: "text"; text: string }
  | { type: "image"; asset_id: string };

export interface CreateAutofillJobResponse {
  job: {
    id: string;
    status: CanvaJobStatus;
    created_at?: string;
    completed_at?: string;
    error?: CanvaErrorBody;
  };
  result?: { type?: string; design?: CanvaDesign };
}

export async function createAutofillJob(
  ctx: CanvaRequestContext,
  opts: {
    brandTemplateId: string;
    title?: string;
    data: Record<string, CanvaAutofillValue>;
  },
): Promise<CreateAutofillJobResponse> {
  return canvaFetch<CreateAutofillJobResponse>(ctx, "/autofills", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "create_from_brand_template",
      brand_template_id: opts.brandTemplateId,
      // Canva caps the title at 255 characters.
      ...(opts.title ? { title: opts.title.slice(0, 255) } : {}),
      data: opts.data,
    }),
  });
}

export interface GetAutofillJobResponse {
  job: {
    id: string;
    status: CanvaJobStatus;
    result?: { type?: string; design?: CanvaDesign };
    error?: CanvaErrorBody;
  };
}

export async function getAutofillJob(
  ctx: CanvaRequestContext,
  jobId: string,
): Promise<GetAutofillJobResponse> {
  return canvaFetch<GetAutofillJobResponse>(
    ctx,
    `/autofills/${encodeURIComponent(jobId)}`,
    { method: "GET" },
  );
}

// ---------------------------------------------------------------------------
// Designs — POST /rest/v1/designs (the no-brand-template fallback)
// ---------------------------------------------------------------------------

export interface CreateDesignResponse {
  design: CanvaDesign;
}

/**
 * An empty design of a preset type. Used only when the tenant has no usable
 * brand template: it opens Canva with a blank canvas and the document's title,
 * and the caller tells the user plainly that content was not carried across.
 * It is NOT a pretend-success path — see the module header.
 */
export async function createBlankDesign(
  ctx: CanvaRequestContext,
  opts: { designType?: "doc" | "email" | "presentation" | "whiteboard"; title?: string } = {},
): Promise<CreateDesignResponse> {
  return canvaFetch<CreateDesignResponse>(ctx, "/designs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      // `type_and_asset` is the documented default, but it is sent explicitly:
      // the other two variants (`design`, `brand_template`) are discriminated
      // on this field, and relying on a default to pick between them is the
      // kind of thing that breaks quietly when the default changes.
      type: "type_and_asset",
      design_type: { type: "preset", name: opts.designType ?? "presentation" },
      ...(opts.title ? { title: opts.title.slice(0, 255) } : {}),
    }),
  });
}

// ---------------------------------------------------------------------------
// Exports — POST /rest/v1/exports, GET /rest/v1/exports/{exportId}
// ---------------------------------------------------------------------------

export type CanvaExportFormatType = "pdf" | "png" | "jpg" | "pptx";

export interface CanvaExportJob {
  id: string;
  status: CanvaJobStatus;
  /** Present on success. Canva documents these as valid for 24 hours. */
  urls?: string[];
  error?: CanvaErrorBody;
}

export interface ExportJobResponse {
  job: CanvaExportJob;
}

/**
 * Build the `format` object for a given type, filling in the options Canva
 * REQUIRES rather than leaving the caller to discover them from a 400:
 * jpg's `quality` is mandatory, the others have usable defaults.
 */
export function buildExportFormat(type: CanvaExportFormatType): Record<string, unknown> {
  switch (type) {
    case "pdf":
      // 'pro' export quality needs a paid plan; 'regular' always works.
      return { type: "pdf", export_quality: "regular" };
    case "jpg":
      return { type: "jpg", quality: 90 };
    case "png":
      return { type: "png", lossless: true };
    case "pptx":
      return { type: "pptx" };
  }
}

export async function createExportJob(
  ctx: CanvaRequestContext,
  opts: { designId: string; format: CanvaExportFormatType },
): Promise<ExportJobResponse> {
  return canvaFetch<ExportJobResponse>(ctx, "/exports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      design_id: opts.designId,
      format: buildExportFormat(opts.format),
    }),
  });
}

export async function getExportJob(
  ctx: CanvaRequestContext,
  jobId: string,
): Promise<ExportJobResponse> {
  return canvaFetch<ExportJobResponse>(
    ctx,
    `/exports/${encodeURIComponent(jobId)}`,
    { method: "GET" },
  );
}

/**
 * Download a completed export.
 *
 * Canva serves these from its own CDN on a signed, 24-hour URL, so this is a
 * plain authenticated-by-the-URL GET with NO Authorization header — sending the
 * bearer token to a third-party CDN host would leak it. `maxBytes` bounds what
 * a remote host can make this process buffer.
 */
export async function downloadExport(
  url: string,
  opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;
  let res: Response;
  try {
    res = await fetchWithRetry(url, { method: "GET" });
  } catch (e) {
    throw new CanvaApiError(0, null, formatNetworkError(e, "canva_export_download"));
  }
  if (!res.ok) {
    throw new CanvaApiError(res.status, null, `canva_export_download_http_${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new CanvaApiError(0, "file_too_big", "canva_export_too_large");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new CanvaApiError(0, "file_too_big", "canva_export_too_large");
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Asset uploads — POST /rest/v1/asset-uploads
// ---------------------------------------------------------------------------

export interface AssetUploadJobResponse {
  job: {
    id: string;
    status: CanvaJobStatus;
    asset?: { id: string; name?: string; type?: string };
    error?: CanvaErrorBody;
  };
}

/**
 * Push a CMS image into the user's Canva account so an autofill `image` field
 * can reference it by asset_id — Canva's autofill takes ids, not URLs, so
 * there is no way to hand it a CMS asset directly.
 *
 * Metadata travels in the `Asset-Upload-Metadata` header as base64, and Canva
 * caps the decoded name at 50 characters.
 */
export async function uploadAsset(
  ctx: CanvaRequestContext,
  opts: { name: string; bytes: Buffer },
): Promise<AssetUploadJobResponse> {
  const name = opts.name.slice(0, 50);
  return canvaFetch<AssetUploadJobResponse>(ctx, "/asset-uploads", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Asset-Upload-Metadata": JSON.stringify({
        name_base64: Buffer.from(name, "utf8").toString("base64"),
      }),
    },
    body: new Uint8Array(opts.bytes),
  });
}

export async function getAssetUploadJob(
  ctx: CanvaRequestContext,
  jobId: string,
): Promise<AssetUploadJobResponse> {
  return canvaFetch<AssetUploadJobResponse>(
    ctx,
    `/asset-uploads/${encodeURIComponent(jobId)}`,
    { method: "GET" },
  );
}
