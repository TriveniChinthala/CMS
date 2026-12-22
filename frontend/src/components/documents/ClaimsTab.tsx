import { useState, useMemo } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, X, Beaker, AlertTriangle, Link2, Loader2, ShieldCheck, ScanSearch, Search, Shield, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { HarvestClaimsEntry } from "@/features/agent-studio/business/FeatureAgentRun";
import { useAuth } from "@/context/AuthContext";

interface DocClaimLink {
  link_id: number;
  claim_id: number;
  claim_text: string;
  claim_type: "efficacy" | "safety" | "patient_population" | "mechanism" | "comparative";
  approval_status: string;
  expires_at: string | null;
  brand_name: string | null;
  molecule_name: string | null;
  added_by_name: string | null;
  added_at: string;
}

interface ClaimAnchor {
  id: number;
  asset_id: number;
  page: number;
  claim_id: number;
  asset_file_name: string | null;
  created_by_name: string | null;
}

interface AvailableClaim {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  brand_id: number | null;
  molecule_id: number | null;
  brand_name: string | null;
  molecule_name: string | null;
}

interface ScanSuggestion {
  claim_id: number;
  claim_text: string;
  claim_type: string;
  asset_id: number;
  asset_file_name: string;
  page: number;
  matched_snippet: string;
  confidence: number;
  // CMS-172: Accept still creates exactly one claim_anchors row per
  // suggestion using `geometry` (the tight union box) — `regions` is the
  // per-run breakdown, informational only for now (possible future
  // multi-box UI use). Looping over `regions` to create multiple anchor
  // rows was tried and reverted: neither the PDF viewer's claims rail nor
  // the Linked Claims tab dedupes by claim, so 2-3 identical-looking cards
  // for one claim each get their own Remove button — clicking one leaves
  // the visual duplicates still showing, reading as a broken remove button.
  geometry: { kind: "rect"; x: number; y: number; w: number; h: number };
  regions: { kind: "rect"; x: number; y: number; w: number; h: number }[];
  already_linked: boolean;
  already_anchored: boolean;
}

interface ScanResult {
  scanned_assets: number;
  scanned_file_names?: string[];
  skipped_assets: { asset_id: number; file_name: string; reason: string }[];
  claims_considered: number;
  suggestions: ScanSuggestion[];
}

// ---------------------------------------------------------------------------
// Roadmap #26 — automated claims LINKING.
//
// Distinct from the ScanSuggestion above, which is an anchor suggestion ("this
// claim appears here on page 3, place a placemark"). This one is a LINK
// suggestion ("this document uses this claim, attach it"), and unlike the
// anchor scan it is persisted server-side: a suggestion a reviewer dismisses
// stays dismissed across re-scans instead of coming back every time.
// ---------------------------------------------------------------------------
interface ClaimLinkSuggestion {
  id: number;
  claim_id: number;
  asset_id: number | null;
  page: number | null;
  confidence: number;
  matched_snippet: string | null;
  matched_variation_id: number | null;
  matched_variation_text: string | null;
  status: "suggested" | "accepted" | "dismissed";
  auto_accepted: boolean;
  claim_text: string;
  claim_type: string;
  approval_status: string;
}

interface ClaimSuggestionsResult {
  document_id: number;
  auto_accept_min_confidence: number;
  suggestions: ClaimLinkSuggestion[];
  auto_accepted?: { claim_id: number }[];
  scanned_assets?: number;
  claims_considered?: number;
}

const TYPE_CLASSES: Record<string, string> = {
  efficacy: "bg-indigo-100 text-indigo-800 border-indigo-200",
  safety: "bg-rose-100 text-rose-800 border-rose-200",
  patient_population: "bg-teal-100 text-teal-800 border-teal-200",
  mechanism: "bg-purple-100 text-purple-800 border-purple-200",
  comparative: "bg-slate-100 text-slate-700 border-slate-200",
};

function friendlyClaimAnchorError(e: unknown): string {
  const err = e as Error & { code?: string; payload?: { detail?: string; error?: string } };
  const code = err.code ?? err.payload?.error ?? err.message;
  if (code === "document_locked") {
    return "This document is locked and claim anchors cannot be added.";
  }
  if (code === "forbidden" || code === "no_add_comment_permission") {
    return err.payload?.detail
      ?? "You do not have permission to anchor claims on this document at its current stage.";
  }
  if (code === "claim_out_of_scope") {
    return err.payload?.detail ?? "This claim belongs to a different brand and cannot be anchored here.";
  }
  return err.message || "Unable to anchor this claim. Please try again.";
}

export function ClaimsTab({ documentId, canEdit, harvestClaimsEnabled = false }: {
  documentId: number;
  canEdit: boolean;
  harvestClaimsEnabled?: boolean;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  // Roadmap #29 — propose NEW claims from this document's text, as opposed to
  // the scan above, which matches against claims that already exist.
  const [harvestOpen, setHarvestOpen] = useState(false);
  // The entry dialog resolves the current mapping and explains legacy provider errors.
  const { tenant } = useAuth();
  const showHarvest = harvestClaimsEnabled || tenant?.harvest_claims_enabled === true;
  const [pairingBanner, setPairingBanner] = useState<{
    auto: { safety_claim_id: number; claim_text: string }[];
    notApproved: { safety_claim_id: number; claim_text: string }[];
  } | null>(null);

  const linksQ = useQuery({
    queryKey: ["document", documentId, "claims"],
    queryFn: () => apiFetch<DocClaimLink[]>(`/api/documents/${documentId}/claims`),
  });

  // Claim anchors - placemarks binding claims to asset page regions. Grouped
  // per claim below so each linked claim shows where it appears in the assets.
  const anchorsQ = useQuery({
    queryKey: ["document", documentId, "claim-anchors"],
    queryFn: () => apiFetch<ClaimAnchor[]>(`/api/documents/${documentId}/claim-anchors`),
  });
  const anchorsByClaim = useMemo(() => {
    const m = new Map<number, ClaimAnchor[]>();
    for (const a of anchorsQ.data ?? []) {
      const list = m.get(a.claim_id) ?? [];
      list.push(a);
      m.set(a.claim_id, list);
    }
    return m;
  }, [anchorsQ.data]);

  const unlink = useMutation({
    mutationFn: (claimId: number) => apiDelete(`/api/documents/${documentId}/claims/${claimId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["document", documentId, "claims"] });
      // The server reopens the matching suggestion (no longer linked automatically).
      qc.invalidateQueries({ queryKey: ["document", documentId, "claim-suggestions"] });
      toast({ title: "Claim removed" });
    },
    onError: (e: Error) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const link = useMutation({
    mutationFn: (claimId: number) => apiPost<{
      ok: boolean;
      paired_safety_claims: { safety_claim_id: number; claim_text: string }[];
      auto_linked_safety_claims?: { safety_claim_id: number; claim_text: string }[];
      skipped_already_linked_safety_claims?: { safety_claim_id: number; claim_text: string }[];
      skipped_not_approved_safety_claims?: { safety_claim_id: number; claim_text: string }[];
    }>(
      `/api/documents/${documentId}/claims`, { claim_id: claimId },
    ),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["document", documentId, "claims"] });
      const auto = r.auto_linked_safety_claims ?? [];
      const notApproved = r.skipped_not_approved_safety_claims ?? [];
      // Banner only when there was at least one paired safety claim - either
      // auto-linked (success), already-linked (info), or skipped because
      // not yet approved (warning the user must act on).
      if (auto.length || notApproved.length) {
        setPairingBanner({ auto, notApproved });
      } else {
        setPairingBanner(null);
      }
      const parts: string[] = [];
      if (auto.length) parts.push(`auto-linked ${auto.length} paired safety claim${auto.length === 1 ? "" : "s"}`);
      if (notApproved.length) parts.push(`${notApproved.length} unapproved safety pair${notApproved.length === 1 ? "" : "s"} skipped`);
      toast({
        title: "Claim linked",
        description: parts.length ? parts.join(" · ") : undefined,
      });
    },
    onError: (e: Error) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const links = linksQ.data ?? [];
  const linkedIds = new Set(links.map((l) => l.claim_id));

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold">Linked Claims</h3>
          <p className="text-xs text-muted-foreground">
            Approved factual statements used in this document. Efficacy claims must be paired with safety to pass medical review.
          </p>
        </div>
        {canEdit && (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => setScanOpen(true)} className="gap-1.5" data-testid="btn-scan-claims">
              <ScanSearch className="h-4 w-4" /> Scan for Claims
            </Button>
            {showHarvest && (
              <Button size="sm" variant="outline" onClick={() => setHarvestOpen(true)} className="gap-1.5" data-testid="btn-harvest-claims">
                <Sparkles className="h-4 w-4" /> Harvest Claims
              </Button>
            )}
            <Button size="sm" onClick={() => setPickerOpen(true)} className="gap-1.5" data-testid="btn-add-claim">
              <Plus className="h-4 w-4" /> Add Claim
            </Button>
          </div>
        )}
      </div>

      {pairingBanner && pairingBanner.auto.length > 0 && (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900 flex gap-2">
          <Shield className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <div className="flex-1">
            <strong>Fair Balance auto-linked:</strong> {pairingBanner.auto.length} paired safety claim(s) attached automatically.
            <ul className="mt-1.5 space-y-0.5 list-disc list-inside text-xs">
              {pairingBanner.auto.map((p) => <li key={p.safety_claim_id}>{p.claim_text}</li>)}
            </ul>
          </div>
          <button onClick={() => setPairingBanner(null)} className="text-emerald-900 hover:text-emerald-700">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {pairingBanner && pairingBanner.notApproved.length > 0 && (
        <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900 flex gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <div className="flex-1">
            <strong>Fair Balance:</strong> {pairingBanner.notApproved.length} paired safety claim(s) could not be auto-linked because they are not yet approved. They must be approved and linked manually to pass medical review:
            <ul className="mt-1.5 space-y-0.5 list-disc list-inside text-xs">
              {pairingBanner.notApproved.map((p) => <li key={p.safety_claim_id}>{p.claim_text}</li>)}
            </ul>
          </div>
          <button onClick={() => setPairingBanner(null)} className="text-yellow-900 hover:text-yellow-700">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <ClaimLinkSuggestions documentId={documentId} canEdit={canEdit} />

      {linksQ.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : links.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          No claims linked yet. {canEdit && "Click 'Add Claim' to attach approved claims from your library."}
        </div>
      ) : (
        <div className="space-y-2">
          {links.map((l) => (
            <div key={l.link_id} className="rounded-md border border-border bg-card p-3 flex items-start gap-3" data-testid={`linked-claim-${l.claim_id}`}>
              <div className="flex-1">
                <div className="flex items-center gap-2 mb-1">
                  <Badge variant="outline" className={TYPE_CLASSES[l.claim_type]}>
                    {l.claim_type === "efficacy" ? <Beaker className="h-3 w-3 mr-1" /> :
                     l.claim_type === "safety" ? <AlertTriangle className="h-3 w-3 mr-1" /> :
                     <Shield className="h-3 w-3 mr-1" />}
                    {l.claim_type}
                  </Badge>
                  {l.brand_name && <span className="text-xs text-muted-foreground">{l.brand_name}</span>}
                </div>
                <div className="text-sm">{l.claim_text}</div>
                <div className="text-xs text-muted-foreground mt-1">
                  Added by {l.added_by_name ?? "-"} · <Link to={`/app/admin/claims/${l.claim_id}`} className="text-primary underline">View claim</Link>
                </div>
                {(anchorsByClaim.get(l.claim_id) ?? []).length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5" data-testid={`anchors-for-claim-${l.claim_id}`}>
                    {(anchorsByClaim.get(l.claim_id) ?? []).map((a) => (
                      <a
                        key={a.id}
                        href={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/asset-view/${a.asset_id}?page=${a.page}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                        title={`Anchored on ${a.asset_file_name ?? "asset"} page ${a.page} - open in viewer`}
                        data-testid={`anchor-chip-${a.id}`}
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {(a.asset_file_name ?? `Asset ${a.asset_id}`).length > 24
                          ? `${(a.asset_file_name ?? `Asset ${a.asset_id}`).slice(0, 24)}…`
                          : a.asset_file_name ?? `Asset ${a.asset_id}`} · p.{a.page}
                      </a>
                    ))}
                  </div>
                )}
              </div>
              {canEdit && (
                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => unlink.mutate(l.claim_id)}
                  data-testid={`btn-unlink-${l.claim_id}`}>
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {harvestOpen && (
        <HarvestClaimsEntry documentId={documentId} onClose={() => setHarvestOpen(false)} />
      )}

      {scanOpen && (
        <ClaimScanDialog
          documentId={documentId}
          onClose={() => setScanOpen(false)}
          onAccepted={() => {
            qc.invalidateQueries({ queryKey: ["document", documentId, "claims"] });
            qc.invalidateQueries({ queryKey: ["document", documentId, "claim-anchors"] });
          }}
        />
      )}

      {pickerOpen && (
        <ClaimPickerDialog
          linkedIds={linkedIds}
          onClose={() => setPickerOpen(false)}
          onPick={(claimId) => { link.mutate(claimId); setPickerOpen(false); }}
        />
      )}
    </div>
  );
}

function suggestionKey(s: ScanSuggestion): string {
  return `${s.claim_id}:${s.asset_id}:${s.page}`;
}

/**
 * Roadmap #26 — suggested claim LINKS.
 *
 * Accept / dismiss, the same interaction the Smart Content Reuse suggestions
 * already use, over different data.
 *
 * "Suggest Links" is shown only to users who can edit, because the scan
 * AUTO-ACCEPTS anything at or above the server's threshold — it creates real
 * document_claims rows with no further confirmation. The server enforces that
 * with the same canModifyDocumentClaims gate POST /:id/claims uses; hiding the
 * button is presentation, not the control.
 */
function ClaimLinkSuggestions({ documentId, canEdit }: { documentId: number; canEdit: boolean }) {
  const qc = useQueryClient();
  const { toast } = useToast();

  const suggestionsQ = useQuery({
    queryKey: ["document", documentId, "claim-suggestions"],
    queryFn: () => apiFetch<ClaimSuggestionsResult>(`/api/documents/${documentId}/claim-suggestions`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["document", documentId, "claim-suggestions"] });
    qc.invalidateQueries({ queryKey: ["document", documentId, "claims"] });
  };

  const scan = useMutation({
    mutationFn: () =>
      apiPost<ClaimSuggestionsResult>(`/api/documents/${documentId}/claim-suggestions/scan`, {}),
    onSuccess: (r) => {
      refresh();
      const auto = r.auto_accepted?.length ?? 0;
      const open = r.suggestions.filter((s) => s.status === "suggested").length;
      toast({
        title: "Scan complete",
        description: auto > 0
          ? `${auto} near-verbatim match${auto === 1 ? "" : "es"} linked automatically · ${open} to review`
          : `${open} suggestion${open === 1 ? "" : "s"} to review`,
      });
    },
    onError: (e: Error) => toast({ title: "Scan failed", description: e.message, variant: "destructive" }),
  });

  const accept = useMutation({
    mutationFn: (claimId: number) =>
      apiPost(`/api/documents/${documentId}/claim-suggestions/${claimId}/accept`, {}),
    onSuccess: () => { refresh(); toast({ title: "Claim linked" }); },
    onError: (e: Error) => toast({ title: "Failed to link", description: e.message, variant: "destructive" }),
  });

  const dismiss = useMutation({
    mutationFn: (claimId: number) =>
      apiPost(`/api/documents/${documentId}/claim-suggestions/${claimId}/dismiss`, {}),
    onSuccess: () => { refresh(); toast({ title: "Suggestion dismissed" }); },
    onError: (e: Error) => toast({ title: "Failed to dismiss", description: e.message, variant: "destructive" }),
  });

  const data = suggestionsQ.data;
  const open = (data?.suggestions ?? []).filter((s) => s.status === "suggested");
  const autoLinked = (data?.suggestions ?? []).filter((s) => s.status === "accepted" && s.auto_accepted);

  // Nothing to say yet and nothing the user can do: stay out of the way.
  if (!canEdit && open.length === 0 && autoLinked.length === 0) return null;

  return (
    <div className="rounded-md border border-border bg-muted/20 p-3 space-y-3" data-testid="claim-link-suggestions">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold flex items-center gap-1.5">
            <ScanSearch className="h-4 w-4" /> Suggested Claim Links
          </h4>
          <p className="text-xs text-muted-foreground">
            Scans this document's PDF text against the approved claims library.
            Near-verbatim matches
            {data ? ` (${Math.round(data.auto_accept_min_confidence * 100)}% or better)` : ""}
            {" "}are linked automatically; anything less is listed here for you to judge.
          </p>
        </div>
        {canEdit && (
          <Button size="sm" variant="outline" className="gap-1.5 shrink-0"
            disabled={scan.isPending}
            onClick={() => scan.mutate()}
            data-testid="btn-suggest-claim-links">
            {scan.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}
            {scan.isPending ? "Scanning…" : "Suggest Links"}
          </Button>
        )}
      </div>

      {autoLinked.length > 0 && (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 p-2 text-xs text-emerald-900"
          data-testid="auto-linked-banner">
          <strong>Linked automatically:</strong> {autoLinked.length} claim
          {autoLinked.length === 1 ? " was" : "s were"} found essentially verbatim in this
          document's text and linked without review.
          <ul className="mt-1 space-y-0.5 list-disc list-inside">
            {autoLinked.map((s) => (
              <li key={s.id}>
                {s.claim_text}
                {s.matched_variation_text && <em> (matched a recorded variation)</em>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {suggestionsQ.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : open.length === 0 ? (
        <p className="text-xs text-muted-foreground italic" data-testid="no-claim-suggestions">
          No claim links awaiting review.
        </p>
      ) : (
        <div className="space-y-2">
          {open.map((s) => (
            <div key={s.id} className="rounded-md border border-border bg-card p-3"
              data-testid={`claim-link-suggestion-${s.claim_id}`}>
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <Badge variant="outline" className={TYPE_CLASSES[s.claim_type] ?? ""}>{s.claim_type}</Badge>
                <Badge variant="outline" className="bg-amber-100 text-amber-800 border-amber-200">
                  {Math.round(s.confidence * 100)}% match · verify
                </Badge>
                {s.matched_variation_text && (
                  <Badge variant="outline" className="bg-slate-100 text-slate-700 border-slate-200">
                    matched a variation
                  </Badge>
                )}
                {s.page != null && <span className="text-xs text-muted-foreground">p.{s.page}</span>}
              </div>
              <div className="text-sm">{s.claim_text}</div>
              {s.matched_variation_text && (
                <div className="text-xs text-muted-foreground mt-1">
                  Variation matched: "{s.matched_variation_text}"
                </div>
              )}
              {s.matched_snippet && (
                <div className="text-xs text-muted-foreground mt-1 italic">"…{s.matched_snippet}…"</div>
              )}
              {canEdit && (
                <div className="flex items-center gap-2 mt-2">
                  <Button size="sm" className="h-7 text-xs"
                    disabled={accept.isPending}
                    onClick={() => accept.mutate(s.claim_id)}
                    data-testid={`btn-accept-claim-suggestion-${s.claim_id}`}>
                    <Link2 className="h-3 w-3 mr-1" /> Link claim
                  </Button>
                  <Button size="sm" variant="ghost" className="h-7 text-xs"
                    disabled={dismiss.isPending}
                    onClick={() => dismiss.mutate(s.claim_id)}
                    data-testid={`btn-dismiss-claim-suggestion-${s.claim_id}`}>
                    <X className="h-3 w-3 mr-1" /> Dismiss
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ClaimScanDialog({
  documentId, onClose, onAccepted,
}: {
  documentId: number;
  onClose: () => void;
  onAccepted: () => void;
}) {
  const { toast } = useToast();
  const [result, setResult] = useState<ScanResult | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [accepted, setAccepted] = useState<Set<string>>(new Set());

  const scan = useMutation({
    mutationFn: () => apiPost<ScanResult>(`/api/documents/${documentId}/auto-claim-scan`, {}),
    onSuccess: (r) => {
      setResult(r);
      setDismissed(new Set());
      setAccepted(new Set());
    },
    onError: (e: Error) => toast({ title: "Scan failed", description: e.message, variant: "destructive" }),
  });

  const accept = useMutation({
    mutationFn: (s: ScanSuggestion) =>
      apiPost(`/api/documents/${documentId}/claim-anchors`, {
        asset_id: s.asset_id,
        page: s.page,
        claim_id: s.claim_id,
        geometry_json: s.geometry,
      }),
    onSuccess: (_r, s) => {
      setAccepted((prev) => new Set(prev).add(suggestionKey(s)));
      onAccepted();
      toast({ title: "Claim anchored", description: `Page ${s.page} of ${s.asset_file_name}` });
    },
    onError: (e: Error) => toast({ title: "Failed", description: friendlyClaimAnchorError(e), variant: "destructive" }),
  });

  
  const visible = (result?.suggestions ?? []).filter((s) => !dismissed.has(suggestionKey(s)));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl" data-testid="dialog-claim-scan">
        <DialogHeader>
          <DialogTitle>Scan for Claims</DialogTitle>
          <DialogDescription>
            Scans this document's PDF assets for text matching approved claims in scope. Nothing is
            linked automatically - review each suggestion and accept or dismiss it.
          </DialogDescription>
        </DialogHeader>

        {!result && (
          <div className="flex flex-col items-center gap-3 py-8">
            <Button onClick={() => scan.mutate()} disabled={scan.isPending} className="gap-1.5" data-testid="btn-run-scan">
              {scan.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />}
              {scan.isPending ? "Scanning…" : "Run Scan"}
            </Button>
            <p className="text-xs text-muted-foreground">Only viewable PDF renditions are scanned. Re-running is safe - existing links are never duplicated.</p>
          </div>
        )}

        {result && (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span data-testid="scan-summary">
                Scanned {result.scanned_assets} PDF{result.scanned_assets === 1 ? "" : "s"} against {result.claims_considered} approved claim{result.claims_considered === 1 ? "" : "s"} · {visible.length} suggestion{visible.length === 1 ? "" : "s"}
                {result.scanned_file_names && result.scanned_file_names.length > 0 && (
                  <> ({result.scanned_file_names.join(", ")})</>
                )}
              </span>
              <Button variant="ghost" size="sm" onClick={() => scan.mutate()} disabled={scan.isPending} className="gap-1 h-7">
                {scan.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />} Re-scan
              </Button>
            </div>
            {result.skipped_assets.length > 0 && (
              <div className="rounded-md border border-yellow-300 bg-yellow-50 p-2 text-xs text-yellow-900">
                Skipped non-PDF assets (scan still runs on every PDF in this document):{" "}
                {result.skipped_assets.map((a) => {
                  const why =
                    a.reason === "no_pdf_rendition" ? "not a PDF"
                    : a.reason === "extraction_failed" ? "PDF text extraction failed"
                    : a.reason === "time_budget_exceeded" ? "time budget exceeded"
                    : a.reason;
                  return `${a.file_name} (${why})`;
                }).join("; ")}
              </div>
            )}
            <div className="max-h-[26rem] overflow-y-auto space-y-2">
              {visible.length === 0 ? (
                <p className="text-sm text-muted-foreground italic p-4 text-center">No claim text found in the scanned assets.</p>
              ) : visible.map((s) => {
                const key = suggestionKey(s);
                const done = accepted.has(key) || s.already_anchored;
                const lowConfidence = s.confidence < 0.85;
                return (
                  <div key={key} className={`rounded-md border p-3 ${done ? "border-emerald-300 bg-emerald-50/50" : "border-border bg-card"}`} data-testid={`scan-suggestion-${key}`}>
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <Badge variant="outline" className={TYPE_CLASSES[s.claim_type] ?? ""}>{s.claim_type}</Badge>
                      <Badge variant="outline" className={lowConfidence ? "bg-amber-100 text-amber-800 border-amber-200" : "bg-emerald-100 text-emerald-800 border-emerald-200"}>
                        {Math.round(s.confidence * 100)}% match{lowConfidence ? " · verify" : ""}
                      </Badge>
                      <span className="text-xs text-muted-foreground">{s.asset_file_name} · p.{s.page}</span>
                      {s.already_linked && !done && (
                        <Badge variant="outline" className="bg-slate-100 text-slate-600 border-slate-200">already linked</Badge>
                      )}
                      {done && (
                        <Badge variant="outline" className="bg-emerald-100 text-emerald-800 border-emerald-200">anchored</Badge>
                      )}
                    </div>
                    <div className="text-sm">{s.claim_text}</div>
                    <div className="text-xs text-muted-foreground mt-1 italic">"…{s.matched_snippet}…"</div>
                    {lowConfidence && !done && (
                      <div className="mt-1 flex items-center gap-1 text-xs text-amber-700">
                        <AlertTriangle className="h-3.5 w-3.5" /> Low-confidence match - open the asset and verify before accepting.
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-2">
                      <Button
                        size="sm" className="h-7 gap-1"
                        disabled={done || accept.isPending}
                        onClick={() => accept.mutate(s)}
                        data-testid={`btn-accept-${key}`}
                      >
                        <Link2 className="h-3.5 w-3.5" /> {done ? "Anchored" : "Accept"}
                      </Button>
                      {!done && (
                        <Button
                          size="sm" variant="ghost" className="h-7"
                          onClick={() => setDismissed((prev) => new Set(prev).add(key))}
                          data-testid={`btn-dismiss-${key}`}
                        >
                          Dismiss
                        </Button>
                      )}
                      <a
                        href={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/asset-view/${s.asset_id}?page=${s.page}`}
                        target="_blank" rel="noopener noreferrer"
                        className="text-xs text-primary underline ml-auto"
                      >
                        Open in viewer
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ClaimPickerDialog({
  linkedIds, onClose, onPick, brandId = null,
}: {
  linkedIds: Set<number>;
  onClose: () => void;
  onPick: (claimId: number) => void;
  /**
   * When set (Link Claim on an asset), only same-brand + global claims are
   * listed so POST /claim-anchors does not 400 with claim_out_of_scope.
   * Claims tab "Add Claim" omits this — that endpoint allows any approved claim.
   */
  brandId?: number | null;
}) {
  const [search, setSearch] = useState("");
  const claimsQ = useQuery({
    queryKey: ["admin", "claims"],
    queryFn: () => apiFetch<AvailableClaim[]>("/api/admin/claims"),
  });

  const filtered = useMemo(() => {
    let list = (claimsQ.data ?? []).filter((c) => c.approval_status === "approved" && !linkedIds.has(c.id));
    if (brandId != null) {
      list = list.filter((c) => c.brand_id == null || c.brand_id === brandId);
    }
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) =>
      c.claim_text.toLowerCase().includes(q) ||
      (c.brand_name ?? "").toLowerCase().includes(q),
    );
  }, [claimsQ.data, search, linkedIds, brandId]);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl" data-testid="dialog-claim-picker">
        <DialogHeader>
          <DialogTitle>Add Claim</DialogTitle>
          <DialogDescription>
            Only approved claims can be linked. Adding an efficacy claim will surface its required paired safety claims.
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Search approved claims…"
            value={search} onChange={(e) => setSearch(e.target.value)}
            className="pl-8" data-testid="input-search-picker"
          />
        </div>
        <div className="max-h-96 overflow-y-auto space-y-2 mt-2">
          {claimsQ.isLoading ? (
            <p className="text-sm text-muted-foreground p-4">Loading…</p>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground italic p-4">
              {brandId != null
                ? "No approved claims for this document's brand."
                : "No matching approved claims."}
            </p>
          ) : filtered.map((c) => (
            <button key={c.id} onClick={() => onPick(c.id)}
              className="w-full text-left rounded-md border border-border bg-card p-3 hover:bg-muted/40 transition-colors"
              data-testid={`pick-claim-${c.id}`}>
              <div className="flex items-center gap-2 mb-1">
                <Badge variant="outline" className={TYPE_CLASSES[c.claim_type]}>{c.claim_type}</Badge>
                {c.brand_name && <span className="text-xs text-muted-foreground">{c.brand_name}</span>}
              </div>
              <div className="text-sm">{c.claim_text}</div>
            </button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
