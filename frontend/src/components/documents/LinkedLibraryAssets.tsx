import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Clock, Download, Images, X } from "lucide-react";
import { apiDelete, apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";

interface LibraryAsset {
  usage_id: number;
  usage_type: string;
  asset_id: number;
  file_name: string;
  mime_type: string;
  file_size: number;
  asset_type: string | null;
  asset_status: string | null;
  width_px: number | null;
  height_px: number | null;
  expiry_date: string | null;
  rights_restricted: boolean;
  rights_expiring: boolean;
}

interface Rendition {
  id: number;
  profile_code: string;
  profile_name: string;
  width_px: number | null;
  height_px: number | null;
  format: string;
  file_size: number;
}

function RenditionMenu({ assetId }: { assetId: number }) {
  const renditions = useQuery({
    queryKey: ["dam-asset", assetId, "renditions"],
    queryFn: () => apiFetch<{ renditions: Rendition[] }>(`/api/dam/assets/${assetId}/renditions`),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline">
          <Download className="h-3.5 w-3.5 mr-1.5" /> Download
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem asChild>
          <a href={`/api/dam/assets/${assetId}/download`}>Original</a>
        </DropdownMenuItem>
        {renditions.data?.renditions.map((r) => (
          <DropdownMenuItem key={r.id} asChild>
            <a href={`/api/dam/assets/${assetId}/download?rendition=${r.profile_code}`}>
              {r.profile_name}
              <span className="ml-2 text-xs text-muted-foreground">
                {r.width_px && r.height_px ? `${r.width_px}×${r.height_px}` : r.format.toUpperCase()}
              </span>
            </a>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Library assets attached to this document through asset_usage — separate from
 * the document's own uploaded asset, which the list above owns.
 */
export function LinkedLibraryAssets({
  documentId,
  canEdit,
}: {
  documentId: number;
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const linked = useQuery({
    queryKey: ["document", documentId, "library-assets"],
    queryFn: () => apiFetch<{ assets: LibraryAsset[] }>(`/api/dam/documents/${documentId}/library-assets`),
  });

  const unlink = useMutation({
    mutationFn: (assetId: number) => apiDelete(`/api/dam/assets/${assetId}/usage/${documentId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["document", documentId, "library-assets"] });
      toast({ title: "Library asset unlinked" });
    },
  });

  const assets = linked.data?.assets ?? [];
  if (assets.length === 0) return null;

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium flex items-center gap-1.5">
        <Images className="h-4 w-4" /> Library assets ({assets.length})
      </h3>
      <ul className="divide-y border rounded-md">
        {assets.map((a) => (
          <li key={a.usage_id} className="flex items-center gap-3 p-2.5">
            <div className="h-12 w-12 shrink-0 rounded border bg-muted/40 overflow-hidden flex items-center justify-center">
              {a.mime_type?.startsWith("image/") ? (
                <img src={`/api/assets/${a.asset_id}/file?thumb=1`} alt="" className="h-full w-full object-contain bg-white" />
              ) : (
                <Images className="h-5 w-5 text-muted-foreground" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium truncate">{a.file_name}</div>
              <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                <Badge variant="outline" className="text-[10px]">{a.asset_status}</Badge>
                {a.asset_type && <Badge variant="secondary" className="text-[10px]">{a.asset_type}</Badge>}
                {a.rights_restricted && (
                  <Badge variant="outline" className="text-[10px] bg-red-100 text-red-800 border-red-200">
                    <AlertTriangle className="h-2.5 w-2.5 mr-1" /> rights restricted
                  </Badge>
                )}
                {!a.rights_restricted && a.rights_expiring && (
                  <Badge variant="outline" className="text-[10px] bg-amber-100 text-amber-800 border-amber-200">
                    <Clock className="h-2.5 w-2.5 mr-1" /> licence expiring
                  </Badge>
                )}
                {a.expiry_date && (
                  <span className="text-[10px] text-muted-foreground">expires {a.expiry_date}</span>
                )}
              </div>
            </div>
            <RenditionMenu assetId={a.asset_id} />
            {canEdit && (
              <Button size="icon" variant="ghost" onClick={() => unlink.mutate(a.asset_id)} aria-label="Unlink asset">
                <X className="h-4 w-4" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
