export interface DamAsset {
  id: number;
  document_id: number | null;
  document_number: string | null;
  file_name: string;
  mime_type: string;
  file_path: string;
  file_size: number;
  asset_type: string | null;
  asset_status: string | null;
  format: string | null;
  width_px: number | null;
  height_px: number | null;
  duration_seconds: number | null;
  orientation: string | null;
  expiry_date: string | null;
  uploaded_at: string;
  uploaded_by_name: string | null;
  brand_id: number | null;
  brand_name: string | null;
  therapy_area_id: number | null;
  tags: string[];
  ai_tags: string[];
  dominant_colors: string[];
  description: string | null;
  alt_text: string | null;
  download_count: number;
  usage_count: number;
  rights_status: string;
}

export interface DamAssetDetail extends DamAsset {
  approved_countries: string[];
  approved_channels: string[];
  approved_audiences: string[];
  regulatory_classification: string | null;
  fair_balance_status: string | null;
  pi_version_referenced: string | null;
  approval_code: string | null;
  approved_at: string | null;
  withdrawn_at: string | null;
  withdrawal_reason: string | null;
  resolution_dpi: number | null;
  color_space: string | null;
  has_transparency: boolean;
  ai_description: string | null;
  extracted_metadata: Record<string, unknown>;
}

export interface FacetBucket {
  value: string;
  label?: string;
  count: number;
}

export interface DamFacets {
  asset_type: FacetBucket[];
  status: FacetBucket[];
  brand: FacetBucket[];
  therapy: FacetBucket[];
  country: FacetBucket[];
  channel: FacetBucket[];
  format: FacetBucket[];
  rights_status: FacetBucket[];
  color: FacetBucket[];
}

export interface DamSearchResponse {
  assets: DamAsset[];
  facets: DamFacets;
  total: number;
  page: number;
  page_size: number;
}

/** image = a Sharp-derived still, video = an H.264 rung, poster = a frame grab. */
export type RenditionType = "image" | "video" | "poster";

export interface DamRendition {
  id: number;
  profile_code: string;
  profile_name: string;
  rendition_type: RenditionType;
  file_name: string;
  file_size: number;
  width_px: number | null;
  height_px: number | null;
  format: string;
  resolution_dpi: number | null;
  /** Video rungs only. */
  duration_seconds: number | null;
  bitrate_kbps: number | null;
  download_url: string;
  /** Range-capable URL — present only for `rendition_type: "video"`. */
  stream_url: string | null;
}

export type ExportJobStatus = "pending" | "processing" | "complete" | "failed";

export interface ExportJob {
  job_id: number;
  export_type: "zip" | "print_ready";
  status: ExportJobStatus;
  total_items: number;
  processed_items: number;
  output_file_name: string | null;
  output_file_size: number | null;
  mime_type: string | null;
  note: string | null;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
  expires_at: string | null;
  download_url: string | null;
}

export function isExportExpired(job: Pick<ExportJob, "expires_at">): boolean {
  return job.expires_at != null && new Date(job.expires_at).getTime() <= Date.now();
}

/** "1:04" / "1:02:03" — durations in the DAM are whole seconds. */
export function humanDuration(totalSeconds: number | null): string {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return "—";
  const seconds = Math.round(totalSeconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

export const ASSET_STATUS_STYLE: Record<string, string> = {
  active: "bg-emerald-100 text-emerald-800 border-emerald-200",
  approved: "bg-emerald-100 text-emerald-800 border-emerald-200",
  draft: "bg-muted text-muted-foreground",
  expiring: "bg-amber-100 text-amber-800 border-amber-200",
  expired: "bg-red-100 text-red-800 border-red-200",
  withdrawn: "bg-red-100 text-red-800 border-red-200",
  archived: "bg-muted text-muted-foreground",
};

export const RIGHTS_STYLE: Record<string, string> = {
  clear: "bg-emerald-100 text-emerald-800 border-emerald-200",
  expiring: "bg-amber-100 text-amber-800 border-amber-200",
  restricted: "bg-red-100 text-red-800 border-red-200",
};

export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function assetThumbUrl(asset: Pick<DamAsset, "id" | "mime_type">): string | null {
  if (asset.mime_type.startsWith("image/")) return `/api/assets/${asset.id}/file?thumb=1`;
  return null;
}
