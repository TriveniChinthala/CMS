import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export interface CrmThemeInfo {
  id: string;
  name: string;
  primary: string;
  ink: string;
  onPrimary: string;
  background: string;
  accents: string[];
  claim: string | null;
  strapline: string | null;
  /** The logo file; shown from /api/public-brand/<file>. */
  logo: string;
  hero: string | null;
  /** The colours the text designer offers for this brand. */
  colors: { text: string[]; highlight: string[] };
}

/** The brand themes, and the one that fits the brand name. */
export function useCrmThemes(brand: string) {
  return useQuery({
    queryKey: ["/api/admin/crm-email-templates/themes", brand],
    queryFn: () => apiFetch<{ themes: CrmThemeInfo[]; suggested: string | null; plainColors: { text: string[]; highlight: string[] }; fontSizes: number[] }>(`/api/admin/crm-email-templates/themes?brand=${encodeURIComponent(brand)}`),
    staleTime: 5 * 60_000,
  });
}

/** Whether this tenant has any brand theme (decided by the server from its slug and name). Unknown while loading. */
export function useHasThemes(): boolean {
  return (useCrmThemes("").data?.themes.length ?? 0) > 0;
}
