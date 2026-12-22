// Client-side checks for "Upload multiple documents" (CMS-250). Pure — no React,
// no path aliases — so backend/tests/uploadValidation.test.ts can import it.
// Nothing here is a security boundary: the server re-checks every file's
// extension, real bytes, size and malware scan. These checks only stop a user
// waiting on an upload that is bound to fail, and say why, per file.

/** Veeva's per-batch ceiling; a larger drop must be split into batches. */
export const MAX_FILES_PER_BATCH = 100;

/** Total size of one batch. Each file is also held to the tenant's per-file limit. */
export const MAX_BATCH_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Mirrors backend services/assetStorage.ts ALLOWED_EXTENSIONS (the server
 * re-checks every file, and sniffs its bytes; this list only saves the user a
 * doomed upload).
 */
export const ALLOWED_EXTENSIONS = new Set([
  "pdf", "png", "jpg", "jpeg", "gif", "webp",
  "pptx", "ppt", "docx", "doc", "xlsx", "xls",
  "mp4", "webm", "mov", "mp3", "aac", "wav", "ogg",
  "indd", "idml", "ai", "psd", "eps", "afdesign", "afpub",
  "zip", "txt", "csv", "json",
  "svg", // CMS-248 — download-only, served sandboxed (backend lib/svgSandbox.ts)
]);

/**
 * MIME types a browser may report for each extension. A file whose reported type
 * contradicts its extension (a .pdf the OS calls image/png) is rejected before
 * upload. Browsers report nothing — or application/octet-stream — for formats
 * they don't know (indd, afdesign…); those pass, and the server still checks the
 * real bytes. Several entries list variants different operating systems use.
 */
export const EXPECTED_MIME: Record<string, string[]> = {
  pdf: ["application/pdf"],
  png: ["image/png"],
  jpg: ["image/jpeg", "image/pjpeg"],
  jpeg: ["image/jpeg", "image/pjpeg"],
  gif: ["image/gif"],
  webp: ["image/webp"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ppt: ["application/vnd.ms-powerpoint"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  doc: ["application/msword"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  xls: ["application/vnd.ms-excel"],
  mp4: ["video/mp4"],
  webm: ["video/webm", "audio/webm"],
  mov: ["video/quicktime"],
  mp3: ["audio/mpeg", "audio/mp3"],
  aac: ["audio/aac", "audio/x-aac", "audio/vnd.dlna.adts"],
  wav: ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"],
  ogg: ["audio/ogg", "video/ogg", "application/ogg"],
  indd: ["application/x-indesign"],
  idml: ["application/vnd.adobe.indesign-idml-package", "application/zip"],
  ai: ["application/postscript", "application/illustrator", "application/pdf"],
  psd: ["image/vnd.adobe.photoshop", "application/x-photoshop", "image/x-photoshop", "application/photoshop"],
  eps: ["application/postscript", "application/eps", "image/x-eps", "image/eps"],
  zip: ["application/zip", "application/x-zip-compressed"],
  txt: ["text/plain"],
  csv: ["text/csv", "application/vnd.ms-excel", "text/plain"],
  json: ["application/json", "text/plain"],
  svg: ["image/svg+xml"],
};

export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Number((bytes / (1024 * 1024 * 1024)).toFixed(2))} GB`;
}

export interface FileLike { name: string; type: string; size: number }

/** Why this one file cannot be uploaded (extension, MIME type, empty, too big), or null. */
export function fileProblem(file: FileLike, maxFileBytes: number, maxFileMb: number): string | null {
  const ext = extOf(file.name);
  if (!ALLOWED_EXTENSIONS.has(ext)) return `.${ext || "?"} files are not accepted.`;
  const mime = file.type.toLowerCase();
  if (mime && mime !== "application/octet-stream" && !(EXPECTED_MIME[ext] ?? []).includes(mime)) {
    return `File type ${mime} does not match its .${ext} extension.`;
  }
  if (file.size === 0) return "The file is empty.";
  if (file.size > maxFileBytes) return `${fmtSize(file.size)} is over your organisation's ${maxFileMb} MB limit.`;
  return null;
}

export interface BatchPlan<F> {
  /** Files to add to the batch: valid (problem null) or kept with their own error. */
  added: Array<{ file: F; problem: string | null }>;
  /** Exact repeats of a file already in the batch — not added. */
  duplicates: F[];
  /** Valid files beyond the MAX_FILES_PER_BATCH cap — not added. */
  overflow: number;
}

/**
 * Decide what happens to newly dropped files, given the batch so far. Every
 * file with a problem of its own is kept (so its error shows on its own row and
 * nothing about it is silently lost); exact repeats and files past the count cap
 * are batch-level and left out.
 */
export function planBatchAdd<F extends FileLike>(
  incoming: F[],
  existing: Array<{ file: FileLike; valid: boolean }>,
  limits: { maxFileBytes: number; maxFileMb: number },
): BatchPlan<F> {
  const plan: BatchPlan<F> = { added: [], duplicates: [], overflow: 0 };
  const seen = existing.map((e) => e.file);
  let room = MAX_FILES_PER_BATCH - existing.filter((e) => e.valid).length;
  let batchBytes = existing.reduce((n, e) => (e.valid ? n + e.file.size : n), 0);
  for (const f of incoming) {
    if (seen.some((s) => s.name === f.name && s.size === f.size)) {
      plan.duplicates.push(f);
      continue;
    }
    seen.push(f);
    let problem = fileProblem(f, limits.maxFileBytes, limits.maxFileMb);
    if (!problem && batchBytes + f.size > MAX_BATCH_BYTES) {
      problem = `Adding this file would take the batch over ${fmtSize(MAX_BATCH_BYTES)} — upload it in another batch.`;
    }
    if (!problem && room <= 0) { plan.overflow++; continue; }
    if (!problem) { room--; batchBytes += f.size; }
    plan.added.push({ file: f, problem });
  }
  return plan;
}

// ---- CMS-251: upload progress -------------------------------------------

/** Upload speed for the per-file progress line: "850 KB/s", "1.4 MB/s". */
export function fmtSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  if (bytesPerSecond < 1024 * 1024) return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

/**
 * Why an upload failed, in words a user can act on. `status` 0 is a request
 * that never got an answer. The server's 413 and 415 replies already carry a
 * readable message (the tenant's size limit, the unsupported type); a 413 from
 * the proxy in front of it has no JSON body, so it gets one here.
 */
export function uploadFailureReason(status: number, body: unknown): string {
  const b = (body && typeof body === "object" ? body : {}) as { error?: unknown; message?: unknown };
  const server = typeof b.message === "string" ? b.message : typeof b.error === "string" ? b.error : null;
  if (status === 0) return "Network error: the upload was interrupted. Check your connection and retry.";
  if (status === 413) return server && server.includes(" ") ? server : "File too large: it is over the upload limit.";
  if (status === 415) return server ?? "Unsupported file type.";
  const known: Record<string, string> = {
    forbidden: "You do not have permission to add files to this document.",
    document_locked: "The document is locked, so its file cannot be changed.",
    no_write_permission_on_current_stage: "You cannot add files at the document's current stage.",
    assets_locked_after_review: "The document's files are locked after review.",
    one_asset_limit: "This document type allows only one file.",
  };
  if (server && known[server]) return known[server];
  return server ?? `Upload failed (HTTP ${status}).`;
}
