import { useQuery } from "@tanstack/react-query";
import { APP_VERSION } from "@/lib/brand";
import { fetchPublicAppVersion } from "@/lib/platform";
import { cn } from "@/lib/utils";

interface AppVersionLabelProps {
  className?: string;
  /** When true, show a quiet "Version" prefix. */
  withLabel?: boolean;
  /** Login page only: the organisation slug, when known, so the label matches
   *  what that organisation's sidebar shows after sign-in (tracker L2). */
  tenantSlug?: string;
}

/**
 * Live platform/tenant app version — every version label in the UI renders
 * this, so they all read GET /api/app-version (falls back to the build's own
 * version from brand.ts only if that request fails).
 */
export function AppVersionLabel({ className, withLabel = false, tenantSlug }: AppVersionLabelProps) {
  const slug = tenantSlug?.trim().toLowerCase() || null;
  const { data } = useQuery({
    queryKey: ["app-version", slug],
    queryFn: () => fetchPublicAppVersion(slug),
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const version = data?.display_label ?? APP_VERSION;
  if (!version) return null;

  return (
    <span
      className={cn(
        "text-[10px] text-muted-foreground/70 tracking-wide tabular-nums",
        className,
      )}
      data-testid="text-app-version"
      title="Application version"
    >
      {withLabel ? `Version ${version}` : version}
    </span>
  );
}

export default AppVersionLabel;
