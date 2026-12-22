export type DistStatus = "not_sent" | "sent" | "failed";
export type DistFilter = "all" | DistStatus;

export const TRAINING_TYPE_OPTIONS = [
  "Medical",
  "Compliance and Policy",
  "Company Communication",
  "References",
] as const;

export interface DistListItem {
  id: number;
  document_number: string;
  title: string;
  content_type: string;
  document_type_label: string | null;
  brand_name: string | null;
  product_id?: number | null;
  product_name?: string | null;
  approval_code: string | null;
  approved_at: string;
  expires_at: string | null;
  current_stage_name: string;
  distribution_status: DistStatus;
  last_sent_at: string | null;
  is_training?: boolean | number;
  training_type?: string | null;
}

export interface DistHistoryRow {
  id: number;
  initiated_at: string;
  initiated_by_name: string | null;
  is_resend: number;
  http_status: number | null;
  status: "success" | "failed";
  error: string | null;
  salesforce_id: string | null;
  document_url?: string | null;
}

export interface DistDetail {
  document: {
    id: number;
    document_number: string;
    title: string;
    content_type: string;
    document_type_label: string | null;
    brand: string | null;
    countries: string[];
    languages: string[];
    approval_code: string | null;
    approved_at: string | null;
    expires_at: string | null;
    current_stage: string;
    is_training?: boolean | number;
    training_type?: string | null;
    current_version_id?: number | null;
  };
  asset: {
    id: number;
    file_name: string;
    mime_type: string;
    file_size: number;
    version: string;
    storage_provider: string;
    file_kind: string;
  } | null;
  distribution_status: DistStatus;
  last_sent_at: string | null;
  history: DistHistoryRow[];
  crm: {
    connected?: boolean;
    label?: "connected" | "not_connected";
    configured: boolean;
    complete: boolean;
    enabled: boolean;
    ready: boolean;
    api_url?: string;
    payload_profile?: "clm_presentation_v1" | "cms_content_push_v1";
  };
  send_blockers: string[];
  already_distributed?: boolean;
  salesforce_id?: string | null;
  last_send?: {
    initiated_at: string | null;
    salesforce_id: string | null;
    is_training: boolean;
    training_type: string | null;
  } | null;
}

export const DIST_STATUS_META: Record<DistStatus, { label: string; tone: "neutral" | "success" | "danger"; hint: string }> = {
  not_sent: { label: "Not sent", tone: "neutral", hint: "Approved, waiting to be published to the CRM" },
  sent: { label: "Sent", tone: "success", hint: "Published to Salesforce CRM" },
  failed: { label: "Failed", tone: "danger", hint: "The last attempt to publish failed" },
};
