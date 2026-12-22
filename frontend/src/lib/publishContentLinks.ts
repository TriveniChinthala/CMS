/**
 * CRM publishing is part of Publish Content: its CRM tabs (?tab=clm | email; ?tab=crm opens the first CRM tab the
 * user may use). The old /app/distribution and /app/crm-publishing addresses redirect here (App.tsx).
 */
export const PUBLISH_CONTENT_PATH = "/app/publishing/queue";

export function crmPublishLink(tab: "clm" | "email" | "crm", params: Record<string, string | number> = {}): string {
  const q = new URLSearchParams({ tab });
  for (const [k, v] of Object.entries(params)) q.set(k, String(v));
  return `${PUBLISH_CONTENT_PATH}?${q.toString()}`;
}
