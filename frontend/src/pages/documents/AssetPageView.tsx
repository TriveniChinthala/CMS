import { useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Maximize2, Minimize2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { AssetPreviewContent, PanelEdgeTab } from "@/components/documents/AssetPreviewModal";
import { cn } from "@/lib/utils";
import type { AssetRow } from "@/components/documents/AssetsTab";
import { StageStepperWithRejection } from "@/components/documents/StageStepper";

// ---------------------------------------------------------------------------
// Asset Page View (Prompt 1) - dedicated full-window route (/asset-view/:id)
// opened via window.open from AssetsTab. Reuses AssetPreviewContent (the same
// viewer + annotation rail as the modal) and adds:
//   - a header with a colored lifecycle-stage badge + window controls
//   - a right-hand metadata panel (document fields, dates, approval details)
//   - fit-page-to-window default zoom
// Permission model is unchanged: the new GET /api/assets/:id and the existing
// document endpoints run the same canRead / designer gates server-side; the
// related-data & history queries simply 403 for restricted users and the
// panel falls back to "-".
// ---------------------------------------------------------------------------

interface Stage {
  id: number; name: string; slug: string; order_index: number; color: string | null;
  [k: string]: unknown;
}

interface DocDetail {
  document: {
    id: number; document_number: string; title: string;
    created_by: number; created_at: string;
    version_number?: number;
    expires_at?: string | null;
    approved_at?: string | null;
  };
  currentVersion?: {
    version_label?: string;
    version_status?: "draft" | "steady_state";
    data?: Record<string, unknown>;
  } | null;
  currentStage: Stage | null;
  restricted?: boolean;
  isLocked?: boolean;
  documentType?: { id: number; type_code: string; type_label: string } | null;
}

interface RelatedData {
  creator_name: string | null;
  object_type: { id: number; name: string } | null;
  approval_code: { code: string; issued_at: string; expiry_date: string | null } | null;
  current_stage: Stage | null;
  // CMS-92: master-data document state (Draft/In Review/Approved/...) — the
  // same one shown next to the document number on the Documents list/detail
  // pages, distinct from the workflow stage badge below.
  document_state: { id: number; name: string; slug: string; color: string | null } | null;
  // CMS-80: Draft->Approved transition rail, same fields the full detail
  // page's StageStepperWithRejection already consumes.
  stages: Stage[];
  stages_visited: number[];
  stages_rejected_from?: number[];
}

interface HistoryEntry {
  id: number; performed_by_name: string; performed_at: string;
  approval_code: string | null;
}

// Tenant-admin configured metadata panel (falls back to defaults server-side).
interface ApvConfigField {
  key: string;
  kind: "builtin" | "field";
  label: string;
  field_type?: string;
  options?: Record<string, string>;
}

// Fallback when the config endpoint fails: the historical builtin set, so the
// panel never renders blank on a transient error.
const DEFAULT_APV_FIELDS: ApvConfigField[] = [
  ["document_name", "Document name"], ["document_number", "Document number"],
  ["version", "Version"], ["asset_version", "Asset version"], ["status", "Status"],
  ["owner", "Owner"], ["document_type", "Document type"], ["created", "Created"],
  ["modified", "Modified"], ["effective_date", "Effective date"], ["expiry_date", "Expiry date"],
  ["approval_code", "Approval code"], ["approved_by", "Approved by"], ["uploaded_by", "Uploaded by"],
].map(([k, label]) => ({ key: `builtin:${k}`, kind: "builtin" as const, label }));

// Render a custom document field value: resolve option labels where the field
// definition provides them; join multi-values; hide objects.
function customFieldValue(raw: unknown, options: Record<string, string> | undefined): string {
  const one = (v: unknown): string => {
    const s = String(v);
    return options?.[s] ?? s;
  };
  if (raw == null || raw === "") return "-";
  if (Array.isArray(raw)) return raw.length ? raw.map(one).join(", ") : "-";
  if (typeof raw === "object") return "-";
  return one(raw);
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString();
}

// Best-effort readable text color on top of the stage's own color.
function stageBadgeStyle(color: string | null | undefined): React.CSSProperties {
  const c = color || "#64748b";
  return { backgroundColor: c, color: "#fff", borderColor: c };
}

function maximizeWindow() {
  try {
    window.moveTo(0, 0);
    window.resizeTo(window.screen.availWidth, window.screen.availHeight);
  } catch { /* browsers may block resize of non-script-opened windows */ }
}

function restoreWindow() {
  try {
    const w = Math.round(window.screen.availWidth * 0.7);
    const h = Math.round(window.screen.availHeight * 0.7);
    window.resizeTo(w, h);
    window.moveTo(
      Math.round((window.screen.availWidth - w) / 2),
      Math.round((window.screen.availHeight - h) / 2),
    );
  } catch { /* ignore */ }
}

function MetaRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="py-1.5 border-b border-border/60 last:border-0">
      <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="text-xs mt-0.5 break-words">{value ?? "-"}</dd>
    </div>
  );
}

export default function AssetPageView() {
  const { assetId } = useParams<{ assetId: string }>();
  const aid = Number(assetId);
  const [searchParams] = useSearchParams();
  const initialPage = Math.max(1, Number(searchParams.get("page")) || 1);
  // CMS-176: Permalink deep-link (?page=N&x=..&y=..) - both must be present
  // and parse as finite 0..1 numbers, or the point is ignored (page-only
  // links still work exactly as before).
  const targetPoint = useMemo(() => {
    const xRaw = searchParams.get("x");
    const yRaw = searchParams.get("y");
    if (xRaw === null || yRaw === null) return null;
    const x = Number(xRaw);
    const y = Number(yRaw);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }, [searchParams]);
  const { user } = useAuth();

  const assetQ = useQuery({
    queryKey: ["asset", aid],
    queryFn: () => apiFetch<AssetRow>(`/api/assets/${aid}`),
    enabled: Number.isFinite(aid),
  });
  const docId = assetQ.data?.document_id;
  const detailQ = useQuery({
    queryKey: ["document", docId],
    queryFn: () => apiFetch<DocDetail>(`/api/documents/${docId}`),
    enabled: !!docId,
  });
  // These 403 for external designers (restricted view) - that's fine, the
  // panel just shows "-" for the fields the server withholds.
  const relatedQ = useQuery({
    queryKey: ["document", docId, "related"],
    queryFn: () => apiFetch<RelatedData>(`/api/documents/${docId}/related-data`),
    enabled: !!docId && !detailQ.data?.restricted,
  });
  const historyQ = useQuery({
    queryKey: ["document", docId, "history"],
    queryFn: () => apiFetch<HistoryEntry[]>(`/api/documents/${docId}/history`),
    enabled: !!docId && !detailQ.data?.restricted,
  });
  const metaConfigQ = useQuery({
    queryKey: ["apv-metadata-config"],
    queryFn: () => apiFetch<{ fields: ApvConfigField[] }>("/api/me/apv-metadata-config"),
    staleTime: 5 * 60 * 1000,
  });

  const isDesigner = (user?.roles ?? []).includes("designer");
  const restricted = !!detailQ.data?.restricted;
  const stage = relatedQ.data?.current_stage ?? detailQ.data?.currentStage ?? null;
  const [metaOpen, setMetaOpen] = useState(false);

  // Approver = whoever performed the transition that issued the approval code.
  const approver = useMemo(() => {
    const code = relatedQ.data?.approval_code?.code;
    if (!code || !historyQ.data) return null;
    return historyQ.data.find((h) => h.approval_code === code)?.performed_by_name ?? null;
  }, [relatedQ.data, historyQ.data]);

  if (!Number.isFinite(aid)) {
    return <div className="p-8 text-red-600">Invalid asset id.</div>;
  }
  if (assetQ.isLoading || (assetQ.data && detailQ.isLoading)) {
    return <div className="h-screen flex items-center justify-center text-muted-foreground">Loading asset…</div>;
  }
  if (assetQ.error) {
    const status = (assetQ.error as Error & { status?: number }).status;
    return (
      <div className="h-screen flex flex-col items-center justify-center gap-3">
        <p className="text-sm text-red-600">
          {status === 403 ? "You don't have permission to view this asset." : "Asset not found."}
        </p>
        <Button size="sm" variant="outline" onClick={() => window.close()}>Close window</Button>
      </div>
    );
  }
  const asset = assetQ.data;
  if (!asset) return <div className="p-8">Not found.</div>;
  const doc = detailQ.data?.document;

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-background">
      {/* Header: doc identity + lifecycle badge + window controls */}
      <div className="flex items-center gap-3 px-3 sm:px-4 py-2.5 border-b bg-white shrink-0 min-w-0">
        <div className="min-w-0 flex-1 flex items-center gap-3 overflow-hidden">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <p className="text-[10px] font-mono text-muted-foreground truncate">
                {doc?.document_number ?? "-"}
              </p>
              {relatedQ.data?.document_state && (
                <span
                  className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-semibold border uppercase tracking-wide shrink-0"
                  style={{
                    backgroundColor: (relatedQ.data.document_state.color ?? "#64748B") + "20",
                    borderColor: relatedQ.data.document_state.color ?? "#64748B",
                    color: relatedQ.data.document_state.color ?? "#64748B",
                  }}
                  data-testid="badge-apv-document-state"
                >
                  {relatedQ.data.document_state.name}
                </span>
              )}
            </div>
            <h1 className="text-sm font-semibold truncate" data-testid="text-apv-title">
              {doc?.title ?? asset.file_name}
            </h1>
          </div>
          {stage && (
            <span
              className="inline-flex items-center px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wide border shadow-sm shrink-0"
              style={stageBadgeStyle(stage.color)}
              data-testid="badge-apv-stage"
            >
              {stage.name}
            </span>
          )}
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted border font-mono shrink-0">
            {asset.file_name}  |  v{asset.version_major}.{asset.version_minor}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button className="bg-primary text-primary-foreground border-primary font-medium px-5" size="sm" variant="ghost" onClick={() => window.close()} title="Close window" data-testid="button-apv-close">
            Save
          </Button>
          <Button size="sm" variant="ghost" onClick={maximizeWindow} title="Maximize window" data-testid="button-apv-maximize">
            <Maximize2 className="h-4 w-4" />
          </Button>
          <Button size="sm" variant="ghost" onClick={restoreWindow} title="Restore window size" data-testid="button-apv-minimize">
            <Minimize2 className="h-4 w-4" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => window.close()} title="Close window" data-testid="button-apv-close">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* CMS-80: Draft->Approved transition rail, highlighting the current
          stage - mirrors the full detail page. Absent (not just empty) when
          restricted (external designers get a 403 on related-data). */}
      {stage && relatedQ.data && relatedQ.data.stages.length > 0 && (
        <div className="px-4 border-b bg-white shrink-0 overflow-x-auto" data-testid="apv-stage-rail">
          <StageStepperWithRejection
            stages={relatedQ.data.stages}
            currentStageId={stage.id}
            visitedStageIds={new Set(relatedQ.data.stages_visited ?? [])}
            rejectedStageIds={new Set(relatedQ.data.stages_rejected_from ?? [])}
          />
          <span className="text-right">
            <Button size="sm" variant="ghost" onClick={() => window.close()} title="Close window" data-testid="button-apv-close">
              Save
            </Button>
          </span>
        </div>
      )}

      {/* Body: viewer + annotations (shared component) | metadata panel */}
      <div className="flex-1 flex overflow-hidden min-h-0 relative">
        <AssetPreviewContent
          key={asset.id}
          asset={asset}
          isDesigner={isDesigner}
          watermarkPreviews={restricted}
          defaultFitPage
          initialPage={initialPage}
          targetPoint={targetPoint}
          className="min-w-0 flex-1"
        />
        {!metaOpen && (
          <PanelEdgeTab
            label="Metadata"
            onClick={() => setMetaOpen(true)}
            testId="button-show-apv-metadata"
          />
        )}
        {metaOpen && (
          <aside
            className={cn(
              "border-l bg-white flex flex-col min-h-0 shrink-0 z-20",
              "w-[min(280px,36vw)]",
            )}
            data-testid="panel-apv-metadata"
          >
            <div className="flex items-center gap-1 px-2 py-1.5 border-b shrink-0">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex-1 px-1">
                Document Metadata
              </h4>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0"
                onClick={() => setMetaOpen(false)}
                title="Collapse metadata"
                data-testid="button-hide-apv-metadata"
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <dl>
            {(metaConfigQ.data?.fields ?? (metaConfigQ.isError ? DEFAULT_APV_FIELDS : [])).map((f) => {
              if (f.kind === "field") {
                const raw = detailQ.data?.currentVersion?.data?.[f.key.slice(6)];
                return <MetaRow key={f.key} label={f.label} value={customFieldValue(raw, f.options)} />;
              }
              const k = f.key.slice(8); // strip "builtin:"
              let value: React.ReactNode = "-";
              switch (k) {
                case "document_name": value = doc?.title ?? "-"; break;
                case "document_number": value = doc?.document_number ?? "-"; break;
                case "version":
                  value = detailQ.data?.currentVersion?.version_label
                    ? `v${detailQ.data!.currentVersion!.version_label} (${detailQ.data!.currentVersion!.version_status === "steady_state" ? "Steady-State" : "Draft"})`
                    : doc?.version_number != null ? `v${doc.version_number}` : "-";
                  break;
                case "asset_version": value = `v${asset.version_major}.${asset.version_minor}`; break;
                case "status":
                  value = stage ? (
                    <span
                      className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border"
                      style={stageBadgeStyle(stage.color)}
                    >
                      {stage.name}
                    </span>
                  ) : "-";
                  break;
                case "owner": value = relatedQ.data?.creator_name ?? "-"; break;
                case "document_type":
                  value = detailQ.data?.documentType?.type_label ?? relatedQ.data?.object_type?.name ?? "-";
                  break;
                case "created": value = fmtDate(doc?.created_at); break;
                case "modified": value = fmtDate(asset.uploaded_at); break;
                case "effective_date": value = fmtDate(doc?.approved_at); break;
                case "expiry_date": value = fmtDate(doc?.expires_at); break;
                case "approval_code":
                  value = relatedQ.data?.approval_code ? (
                    <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-300">
                      {relatedQ.data.approval_code.code}
                    </span>
                  ) : "-";
                  break;
                case "approved_by": value = approver ?? "-"; break;
                case "uploaded_by": value = asset.uploaded_by_name ?? "-"; break;
              }
              return <MetaRow key={f.key} label={f.label} value={value} />;
            })}
              </dl>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
