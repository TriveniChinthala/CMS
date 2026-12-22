import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Share2, Sparkles, X } from "lucide-react";
import { apiFetch, apiDelete, apiPatch, apiPost } from "@/lib/api";
import { ShareDialog } from "./ShareDialog";
import { CaptionsTab, VideoTab, useCaptions, useRenditions } from "./VideoTab";
import { DistributionTab } from "./DistributionTab";
import { ChainOfCustody } from "@/components/ChainOfCustody";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/hooks/use-toast";
import {
  ASSET_STATUS_STYLE, RIGHTS_STYLE, humanBytes, humanDuration, assetThumbUrl,
  type DamAssetDetail,
} from "./types";

interface SimilarRow {
  asset_id: number;
  file_name: string;
  similarity: number;
}
interface UsageRow {
  id: number;
  document_number: string;
  title: string;
  usage_type: string | null;
}
interface RightsRow {
  source_type: string;
  source_name: string | null;
  source_reference: string | null;
  license_type: string | null;
  license_start_date: string | null;
  license_expiry_date: string | null;
  license_cost: string | null;
  license_currency: string | null;
  geographic_restrictions: string[];
  channel_restrictions: string[];
  duration_restriction: string | null;
  exclusivity: string | null;
  max_uses: number | null;
  usage_notes: string | null;
  model_release_status: string;
  model_name: string | null;
  model_release_expiry: string | null;
  patient_consent_status: string;
  patient_consent_scope: string | null;
  patient_consent_expiry: string | null;
  consent_withdrawal_date: string | null;
  third_party_ip_present: boolean;
  third_party_ip_details: string | null;
  ip_clearance_status: string;
  credit_required: boolean;
  credit_text: string | null;
  is_active: boolean;
}

function daysUntil(date: string | null): number | null {
  if (!date) return null;
  return Math.ceil((new Date(date).getTime() - Date.now()) / 86_400_000);
}

const STATUS_ACTION_LABEL: Record<string, string> = {
  in_review: "Send for review",
  approved: "Approve",
  active: "Mark active",
  draft: "Back to draft",
  withdrawn: "Withdraw",
  archived: "Archive",
};

/**
 * Approval buttons (migration 167). The server decides which moves this user may make
 * (dam.approve_asset, self-approval, malware scan); the buttons only mirror that answer.
 * Approving also publishes the CDN URLs, withdrawing recalls them and the email copies.
 */
function StatusControls({ assetId }: { assetId: number }) {
  const qc = useQueryClient();
  const [withdrawReason, setWithdrawReason] = useState<string | null>(null);
  const options = useQuery({
    queryKey: ["dam-asset", assetId, "status-options"],
    queryFn: () => apiFetch<{ current: string; allowed: string[] }>(`/api/dam/assets/${assetId}/status-options`),
  });
  const change = useMutation({
    mutationFn: (p: { status: string; reason?: string }) => apiPost(`/api/dam/assets/${assetId}/status`, p),
    onSuccess: (_d, p) => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId] });
      void qc.invalidateQueries({ queryKey: ["dam-search"] });
      setWithdrawReason(null);
      toast({ title: `Asset ${p.status === "in_review" ? "sent for review" : p.status}` });
    },
    onError: (e: Error) => toast({ title: "Status change refused", description: e.message, variant: "destructive" }),
  });
  const allowed = options.data?.allowed ?? [];
  if (allowed.length === 0) return null;
  return (
    <div className="border-b px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap gap-1.5">
        {allowed.map((s) => (
          <Button
            key={s}
            size="sm"
            variant={s === "approved" || s === "active" ? "default" : s === "withdrawn" ? "destructive" : "outline"}
            className="h-7 text-xs"
            disabled={change.isPending}
            onClick={() => (s === "withdrawn" ? setWithdrawReason((r) => (r === null ? "" : r)) : change.mutate({ status: s }))}
          >
            {STATUS_ACTION_LABEL[s] ?? s}
          </Button>
        ))}
      </div>
      {withdrawReason !== null && (
        <div className="flex gap-1.5">
          <Input
            className="h-7 text-xs"
            placeholder="Why is it withdrawn? (required)"
            value={withdrawReason}
            onChange={(e) => setWithdrawReason(e.target.value)}
          />
          <Button
            size="sm"
            variant="destructive"
            className="h-7 text-xs"
            disabled={!withdrawReason.trim() || change.isPending}
            onClick={() => change.mutate({ status: "withdrawn", reason: withdrawReason.trim() })}
          >
            Confirm
          </Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setWithdrawReason(null)}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  if (value == null || value === "") return null;
  return (
    <div className="flex justify-between gap-3 py-1 text-sm border-b border-border/50 last:border-0">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="text-right break-words">{value}</span>
    </div>
  );
}

export function AssetDetailPanel({
  assetId,
  onClose,
}: {
  assetId: number;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<{ description: string; alt_text: string; tags: string } | null>(null);
  const [sharing, setSharing] = useState(false);

  const detail = useQuery({
    queryKey: ["dam-asset", assetId],
    queryFn: () => apiFetch<{ asset: DamAssetDetail; legal_hold: boolean }>(`/api/dam/assets/${assetId}`),
  });
  // Shared with the Video tab so a background transcode is polled once, not twice.
  const renditions = useRenditions(assetId);
  const usage = useQuery({
    queryKey: ["dam-asset", assetId, "usage"],
    queryFn: () => apiFetch<{ usage: UsageRow[] }>(`/api/dam/assets/${assetId}/usage`),
  });
  const similar = useQuery({
    queryKey: ["dam-asset", assetId, "similar"],
    queryFn: () => apiFetch<{ similar: SimilarRow[] }>(`/api/dam/assets/${assetId}/similar?threshold=0.7&limit=10`),
  });
  const rights = useQuery({
    queryKey: ["dam-asset", assetId, "rights"],
    queryFn: () => apiFetch<{ rights: RightsRow | null }>(`/api/dam/assets/${assetId}/rights`),
  });
  const collections = useQuery({
    queryKey: ["dam-asset", assetId, "collections"],
    queryFn: () => apiFetch<{ collections: Array<{ id: number; name: string }> }>(`/api/dam/assets/${assetId}/collections`),
  });
  const allCollections = useQuery({
    queryKey: ["dam-collections"],
    queryFn: () => apiFetch<{ collections: Array<{ id: number; name: string; collection_type: string }> }>("/api/dam/collections"),
  });

  const addToCollection = useMutation({
    mutationFn: (collectionId: number) =>
      apiPost(`/api/dam/collections/${collectionId}/assets`, { asset_ids: [assetId] }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "collections"] });
      toast({ title: "Added to collection" });
    },
  });
  const removeFromCollection = useMutation({
    mutationFn: (collectionId: number) => apiDelete(`/api/dam/collections/${collectionId}/assets/${assetId}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "collections"] }),
  });

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => apiPatch(`/api/dam/assets/${assetId}`, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId] });
      void qc.invalidateQueries({ queryKey: ["dam-search"] });
      setDraft(null);
      toast({ title: "Metadata saved" });
    },
    onError: (e: Error) => toast({ title: "Save failed", description: e.message, variant: "destructive" }),
  });

  const retag = useMutation({
    mutationFn: () => apiPost(`/api/dam/assets/${assetId}/retag`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId] });
      toast({ title: "Re-tagged with AI" });
    },
    onError: (e: Error) => toast({ title: "Re-tag unavailable", description: e.message, variant: "destructive" }),
  });

  const asset = detail.data?.asset;
  const isVideo = Boolean(asset?.mime_type.startsWith("video/"));
  const captions = useCaptions(assetId, isVideo);
  const posterRendition = renditions.data?.renditions.find((r) => r.profile_code === "video_poster");

  return (
    <aside className="w-full lg:w-[380px] shrink-0 border-l bg-background flex flex-col max-h-[calc(100vh-7rem)] sticky top-4">
      <div className="flex items-start justify-between gap-2 p-3 border-b">
        <div className="min-w-0">
          <h2 className="font-medium text-sm truncate">{asset?.file_name ?? "Loading…"}</h2>
          {asset && (
            <div className="flex gap-1.5 mt-1 flex-wrap">
              <Badge variant="outline" className={ASSET_STATUS_STYLE[asset.asset_status ?? "draft"]}>
                {asset.asset_status}
              </Badge>
              <Badge variant="outline" className={RIGHTS_STYLE[asset.rights_status]}>
                rights: {asset.rights_status}
              </Badge>
            </div>
          )}
        </div>
        <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close details">
          <X className="h-4 w-4" />
        </Button>
      </div>

      {detail.data?.legal_hold && (
        <div className="bg-red-50 border-b border-red-200 text-red-800 text-xs px-3 py-2">
          This asset is under an active legal hold — it cannot be deleted or archived.
        </div>
      )}

      {asset && <StatusControls assetId={assetId} />}

      {detail.isLoading && (
        <div className="p-6 flex justify-center"><Loader2 className="h-5 w-5 animate-spin" /></div>
      )}

      {asset && (
        <Tabs defaultValue="preview" className="flex-1 overflow-hidden flex flex-col">
          <TabsList className="mx-3 mt-2 flex-wrap h-auto justify-start">
            <TabsTrigger value="preview">Preview</TabsTrigger>
            <TabsTrigger value="metadata">Metadata</TabsTrigger>
            <TabsTrigger value="renditions">Renditions</TabsTrigger>
            <TabsTrigger value="rights">Rights</TabsTrigger>
            <TabsTrigger value="usage">Usage</TabsTrigger>
            <TabsTrigger value="collections">Collections</TabsTrigger>
            <TabsTrigger value="distribution">Distribution</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
            <TabsTrigger value="similar">Similar</TabsTrigger>
            <TabsTrigger value="ai">AI Tags</TabsTrigger>
            {isVideo && <TabsTrigger value="video">Video</TabsTrigger>}
            {isVideo && <TabsTrigger value="captions">Captions</TabsTrigger>}
          </TabsList>

          <div className="overflow-y-auto p-3 flex-1">
            <TabsContent value="preview" className="mt-0 space-y-2">
              {assetThumbUrl(asset) ? (
                <img
                  src={`/api/assets/${asset.id}/file`}
                  alt={asset.alt_text ?? asset.file_name}
                  className="w-full rounded border bg-white object-contain max-h-80"
                />
              ) : isVideo ? (
                <video
                  src={`/api/assets/${asset.id}/file`}
                  controls
                  preload="metadata"
                  crossOrigin="use-credentials"
                  poster={posterRendition ? `${posterRendition.download_url}?inline=1` : undefined}
                  className="w-full rounded border bg-black"
                >
                  {(captions.data?.captions ?? []).map((c) => (
                    <track
                      key={c.id}
                      kind="subtitles"
                      src={`/api/dam/assets/${asset.id}/captions/${c.id}/file`}
                      srcLang={c.language_code}
                      label={c.language_label}
                      default={c.is_default}
                    />
                  ))}
                </video>
              ) : (
                <div className="rounded border p-6 text-center text-sm text-muted-foreground">
                  No inline preview for {asset.format ?? asset.mime_type}
                </div>
              )}
              <div className="flex gap-2">
                <Button asChild variant="outline" size="sm" className="flex-1">
                  <a href={`/api/dam/assets/${asset.id}/download`}>
                    <Download className="h-3.5 w-3.5 mr-1" /> Download
                  </a>
                </Button>
                <Button variant="outline" size="sm" className="flex-1" onClick={() => setSharing(true)}>
                  <Share2 className="h-3.5 w-3.5 mr-1" /> Share
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="metadata" className="mt-0 space-y-3">
              <div className="space-y-2">
                <Textarea
                  placeholder="Description"
                  value={draft?.description ?? asset.description ?? ""}
                  onChange={(e) =>
                    setDraft({
                      description: e.target.value,
                      alt_text: draft?.alt_text ?? asset.alt_text ?? "",
                      tags: draft?.tags ?? asset.tags.join(", "),
                    })
                  }
                />
                <Input
                  placeholder="Alt text"
                  value={draft?.alt_text ?? asset.alt_text ?? ""}
                  onChange={(e) =>
                    setDraft({
                      description: draft?.description ?? asset.description ?? "",
                      alt_text: e.target.value,
                      tags: draft?.tags ?? asset.tags.join(", "),
                    })
                  }
                />
                <Input
                  placeholder="Tags (comma separated)"
                  value={draft?.tags ?? asset.tags.join(", ")}
                  onChange={(e) =>
                    setDraft({
                      description: draft?.description ?? asset.description ?? "",
                      alt_text: draft?.alt_text ?? asset.alt_text ?? "",
                      tags: e.target.value,
                    })
                  }
                />
                {draft && (
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      onClick={() =>
                        save.mutate({
                          description: draft.description,
                          alt_text: draft.alt_text,
                          tags: draft.tags.split(",").map((t) => t.trim()).filter(Boolean),
                        })
                      }
                    >
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
                  </div>
                )}
              </div>
              <div>
                <Row label="Type" value={asset.asset_type} />
                <Row label="Format" value={asset.format} />
                <Row label="Size" value={humanBytes(asset.file_size)} />
                <Row
                  label="Dimensions"
                  value={asset.width_px && asset.height_px ? `${asset.width_px} × ${asset.height_px}` : null}
                />
                <Row label="Resolution" value={asset.resolution_dpi ? `${asset.resolution_dpi} dpi` : null} />
                <Row label="Colour space" value={asset.color_space} />
                <Row label="Transparency" value={asset.has_transparency ? "yes" : null} />
                <Row label="Duration" value={asset.duration_seconds ? `${asset.duration_seconds}s` : null} />
                <Row label="Brand" value={asset.brand_name} />
                <Row label="Document" value={asset.document_number} />
                <Row label="Uploaded" value={`${asset.uploaded_at} · ${asset.uploaded_by_name ?? "—"}`} />
                <Row label="Expiry" value={asset.expiry_date} />
                <Row label="Approval code" value={asset.approval_code} />
                <Row label="Classification" value={asset.regulatory_classification} />
                <Row label="Countries" value={asset.approved_countries.join(", ")} />
                <Row label="Channels" value={asset.approved_channels.join(", ")} />
                <Row label="Downloads" value={asset.download_count} />
              </div>
            </TabsContent>

            <TabsContent value="renditions" className="mt-0 space-y-2">
              {renditions.data?.renditions.length === 0 && (
                <p className="text-sm text-muted-foreground">No renditions generated for this format.</p>
              )}
              {renditions.data?.renditions.map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-2 border rounded px-2.5 py-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{r.profile_name}</div>
                    <div className="text-xs text-muted-foreground">
                      {r.width_px && r.height_px ? `${r.width_px}×${r.height_px} · ` : ""}
                      {r.format.toUpperCase()} · {humanBytes(r.file_size)}
                      {r.duration_seconds ? ` · ${humanDuration(r.duration_seconds)}` : ""}
                      {r.bitrate_kbps ? ` · ${r.bitrate_kbps} kbps` : ""}
                    </div>
                  </div>
                  <Button asChild size="sm" variant="ghost" aria-label={`Download ${r.profile_name}`}>
                    {/* Addresses the rendition by id: two profiles can share a
                        code-less format, and the id is what the API keys on. */}
                    <a href={r.download_url} download>
                      <Download className="h-3.5 w-3.5" />
                    </a>
                  </Button>
                </div>
              ))}
            </TabsContent>

            <TabsContent value="rights" className="mt-0 space-y-3">
              {rights.data?.rights == null ? (
                <p className="text-sm text-muted-foreground">
                  No rights record — treated as internally owned with no restrictions.
                </p>
              ) : (
                (() => {
                  const r = rights.data.rights!;
                  const licenceDays = daysUntil(r.license_expiry_date);
                  const consentDays = daysUntil(r.patient_consent_expiry);
                  return (
                    <>
                      {licenceDays != null && licenceDays <= 90 && (
                        <div
                          className={`text-xs rounded px-2 py-1.5 border ${
                            licenceDays < 0
                              ? "bg-red-50 border-red-200 text-red-800"
                              : "bg-amber-50 border-amber-200 text-amber-800"
                          }`}
                        >
                          {licenceDays < 0
                            ? `Licence expired ${Math.abs(licenceDays)} days ago — downloads are blocked.`
                            : `Licence expires in ${licenceDays} days.`}
                        </div>
                      )}
                      {consentDays != null && consentDays <= 90 && (
                        <div className="text-xs rounded px-2 py-1.5 border bg-amber-50 border-amber-200 text-amber-800">
                          Patient consent {consentDays < 0 ? "expired" : `expires in ${consentDays} days`}.
                        </div>
                      )}
                      {r.consent_withdrawal_date && (
                        <div className="text-xs rounded px-2 py-1.5 border bg-red-50 border-red-200 text-red-800">
                          Consent withdrawn on {r.consent_withdrawal_date} — this asset must not be distributed.
                        </div>
                      )}
                      <div>
                        <Row label="Source" value={`${r.source_type}${r.source_name ? ` · ${r.source_name}` : ""}`} />
                        <Row label="Reference" value={r.source_reference} />
                        <Row label="Licence" value={r.license_type} />
                        <Row label="Licence period" value={
                          r.license_start_date || r.license_expiry_date
                            ? `${r.license_start_date ?? "—"} → ${r.license_expiry_date ?? "—"}`
                            : null
                        } />
                        <Row label="Cost" value={r.license_cost ? `${r.license_currency ?? ""} ${r.license_cost}` : null} />
                        <Row label="Exclusivity" value={r.exclusivity} />
                        <Row label="Max uses" value={r.max_uses} />
                        <Row label="Geography blocked" value={r.geographic_restrictions?.join(", ")} />
                        <Row label="Channels blocked" value={r.channel_restrictions?.join(", ")} />
                        <Row label="Duration limit" value={r.duration_restriction} />
                        <Row label="Model release" value={`${r.model_release_status}${r.model_name ? ` · ${r.model_name}` : ""}`} />
                        <Row label="Release expiry" value={r.model_release_expiry} />
                        <Row label="Patient consent" value={r.patient_consent_status} />
                        <Row label="Consent scope" value={r.patient_consent_scope} />
                        <Row label="Third-party IP" value={r.third_party_ip_present ? r.third_party_ip_details ?? "yes" : null} />
                        <Row label="IP clearance" value={r.ip_clearance_status} />
                        <Row label="Credit" value={r.credit_required ? r.credit_text ?? "required" : null} />
                        <Row label="Usage notes" value={r.usage_notes} />
                      </div>
                    </>
                  );
                })()
              )}
            </TabsContent>

            <TabsContent value="usage" className="mt-0 space-y-1.5">
              {usage.data?.usage.length === 0 && (
                <p className="text-sm text-muted-foreground">Not used by any document yet.</p>
              )}
              {usage.data?.usage.map((u) => (
                <a
                  key={u.id}
                  href={`/app/documents/${u.id}`}
                  className="block border rounded px-2.5 py-2 hover:bg-muted/50"
                >
                  <div className="text-sm font-medium">{u.document_number}</div>
                  <div className="text-xs text-muted-foreground truncate">{u.title}</div>
                </a>
              ))}
            </TabsContent>

            <TabsContent value="collections" className="mt-0 space-y-2">
              {collections.data?.collections.map((c) => (
                <div key={c.id} className="flex items-center justify-between border rounded px-2.5 py-1.5">
                  <span className="text-sm truncate">{c.name}</span>
                  <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => removeFromCollection.mutate(c.id)}>
                    <X className="h-3 w-3" />
                  </Button>
                </div>
              ))}
              {collections.data?.collections.length === 0 && (
                <p className="text-sm text-muted-foreground">Not in any collection.</p>
              )}
              <select
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value=""
                onChange={(e) => { if (e.target.value) addToCollection.mutate(Number(e.target.value)); }}
              >
                <option value="">Add to collection…</option>
                {(allCollections.data?.collections ?? [])
                  .filter((c) => c.collection_type !== "smart")
                  .map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </TabsContent>

            <TabsContent value="distribution" className="mt-0">
              <DistributionTab
                assetId={assetId}
                fileName={asset.file_name}
                widthPx={asset.width_px}
                heightPx={asset.height_px}
              />
            </TabsContent>

            <TabsContent value="history" className="mt-0">
              <ChainOfCustody itemType="asset" itemId={assetId} />
            </TabsContent>

            <TabsContent value="similar" className="mt-0 space-y-1.5">
              {similar.data?.similar.length === 0 && (
                <p className="text-sm text-muted-foreground">No visually similar assets above 70%.</p>
              )}
              {similar.data?.similar.map((s) => (
                <div key={s.asset_id} className="flex items-center gap-2 border rounded p-2">
                  <img
                    src={`/api/assets/${s.asset_id}/file?thumb=1`}
                    alt=""
                    className="h-10 w-10 object-contain bg-white rounded border"
                  />
                  <span className="text-sm truncate flex-1">{s.file_name}</span>
                  <Badge variant="secondary">{Math.round(s.similarity * 100)}%</Badge>
                </div>
              ))}
            </TabsContent>

            {isVideo && (
              <TabsContent value="video" className="mt-0">
                <VideoTab asset={asset} />
              </TabsContent>
            )}

            {isVideo && (
              <TabsContent value="captions" className="mt-0">
                <CaptionsTab assetId={assetId} />
              </TabsContent>
            )}

            <TabsContent value="ai" className="mt-0 space-y-3">
              <Button size="sm" variant="outline" onClick={() => retag.mutate()} disabled={retag.isPending}>
                <Sparkles className="h-3.5 w-3.5 mr-1" /> Re-run AI tagging
              </Button>
              {asset.ai_description && <p className="text-sm">{asset.ai_description}</p>}
              <div className="flex flex-wrap gap-1.5">
                {asset.ai_tags.map((t) => (
                  <Badge key={t} variant="secondary">{t}</Badge>
                ))}
                {asset.ai_tags.length === 0 && (
                  <p className="text-sm text-muted-foreground">No AI tags yet.</p>
                )}
              </div>
              {asset.dominant_colors.length > 0 && (
                <div>
                  <p className="text-xs text-muted-foreground mb-1">Dominant colours</p>
                  <div className="flex gap-1.5">
                    {asset.dominant_colors.map((c) => (
                      <span
                        key={c}
                        title={c}
                        className="h-7 w-7 rounded border"
                        style={{ backgroundColor: c }}
                      />
                    ))}
                  </div>
                </div>
              )}
            </TabsContent>
          </div>
        </Tabs>
      )}

      {asset && (
        <ShareDialog open={sharing} onOpenChange={setSharing} assetId={asset.id} title={asset.file_name} />
      )}
    </aside>
  );
}
