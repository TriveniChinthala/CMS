import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export interface SalesforceCrmStatus {
  connected: boolean;
  email_connected?: boolean;
  global_connected?: boolean;
  label: "connected" | "not_connected";
  ready?: boolean;
  configured?: boolean;
  complete?: boolean;
  enabled?: boolean;
  api_url?: string;
  payload_profile?: "clm_presentation_v1" | "cms_content_push_v1";
}

export const SALESFORCE_CRM_QUERY_KEY = ["distribution", "crm"] as const;

export function isSalesforceConnected(crm: SalesforceCrmStatus | undefined): boolean {
  return crm?.connected === true;
}

export function isGlobalCrmConnected(crm: SalesforceCrmStatus | undefined): boolean {
  return crm?.global_connected === true || crm?.connected === true || crm?.email_connected === true;
}

export function hasSalesforceStatus(crm: SalesforceCrmStatus | undefined): crm is SalesforceCrmStatus {
  return typeof crm?.connected === "boolean";
}

export function useSalesforceConnection(enabled: boolean) {
  return useQuery({
    queryKey: SALESFORCE_CRM_QUERY_KEY,
    queryFn: () => apiFetch<SalesforceCrmStatus>("/api/distribution/crm"),
    enabled,
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });
}
