import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, ArrowUp, ArrowDown, Check, X, AlertTriangle, FileText, Link2, Shield, Beaker, Send, Loader2, Eye, EyeOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { DocumentPicker } from "@/components/documents/document-picker";
import { apiFetch, apiPost } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

const CLAIM_APPROVER_ROLES = new Set(["medical-reviewer", "tenant-admin"]);

interface ClaimReference {
  id: number;
  ref_type: "document" | "pi_section";
  ref_document_id: number | null;
  ref_pi_section_id: number | null;
  version_label: string | null;
  sort_order: number;
  title: string | null;
  document_number: string | null;
  section_code: string | null;
}

/** Roadmap #25 — one of up to 9 alternative wordings of the SAME claim. */
interface ClaimTextVariation {
  id: number;
  variant_text: string;
  order_index: number;
}

/** Roadmap #25 — a market-specific version of a claim, with its OWN approval
 *  lifecycle (approved in the US does not mean approved in Brazil). */
interface ClaimLocalization {
  id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  localized_text: string;
  approval_status: "draft" | "under_review" | "approved" | "withdrawn";
  approved_at: string | null;
  withdrawn_at: string | null;
  withdrawn_reason: string | null;
  requires_update: boolean;
  created_at: string;
}

interface IndicationOption {
  id: number;
  molecule_id: number;
  code: string;
  label: string;
  is_active: number;
}

interface ClaimDetail {
  id: number;
  name: string | null;
  claim_text: string;
  claim_type: "efficacy" | "safety" | "patient_population" | "mechanism" | "comparative";
  brand_id: number | null; molecule_id: number | null;
  brand_name: string | null; molecule_name: string | null;
  approval_status: "draft" | "under_review" | "approved" | "withdrawn" | "expired";
  approved_at: string | null; expires_at: string | null;
  withdrawn_at: string | null; withdrawn_reason: string | null;
  version: number;
  created_at: string;
  pi_section_links: { id: number; pi_section_id: number; section_name: string; section_code: string | null; pi_document_id: number; pi_document_version: string | null; page_reference: string | null }[];
  pairings: { pairing_id: number; claim_id: number; claim_text: string; claim_type: string; approval_status: string; direction: string }[];
  references?: ClaimReference[];
  // Roadmap #25 (migration 071).
  text_variations?: ClaimTextVariation[];
  localizations?: ClaimLocalization[];
  indication_id: number | null;
  indication_code: string | null;
  indication_label: string | null;
  usage?: { id: number; document_number: string; title: string; current_stage_name: string }[];
  history?: { id: number; approver_name_snapshot: string; approver_email_snapshot?: string; intent?: string; meaning?: string; statement_text?: string; acted_at: string; comment: string | null }[];
}

const STATUS_CLASSES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700 border-slate-200",
  under_review: "bg-blue-100 text-blue-800 border-blue-200",
  approved: "bg-green-100 text-green-800 border-green-200",
  withdrawn: "bg-red-100 text-red-800 border-red-200",
  expired: "bg-amber-100 text-amber-900 border-amber-200",
};

const TYPE_CLASSES: Record<string, string> = {
  efficacy: "bg-indigo-100 text-indigo-800 border-indigo-200",
  safety: "bg-rose-100 text-rose-800 border-rose-200",
  patient_population: "bg-teal-100 text-teal-800 border-teal-200",
  mechanism: "bg-purple-100 text-purple-800 border-purple-200",
  comparative: "bg-slate-100 text-slate-700 border-slate-200",
};

function fmtDateTime(iso: string | null): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : iso;
}

type ActionMode = "submit" | "approve" | "reject" | "withdraw" | null;

export default function ClaimDetailPage() {
  const { id } = useParams<{ id: string }>();
  const claimId = Number(id);
  const qc = useQueryClient();
  const { user } = useAuth();
  const { toast } = useToast();
  const [action, setAction] = useState<ActionMode>(null);

  const claimQ = useQuery({
    queryKey: ["admin", "claims", claimId],
    queryFn: () => apiFetch<ClaimDetail>(`/api/admin/claims/${claimId}`),
    enabled: Number.isFinite(claimId),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["admin", "claims"] });
    qc.invalidateQueries({ queryKey: ["admin", "claims", claimId] });
  };

  if (claimQ.isLoading) return <div className="p-8 text-sm text-muted-foreground">Loading…</div>;
  if (claimQ.isError || !claimQ.data) return <div className="p-8 text-sm text-destructive">Claim not found</div>;

  const c = claimQ.data;
  const canApproveClaims = (user?.roles ?? []).some((role) => CLAIM_APPROVER_ROLES.has(role));

  return (
    <div className="p-8 max-w-5xl">
      <div className="mb-4">
        <Link to="/app/admin/claims" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> Back to Claims
        </Link>
      </div>

      {/* Header */}
      <div className="grid grid-cols-3 gap-6">
        <div className="col-span-2">
          <div className="flex items-center gap-2 mb-2">
            <Badge variant="outline" className={TYPE_CLASSES[c.claim_type]}>
              {c.claim_type === "efficacy" ? <Beaker className="h-3 w-3 mr-1" /> :
               c.claim_type === "safety" ? <AlertTriangle className="h-3 w-3 mr-1" /> :
               <Shield className="h-3 w-3 mr-1" />}
              {c.claim_type}
            </Badge>
            <Badge variant="outline" className={STATUS_CLASSES[c.approval_status]} data-testid="badge-status">
              {c.approval_status.replace("_", " ")}
            </Badge>
            <span className="text-xs text-muted-foreground">v{c.version}</span>
          </div>
          {c.name && <div className="text-xs font-semibold text-muted-foreground mb-1" data-testid="text-claim-name">{c.name}</div>}
          <h1 className="text-lg font-semibold leading-snug" data-testid="text-claim">{c.claim_text}</h1>
          <div className="flex items-center gap-3 mt-3 text-xs text-muted-foreground">
            {c.brand_name && <span><strong className="text-foreground">{c.brand_name}</strong></span>}
            {c.molecule_name && <span>· {c.molecule_name}</span>}
            <span>· Created {fmtDateTime(c.created_at)}</span>
            {c.approved_at && <span>· Approved {fmtDateTime(c.approved_at)}</span>}
            {c.expires_at && <span>· Expires {fmtDateTime(c.expires_at)}</span>}
          </div>
          {c.approval_status === "withdrawn" && c.withdrawn_reason && (
            <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900">
              <strong>Withdrawn:</strong> {c.withdrawn_reason}
            </div>
          )}
          <IndicationPicker key={c.id} claim={c} onSaved={invalidate} />
        </div>

        {/* Right rail - actions */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Actions</h3>
          {c.approval_status === "draft" && (
            <Button className="w-full justify-start gap-2" onClick={() => setAction("submit")} data-testid="btn-submit">
              <Send className="h-4 w-4" /> Submit for Review
            </Button>
          )}
          {c.approval_status === "under_review" && canApproveClaims && (
            <>
              <Button className="w-full justify-start gap-2" onClick={() => setAction("approve")} data-testid="btn-approve">
                <Check className="h-4 w-4" /> Approve
              </Button>
              <Button variant="outline" className="w-full justify-start gap-2" onClick={() => setAction("reject")} data-testid="btn-reject">
                <X className="h-4 w-4" /> Reject
              </Button>
            </>
          )}
          {c.approval_status === "under_review" && !canApproveClaims && (
            <p className="text-xs text-muted-foreground">
              Awaiting Medical Reviewer or Tenant Admin approval.
            </p>
          )}
          {c.approval_status === "approved" && canApproveClaims && (
            <Button variant="outline" className="w-full justify-start gap-2 text-red-700 border-red-200 hover:bg-red-50"
              onClick={() => setAction("withdraw")} data-testid="btn-withdraw">
              <AlertTriangle className="h-4 w-4" /> Withdraw
            </Button>
          )}
          {c.approval_status === "approved" && !canApproveClaims && (
            <p className="text-xs text-muted-foreground">
              Only Medical Reviewers or Tenant Admins can withdraw approved claims.
            </p>
          )}
          {(c.approval_status === "withdrawn" || c.approval_status === "expired") && (
            <p className="text-xs text-muted-foreground">No actions available - claim is {c.approval_status}.</p>
          )}
        </div>
      </div>

      {/* Tabs */}
      <Tabs defaultValue="pi" className="mt-8">
        <TabsList>
          <TabsTrigger value="pi">PI Linkage ({c.pi_section_links?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="pairings">Pairings ({c.pairings?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="references">References ({c.references?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="variations" data-testid="tab-variations">
            Variations ({c.text_variations?.length ?? 0})
          </TabsTrigger>
          <TabsTrigger value="localizations" data-testid="tab-localizations">
            Markets ({c.localizations?.length ?? 0})
          </TabsTrigger>
          <TabsTrigger value="usage">Document Usage ({c.usage?.length ?? 0})</TabsTrigger>
          <TabsTrigger value="approvals">Approvals ({c.history?.length ?? 0})</TabsTrigger>
        </TabsList>

        <TabsContent value="pi" className="mt-4">
          {/* key forces remount on claim navigation so drafts never carry over */}
          <PiLinkageEditor key={c.id} claim={c} onSaved={invalidate} />
        </TabsContent>

        <TabsContent value="pairings" className="mt-4">
          {/* key forces remount on claim navigation so drafts never carry over */}
          <PairingsEditor key={c.id} claim={c} onSaved={invalidate} />
        </TabsContent>

        <TabsContent value="references" className="mt-4">
          {/* key forces remount on claim navigation so drafts never carry over */}
          <ReferencesEditor key={c.id} claim={c} onSaved={invalidate} />
        </TabsContent>

        <TabsContent value="variations" className="mt-4">
          {/* key forces remount on claim navigation so drafts never carry over */}
          <TextVariationsEditor key={c.id} claim={c} onSaved={invalidate} />
        </TabsContent>

        <TabsContent value="localizations" className="mt-4">
          <LocalizationsEditor key={c.id} claim={c} user={user} onSaved={invalidate} />
        </TabsContent>

        <TabsContent value="usage" className="mt-4">
          {!c.usage?.length ? (
            <p className="text-sm text-muted-foreground italic">Not used in any documents yet.</p>
          ) : (
            <div className="space-y-2">
              {c.usage.map((d) => (
                <Link key={d.id} to={`/app/documents/${d.id}`}
                  className="rounded-md border border-border bg-card p-3 flex items-center gap-3 hover:bg-muted/40 block">
                  <FileText className="h-4 w-4 text-muted-foreground" />
                  <div className="flex-1">
                    <div className="text-sm font-medium">{d.document_number} - {d.title}</div>
                    <div className="text-xs text-muted-foreground">Stage: {d.current_stage_name}</div>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="approvals" className="mt-4">
          {!c.history?.length ? (
            <p className="text-sm text-muted-foreground italic">No approval actions yet.</p>
          ) : (
            <div className="space-y-2">
              {c.history.map((a) => (
                <div key={a.id} className="rounded-md border border-border bg-card p-3">
                  <div className="flex items-center gap-2 mb-1">
                    {a.intent && <Badge variant="outline" className={
                      a.intent === "approve" ? "bg-green-100 text-green-800 border-green-200" :
                      a.intent === "reject" ? "bg-red-100 text-red-800 border-red-200" :
                      "bg-slate-100 text-slate-700 border-slate-200"
                    }>{a.intent}</Badge>}
                    {a.meaning && <Badge variant="outline">{a.meaning}</Badge>}
                    <span className="text-xs text-muted-foreground ml-auto">{fmtDateTime(a.acted_at)}</span>
                  </div>
                  <div className="text-sm">
                    <strong>{a.approver_name_snapshot}</strong>
                    {a.approver_email_snapshot && <span className="text-muted-foreground"> &lt;{a.approver_email_snapshot}&gt;</span>}
                  </div>
                  {a.statement_text && <div className="text-xs text-muted-foreground italic mt-1">"{a.statement_text}"</div>}
                  {a.comment && <div className="text-xs mt-2 p-2 rounded bg-muted/40">{a.comment}</div>}
                </div>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      {action && (
        <ActionDialog
          mode={action}
          claim={c}
          user={user}
          onClose={() => setAction(null)}
          onSuccess={() => { invalidate(); setAction(null); }}
        />
      )}
    </div>
  );
}

interface DocOption { id: number; document_number: string; title: string }
/** Matches GET /api/admin/reference/pi-documents */
interface PiDocOption {
  id: number;
  brand_id: number | null;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  status: string;
  sections: { id: number; section_code: string | null; section_name: string }[];
}

type DraftRef = {
  key: string;
  ref_type: "document" | "pi_section";
  ref_document_id: number | null;
  ref_pi_section_id: number | null;
  version_label: string;
  label: string;
};

// PUT /api/admin/claims/:id replaces pi_section_links and paired_claim_ids
// wholesale (see writeRelations in claims.ts), so every save from either
// editor below must resend the claim's other fields unchanged -- omitting
// them would silently wipe them.
function unchangedClaimFields(claim: ClaimDetail) {
  return {
    claim_text: claim.claim_text,
    claim_type: claim.claim_type,
    brand_id: claim.brand_id,
    molecule_id: claim.molecule_id,
  };
}

type PiLinkDraft = {
  key: string;
  pi_section_id: number;
  page_reference: string;
  pi_document_id: number;
  pi_document_version: string | null;
  label: string;
};

// CMS-170: PI Linkage is mandatory at claim creation but, until this fix,
// had no way to add/remove links afterward -- the same "no second entry
// point" gap as Pairings below. Modeled on the same draft/dirty/save shape
// as ReferencesEditor.
function PiLinkageEditor({ claim, onSaved }: { claim: ClaimDetail; onSaved: () => void }) {
  const { toast } = useToast();
  const editable = claim.approval_status === "draft" || claim.approval_status === "under_review";
  const [drafts, setDrafts] = useState<PiLinkDraft[]>(() =>
    (claim.pi_section_links ?? []).map((l) => ({
      key: `existing-${l.id}`,
      pi_section_id: l.pi_section_id,
      page_reference: l.page_reference ?? "",
      pi_document_id: l.pi_document_id,
      pi_document_version: l.pi_document_version,
      label: `${l.section_code ? `${l.section_code} - ` : ""}${l.section_name}`,
    })),
  );
  const [dirty, setDirty] = useState(false);
  const [addId, setAddId] = useState<string>("");
  // CMS-177: the "add" picker defaults to this claim's own brand + global
  // (brand_id == null) PI docs, with an escape hatch for genuine cross-brand
  // search -- same null-tolerant rule as claims-new.tsx's eligiblePiDocs.
  const [showAllBrands, setShowAllBrands] = useState(false);
  const [filterText, setFilterText] = useState("");

  const piDocsQ = useQuery({
    queryKey: ["pi-documents"],
    queryFn: () => apiFetch<PiDocOption[]>("/api/admin/reference/pi-documents"),
    enabled: editable,
  });

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/claims/${claim.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...unchangedClaimFields(claim),
          paired_claim_ids: (claim.pairings ?? []).map((p) => p.claim_id),
          pi_section_links: drafts.map((d) => ({
            pi_section_id: d.pi_section_id,
            page_reference: d.page_reference.trim() || null,
          })),
        }),
      }),
    onSuccess: () => { toast({ title: "PI linkage saved" }); setDirty(false); onSaved(); },
    onError: (e: Error) => toast({ title: "Failed to save PI linkage", description: e.message, variant: "destructive" }),
  });

  const addLink = () => {
    if (!addId) return;
    const [pdId, secId] = addId.split(":").map(Number);
    const pd = (piDocsQ.data ?? []).find((p) => p.id === pdId);
    const sec = pd?.sections.find((s) => s.id === secId);
    if (!pd || !sec) return;
    setDrafts((cur) => [...cur, {
      key: `new-${sec.id}-${Date.now()}`,
      pi_section_id: sec.id,
      page_reference: "",
      pi_document_id: pd.id,
      pi_document_version: pd.version,
      label: `${sec.section_code ? `${sec.section_code} - ` : ""}${sec.section_name} · ${pd.brand_name ?? "PI"}${pd.country_code ? ` (${pd.country_code})` : ""}`,
    }]);
    setAddId("");
    setDirty(true);
  };

  const linkedSectionIds = new Set(drafts.map((d) => d.pi_section_id));

  // Brand-scoped, grouped, filtered candidate list for the "add" picker.
  const scopedPiDocs = (piDocsQ.data ?? []).filter((pd) =>
    pd.status === "active" &&
    (showAllBrands || pd.brand_id == null || pd.brand_id === claim.brand_id),
  );
  const filterQ = filterText.trim().toLowerCase();
  const piGroups = scopedPiDocs
    .map((pd) => ({
      pd,
      sections: pd.sections.filter((s) =>
        !linkedSectionIds.has(s.id) &&
        (!filterQ ||
          s.section_name.toLowerCase().includes(filterQ) ||
          (s.section_code ?? "").toLowerCase().includes(filterQ) ||
          (pd.brand_name ?? "").toLowerCase().includes(filterQ)),
      ),
    }))
    .filter((g) => g.sections.length > 0);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        PI sections that substantiate this claim. At least one link is required — a claim can't be submitted without one.
      </p>

      {drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">No PI sections linked.</p>
      ) : (
        <div className="space-y-2">
          {drafts.map((d, i) => (
            <div key={d.key} className="rounded-md border border-border bg-card p-3 flex items-center gap-3" data-testid={`pi-link-row-${i}`}>
              <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm">
                  {/* CMS-80: link to the PI in the PI Documents list, same
                      highlight deep-link as the asset viewer's claim card.
                      Opens in its own popup window so the claim page stays
                      put -- a plain target="_blank" anchor can't be sized,
                      so this needs a real window.open like AssetsTab.tsx's
                      openAssetPageView. */}
                  <a
                    href={`/app/admin/reference/pi-documents?highlight=${d.pi_document_id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      window.open(
                        e.currentTarget.href,
                        "_blank",
                        `width=${window.screen.availWidth},height=${window.screen.availHeight},left=0,top=0,resizable=yes,scrollbars=yes,noopener,noreferrer`,
                      );
                    }}
                    className="hover:underline hover:text-primary cursor-pointer"
                  >
                    PI Doc #{d.pi_document_id}{d.pi_document_version ? ` v${d.pi_document_version}` : ""}
                  </a>
                  {" - "}{d.label}
                </div>
              </div>
              {editable ? (
                <>
                  <Input
                    placeholder="page ref"
                    value={d.page_reference}
                    onChange={(e) => {
                      const v = e.target.value;
                      setDrafts((cur) => cur.map((x, xi) => (xi === i ? { ...x, page_reference: v } : x)));
                      setDirty(true);
                    }}
                    className="h-7 w-24 text-xs"
                    data-testid={`pi-link-page-${i}`}
                  />
                  <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-600"
                    onClick={() => { setDrafts((cur) => cur.filter((_, xi) => xi !== i)); setDirty(true); }}
                    data-testid={`pi-link-remove-${i}`}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </>
              ) : (
                d.page_reference && <div className="text-xs text-muted-foreground shrink-0">Page: {d.page_reference}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {editable && (
        <>
          <div className="rounded-md border border-dashed border-border p-3 space-y-2">
            <div className="flex items-center gap-2">
              <Input
                placeholder="Filter by section, code, or brand…"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                className="h-8 flex-1 text-xs"
                data-testid="input-pi-link-filter"
              />
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap cursor-pointer">
                <input
                  type="checkbox"
                  checked={showAllBrands}
                  onChange={(e) => setShowAllBrands(e.target.checked)}
                  data-testid="checkbox-pi-link-all-brands"
                />
                Show all brands
              </label>
            </div>
            <div className="flex items-center gap-2">
              <select
                className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                value={addId}
                onChange={(e) => setAddId(e.target.value)}
                data-testid="select-pi-link-target"
              >
                <option value="">Select a PI section…</option>
                {piGroups.map(({ pd, sections }) => (
                  <optgroup
                    key={pd.id}
                    label={`${pd.brand_name ?? "Unbranded PI"}${pd.country_code ? ` · ${pd.country_code}` : ""} v${pd.version}`}
                  >
                    {sections.map((s) => (
                      <option key={`${pd.id}:${s.id}`} value={`${pd.id}:${s.id}`}>
                        {s.section_code ? `${s.section_code} ` : ""}{s.section_name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <Button variant="outline" size="sm" onClick={addLink} disabled={!addId} data-testid="btn-add-pi-link">Add</Button>
            </div>
            {piGroups.length === 0 && (
              <p className="text-xs text-muted-foreground italic">
                No matching PI sections{!showAllBrands && claim.brand_name ? ` for ${claim.brand_name}` : ""}.
              </p>
            )}
          </div>

          <div className="flex justify-end">
            <Button
              onClick={() => save.mutate()}
              disabled={!dirty || drafts.length === 0 || save.isPending}
              data-testid="btn-save-pi-links"
            >
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save PI Linkage"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

type PairingDraft = { claim_id: number; claim_text: string; claim_type: string; approval_status: string };

// CMS-170: the New Claim wizard promises "you can add pairings later," but
// the Pairings tab was read-only -- no way back in once the wizard closed.
// Modeled on the same draft/dirty/save shape as ReferencesEditor.
function PairingsEditor({ claim, onSaved }: { claim: ClaimDetail; onSaved: () => void }) {
  const { toast } = useToast();
  const editable = claim.approval_status === "draft" || claim.approval_status === "under_review";
  // Only efficacy/safety claims pair (backend rejects paired_claim_ids
  // otherwise) -- matches the wizard's own showPairingStep condition.
  const wantType = claim.claim_type === "efficacy" ? "safety" : claim.claim_type === "safety" ? "efficacy" : null;

  const [drafts, setDrafts] = useState<PairingDraft[]>(() =>
    (claim.pairings ?? []).map((p) => ({
      claim_id: p.claim_id, claim_text: p.claim_text, claim_type: p.claim_type, approval_status: p.approval_status,
    })),
  );
  const [dirty, setDirty] = useState(false);
  const [addId, setAddId] = useState<string>("");
  const [pairingPickerOpen, setPairingPickerOpen] = useState(false);
  // CMS-177: the "add" picker defaults to this claim's own brand + global
  // (brand_id == null) claims, with an escape hatch for genuine cross-brand
  // search -- same null-tolerant rule as claims-new.tsx's eligiblePiDocs.
  const [showAllBrands, setShowAllBrands] = useState(false);
  const [filterText, setFilterText] = useState("");

  // Candidates: approved claims of the opposite type, same filter the
  // wizard's own pairingCandidates uses -- minus the current claim and
  // anything already in the draft list.
  const candidatesQ = useQuery({
    queryKey: ["admin", "claims", "pairing-candidates"],
    queryFn: () => apiFetch<{ id: number; claim_text: string; claim_type: string; approval_status: string; brand_id: number | null; brand_name: string | null }[]>("/api/admin/claims"),
    enabled: editable && wantType != null,
  });
  const candidates = (candidatesQ.data ?? []).filter((c) =>
    c.claim_type === wantType && c.approval_status === "approved" &&
    c.id !== claim.id && !drafts.some((d) => d.claim_id === c.id) &&
    (showAllBrands || c.brand_id == null || c.brand_id === claim.brand_id),
  );
  const filterQ = filterText.trim().toLowerCase();
  const filteredCandidates = !filterQ ? candidates : candidates.filter((c) =>
    c.claim_text.toLowerCase().includes(filterQ) || (c.brand_name ?? "").toLowerCase().includes(filterQ),
  );
  const selectedCandidate = (candidatesQ.data ?? []).find((c) => c.id === Number(addId));
  // Grouped by brand for the <optgroup>-rendered picker below.
  const pairingGroups = useMemo(() => {
    const byBrand = new Map<string, typeof filteredCandidates>();
    for (const c of filteredCandidates) {
      const label = c.brand_name ?? "Unbranded";
      const list = byBrand.get(label);
      if (list) list.push(c); else byBrand.set(label, [c]);
    }
    return [...byBrand.entries()];
  }, [filteredCandidates]);

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/claims/${claim.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...unchangedClaimFields(claim),
          pi_section_links: (claim.pi_section_links ?? []).map((l) => ({
            pi_section_id: l.pi_section_id, page_reference: l.page_reference,
          })),
          paired_claim_ids: drafts.map((d) => d.claim_id),
        }),
      }),
    onSuccess: () => { toast({ title: "Pairings saved" }); setDirty(false); onSaved(); },
    onError: (e: Error) => toast({ title: "Failed to save pairings", description: e.message, variant: "destructive" }),
  });

  const addPairing = () => {
    if (!addId) return;
    const c = (candidatesQ.data ?? []).find((x) => x.id === Number(addId));
    if (!c) return;
    setDrafts((cur) => [...cur, { claim_id: c.id, claim_text: c.claim_text, claim_type: c.claim_type, approval_status: c.approval_status }]);
    setAddId("");
    setDirty(true);
  };

  return (
    <div className="space-y-4">
      {drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">No pairings.</p>
      ) : (
        <div className="space-y-2">
          {drafts.map((p, i) => (
            <div key={p.claim_id} className="rounded-md border border-border bg-card p-3 flex items-start gap-3" data-testid={`pairing-row-${i}`}>
              <Link2 className="h-4 w-4 text-muted-foreground mt-1" />
              <div className="flex-1">
                <div className="flex items-center gap-2 mb-1">
                  <Badge variant="outline" className={TYPE_CLASSES[p.claim_type]}>{p.claim_type}</Badge>
                  <Badge variant="outline" className={STATUS_CLASSES[p.approval_status]}>{p.approval_status.replace("_", " ")}</Badge>
                </div>
                <div className="text-sm">{p.claim_text}</div>
              </div>
              <Link to={`/app/admin/claims/${p.claim_id}`}>
                <Button variant="ghost" size="sm">View</Button>
              </Link>
              {editable && (
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-600"
                  onClick={() => { setDrafts((cur) => cur.filter((x) => x.claim_id !== p.claim_id)); setDirty(true); }}
                  data-testid={`pairing-remove-${i}`}>
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {editable && wantType && (
        <>
          <div className="rounded-md border border-dashed border-border p-3 space-y-2">
            <div className="flex items-center gap-2">
              <Input
                placeholder="Filter by claim text or brand…"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                className="h-8 flex-1 text-xs"
                data-testid="input-pairing-filter"
              />
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap cursor-pointer">
                <input
                  type="checkbox"
                  checked={showAllBrands}
                  onChange={(e) => setShowAllBrands(e.target.checked)}
                  data-testid="checkbox-pairing-all-brands"
                />
                Show all brands
              </label>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
              <div className="relative min-w-0 flex-1" data-testid="pairing-target-picker">
                <button
                  type="button"
                  className="flex min-h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2 py-1.5 text-left text-xs shadow-sm disabled:cursor-not-allowed disabled:opacity-60"
                  onClick={() => setPairingPickerOpen((v) => !v)}
                  disabled={filteredCandidates.length === 0}
                >
                  <span className="min-w-0 flex-1 whitespace-normal break-words">
                    {selectedCandidate?.claim_text ??
                      (filteredCandidates.length === 0 ? `No matching approved ${wantType} claims` : `Select an approved ${wantType} claim...`)}
                  </span>
                  <span className="shrink-0 text-muted-foreground">v</span>
                </button>
                {pairingPickerOpen && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-md border border-border bg-popover p-1 text-xs shadow-lg">
                    {pairingGroups.map(([brandLabel, group]) => (
                      <div key={brandLabel} className="py-1">
                        <div className="sticky top-0 bg-popover px-2 py-1 text-[11px] font-semibold text-muted-foreground">
                          {brandLabel}
                        </div>
                        {group.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className="w-full rounded-sm px-2 py-2 text-left hover:bg-muted focus:bg-muted focus:outline-none"
                            onClick={() => {
                              setAddId(String(c.id));
                              setPairingPickerOpen(false);
                            }}
                          >
                            <span className="block whitespace-normal break-words leading-snug">{c.claim_text}</span>
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <select
                className="hidden"
                value={addId}
                onChange={(e) => setAddId(e.target.value)}
                data-testid="select-pairing-target"
              >
                <option value="">
                  {filteredCandidates.length === 0 ? `No matching approved ${wantType} claims` : `Select an approved ${wantType} claim…`}
                </option>
                {pairingGroups.map(([brandLabel, group]) => (
                  <optgroup key={brandLabel} label={brandLabel}>
                    {group.map((c) => (
                      <option key={c.id} value={String(c.id)}>{c.claim_text}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <Button variant="outline" size="sm" className="sm:shrink-0" onClick={addPairing} disabled={!addId} data-testid="btn-add-pairing">Add</Button>
            </div>
          </div>

          <div className="flex justify-end">
            <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending} data-testid="btn-save-pairings">
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save Pairings"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function ReferencesEditor({ claim, onSaved }: { claim: ClaimDetail; onSaved: () => void }) {
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<DraftRef[]>(() =>
    (claim.references ?? []).map((r) => ({
      key: `existing-${r.id}`,
      ref_type: r.ref_type,
      ref_document_id: r.ref_document_id,
      ref_pi_section_id: r.ref_pi_section_id,
      version_label: r.version_label ?? "",
      label: r.title
        ? `${r.title}${r.document_number ? ` (${r.document_number})` : ""}${r.section_code ? ` (${r.section_code})` : ""}`
        : r.ref_type === "document" ? `Document #${r.ref_document_id}` : `PI section #${r.ref_pi_section_id}`,
    })),
  );
  const [dirty, setDirty] = useState(false);
  const [addType, setAddType] = useState<"document" | "pi_section">("document");
  const [addId, setAddId] = useState<string>("");

  // Server-side type-ahead (DocumentPicker): the picker used to download the
  // whole library unpaged just to fill a <select>.
  const [pickedDoc, setPickedDoc] = useState<DocOption | null>(null);
  const piDocsQ = useQuery({
    queryKey: ["pi-documents"],
    queryFn: () => apiFetch<PiDocOption[]>("/api/admin/reference/pi-documents"),
  });

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/claims/${claim.id}/references`, {
        method: "PUT",
        body: JSON.stringify({
          references: drafts.map((d) => ({
            ref_type: d.ref_type,
            ref_document_id: d.ref_document_id,
            ref_pi_section_id: d.ref_pi_section_id,
            version_label: d.version_label.trim() || null,
          })),
        }),
      }),
    onSuccess: () => { toast({ title: "References saved" }); setDirty(false); onSaved(); },
    onError: (e: Error) => toast({ title: "Failed to save references", description: e.message, variant: "destructive" }),
  });

  const addRef = () => {
    if (!addId) return;
    if (addType === "document") {
      const doc = pickedDoc && pickedDoc.id === Number(addId) ? pickedDoc : null;
      if (!doc) return;
      setDrafts((cur) => [...cur, {
        key: `new-doc-${doc.id}-${Date.now()}`,
        ref_type: "document", ref_document_id: doc.id, ref_pi_section_id: null,
        version_label: "", label: `${doc.title} (${doc.document_number})`,
      }]);
    } else {
      const [pdId, secId] = addId.split(":").map(Number);
      const pd = (piDocsQ.data ?? []).find((p) => p.id === pdId);
      const sec = pd?.sections.find((s) => s.id === secId);
      if (!pd || !sec) return;
      setDrafts((cur) => [...cur, {
        key: `new-sec-${sec.id}-${Date.now()}`,
        ref_type: "pi_section", ref_document_id: null, ref_pi_section_id: sec.id,
        version_label: `v${pd.version}`,
        label: `${sec.section_name}${sec.section_code ? ` (${sec.section_code})` : ""} - ${pd.brand_name ?? "PI"}${pd.country_code ? ` · ${pd.country_code}` : ""}`,
      }]);
    }
    setAddId("");
    setPickedDoc(null);
    setDirty(true);
  };

  const move = (i: number, dir: -1 | 1) => {
    setDrafts((cur) => {
      const next = [...cur];
      const j = i + dir;
      if (j < 0 || j >= next.length) return cur;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    setDirty(true);
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Reference materials that substantiate this claim - shown to reviewers in the document viewer's Claims panel.
      </p>

      {drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">No references attached.</p>
      ) : (
        <div className="space-y-2">
          {drafts.map((d, i) => (
            <div key={d.key} className="rounded-md border border-border bg-card p-3 flex items-center gap-3" data-testid={`ref-row-${i}`}>
              <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm truncate">{d.label}</div>
                <div className="text-[10px] text-muted-foreground uppercase">{d.ref_type === "document" ? "Document" : "PI Section"}</div>
              </div>
              <Input
                placeholder="version label"
                value={d.version_label}
                onChange={(e) => {
                  const v = e.target.value;
                  setDrafts((cur) => cur.map((x, xi) => (xi === i ? { ...x, version_label: v } : x)));
                  setDirty(true);
                }}
                className="h-7 w-32 text-xs"
                data-testid={`ref-version-${i}`}
              />
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 p-0"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                  aria-label="Move reference up"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 p-0"
                  disabled={i === drafts.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label="Move reference down"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-600"
                  onClick={() => { setDrafts((cur) => cur.filter((_, xi) => xi !== i)); setDirty(true); }}
                  data-testid={`ref-remove-${i}`}>
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-md border border-dashed border-border p-3 space-y-2">
        <div className="flex items-center gap-2">
          <select
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={addType}
            onChange={(e) => { setAddType(e.target.value as "document" | "pi_section"); setAddId(""); }}
            data-testid="select-ref-type"
          >
            <option value="document">Document</option>
            <option value="pi_section">PI Section</option>
          </select>
          {addType === "document" ? (
            <div className="min-w-0 flex-1">
              <DocumentPicker
                value={addId}
                onChange={(id, doc) => { setAddId(id); setPickedDoc(doc); }}
                placeholder="Select…"
                className="h-8 text-xs"
                testId="select-ref-target"
              />
            </div>
          ) : (
          <select
            className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            value={addId}
            onChange={(e) => setAddId(e.target.value)}
            data-testid="select-ref-target"
          >
            <option value="">Select…</option>
            {(piDocsQ.data ?? []).filter((pd) => pd.status === "active").flatMap((pd) =>
                  pd.sections.map((s) => (
                    <option key={`${pd.id}:${s.id}`} value={`${pd.id}:${s.id}`}>
                      {pd.brand_name ?? "PI"}{pd.country_code ? ` · ${pd.country_code}` : ""} v{pd.version}
                      {" - "}{s.section_code ? `${s.section_code} ` : ""}{s.section_name}
                    </option>
                  )),
                )}
          </select>
          )}
          <Button variant="outline" size="sm" onClick={addRef} disabled={!addId} data-testid="btn-add-ref">Add</Button>
        </div>
      </div>

      <div className="flex justify-end">
        <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending} data-testid="btn-save-refs">
          {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save References"}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Roadmap #25 — Advanced Claims Library
//
// All three editors below deliberately send PARTIAL bodies to
// PUT /api/admin/claims/:id. That endpoint treats `indication_id` and
// `text_variations` as PATCH-style (an absent key leaves the stored value
// alone) precisely so these editors — and the older PI Linkage / Pairings
// editors, which resend unchangedClaimFields() and know nothing about either
// field — can never wipe each other's work.
// ---------------------------------------------------------------------------

/** Indication linkage. The picker only ever offers indications belonging to
 *  the claim's OWN molecule, which is the same rule the server enforces in
 *  services/claimLibrary.ts — the UI narrows the choice, the server is still
 *  the thing that guarantees it. */
function IndicationPicker({ claim, onSaved }: { claim: ClaimDetail; onSaved: () => void }) {
  const { toast } = useToast();
  const editable = claim.approval_status === "draft" || claim.approval_status === "under_review";

  const indicationsQ = useQuery({
    queryKey: ["admin", "reference", "indications", claim.molecule_id],
    queryFn: () =>
      apiFetch<IndicationOption[]>(
        `/api/admin/reference/indications?include_inactive=1${
          claim.molecule_id != null ? `&molecule_id=${claim.molecule_id}` : ""
        }`,
      ),
    enabled: claim.molecule_id != null,
  });

  const save = useMutation({
    mutationFn: (indicationId: number | null) =>
      apiFetch(`/api/admin/claims/${claim.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...unchangedClaimFields(claim),
          // PI links are replace-strategy on this endpoint, so they must be
          // resent unchanged here exactly as the other editors do.
          pi_section_links: (claim.pi_section_links ?? []).map((l) => ({
            pi_section_id: l.pi_section_id,
            page_reference: l.page_reference,
          })),
          paired_claim_ids: (claim.pairings ?? []).map((p) => p.claim_id),
          indication_id: indicationId,
        }),
      }),
    onSuccess: () => { toast({ title: "Indication updated" }); onSaved(); },
    onError: (e: Error) =>
      toast({ title: "Failed to update indication", description: e.message, variant: "destructive" }),
  });

  if (claim.molecule_id == null) {
    return (
      <div className="mt-3 text-xs text-muted-foreground" data-testid="indication-none">
        Indication: <em>n/a</em> — this claim names no molecule, so it cannot be
        linked to an indication.
      </div>
    );
  }

  return (
    <div className="mt-3 flex items-center gap-2 text-xs" data-testid="indication-picker">
      <span className="text-muted-foreground">Indication:</span>
      {editable ? (
        <select
          className="h-7 rounded-md border border-input bg-background px-2 text-xs"
          value={claim.indication_id == null ? "" : String(claim.indication_id)}
          disabled={save.isPending}
          onChange={(e) => save.mutate(e.target.value === "" ? null : Number(e.target.value))}
          data-testid="select-indication"
        >
          <option value="">Not indication-specific</option>
          {(indicationsQ.data ?? []).map((i) => (
            <option key={i.id} value={String(i.id)}>
              {i.code} — {i.label}{i.is_active === 1 ? "" : " (inactive)"}
            </option>
          ))}
        </select>
      ) : (
        <span className="font-medium" data-testid="text-indication">
          {claim.indication_label
            ? `${claim.indication_code} — ${claim.indication_label}`
            : "Not indication-specific"}
        </span>
      )}
      {save.isPending && <Loader2 className="h-3 w-3 animate-spin" />}
    </div>
  );
}

/** Up to MAX_VARIATIONS alternative wordings of the same claim. The ceiling is
 *  mirrored from services/claimLibrary.ts's MAX_CLAIM_TEXT_VARIATIONS; the
 *  server rejects a 10th regardless of what this form allows. */
const MAX_VARIATIONS = 9;

function TextVariationsEditor({ claim, onSaved }: { claim: ClaimDetail; onSaved: () => void }) {
  const { toast } = useToast();
  const editable = claim.approval_status === "draft" || claim.approval_status === "under_review";
  const [drafts, setDrafts] = useState<{ key: string; text: string }[]>(() =>
    (claim.text_variations ?? []).map((v) => ({ key: `existing-${v.id}`, text: v.variant_text })),
  );
  const [dirty, setDirty] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/claims/${claim.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...unchangedClaimFields(claim),
          pi_section_links: (claim.pi_section_links ?? []).map((l) => ({
            pi_section_id: l.pi_section_id,
            page_reference: l.page_reference,
          })),
          paired_claim_ids: (claim.pairings ?? []).map((p) => p.claim_id),
          text_variations: drafts.map((d) => d.text).filter((t) => t.trim().length > 0),
        }),
      }),
    onSuccess: () => { toast({ title: "Variations saved" }); setDirty(false); onSaved(); },
    onError: (e: Error) =>
      toast({ title: "Failed to save variations", description: e.message, variant: "destructive" }),
  });

  const nonEmpty = drafts.filter((d) => d.text.trim().length > 0).length;

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Alternative wordings of this same claim — paraphrases that carry the same
        substantiation, PI linkage and approval. Used by the automated claim
        scanner when matching document text. Up to {MAX_VARIATIONS} per claim.
      </p>

      {drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground italic" data-testid="variations-empty">
          No text variations recorded.
        </p>
      ) : (
        <div className="space-y-2">
          {drafts.map((d, i) => (
            <div key={d.key} className="rounded-md border border-border bg-card p-3 flex items-start gap-3"
              data-testid={`variation-row-${i}`}>
              <span className="mt-2 text-xs text-muted-foreground w-4 shrink-0">{i + 1}</span>
              <Textarea
                value={d.text}
                disabled={!editable}
                rows={2}
                className="flex-1 text-sm"
                onChange={(e) => {
                  const v = e.target.value;
                  setDrafts((cur) => cur.map((x, xi) => (xi === i ? { ...x, text: v } : x)));
                  setDirty(true);
                }}
                data-testid={`variation-text-${i}`}
              />
              {editable && (
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-600 shrink-0"
                  onClick={() => { setDrafts((cur) => cur.filter((_, xi) => xi !== i)); setDirty(true); }}
                  data-testid={`variation-remove-${i}`}>
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {editable && (
        <div className="flex items-center justify-between">
          <Button
            variant="outline"
            size="sm"
            disabled={drafts.length >= MAX_VARIATIONS}
            onClick={() => {
              setDrafts((cur) => [...cur, { key: `new-${Date.now()}`, text: "" }]);
              setDirty(true);
            }}
            data-testid="btn-add-variation"
          >
            Add variation
          </Button>
          <span className="text-xs text-muted-foreground" data-testid="variation-count">
            {nonEmpty} / {MAX_VARIATIONS}
          </span>
        </div>
      )}

      {!editable && (
        <p className="text-xs text-muted-foreground italic">
          Variations are read-only once the claim is {claim.approval_status}.
        </p>
      )}

      {editable && (
        <div className="flex justify-end">
          <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending}
            data-testid="btn-save-variations">
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save Variations"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Country/language versions. Each row runs its OWN lifecycle, which is why
 *  this editor shows a per-row status badge and per-row actions rather than
 *  inheriting anything from the source claim's status. */
function LocalizationsEditor({
  claim, user, onSaved,
}: {
  claim: ClaimDetail;
  user: { name?: string; email?: string } | null | undefined;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [lang, setLang] = useState("");
  const [langLabel, setLangLabel] = useState("");
  const [country, setCountry] = useState("");
  const [text, setText] = useState("");
  const [pending, setPending] = useState<{ id: number; mode: "approve" | "reject" | "withdraw" } | null>(null);

  const create = useMutation({
    mutationFn: () =>
      apiPost(`/api/admin/claims/${claim.id}/localizations`, {
        target_language_code: lang.trim(),
        target_language_label: langLabel.trim() || lang.trim(),
        target_country_code: country.trim().toUpperCase(),
        localized_text: text.trim(),
      }),
    onSuccess: () => {
      toast({ title: "Localization created", description: "It starts in draft and runs its own approval." });
      setAdding(false); setLang(""); setLangLabel(""); setCountry(""); setText("");
      onSaved();
    },
    onError: (e: Error) =>
      toast({ title: "Failed to create localization", description: e.message, variant: "destructive" }),
  });

  const submit = useMutation({
    mutationFn: (locId: number) =>
      apiPost(`/api/admin/claims/${claim.id}/localizations/${locId}/submit`, {}),
    onSuccess: () => { toast({ title: "Submitted for review" }); onSaved(); },
    onError: (e: Error) =>
      toast({ title: "Failed to submit", description: e.message, variant: "destructive" }),
  });

  const locs = claim.localizations ?? [];

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Country and language versions of this claim. Each one carries its{" "}
        <strong>own</strong> approval status — a claim approved in one market is
        not thereby approved in another.
      </p>

      {locs.length === 0 ? (
        <p className="text-sm text-muted-foreground italic" data-testid="localizations-empty">
          No market-specific versions yet.
        </p>
      ) : (
        <div className="space-y-2">
          {locs.map((l, i) => (
            <div key={l.id} className="rounded-md border border-border bg-card p-3" data-testid={`localization-row-${i}`}>
              <div className="flex items-center gap-2 mb-2">
                <Badge variant="outline">{l.target_country_code}</Badge>
                <span className="text-xs text-muted-foreground">{l.target_language_label} ({l.target_language_code})</span>
                <Badge variant="outline" className={STATUS_CLASSES[l.approval_status]}
                  data-testid={`localization-status-${i}`}>
                  {l.approval_status.replace("_", " ")}
                </Badge>
                {l.requires_update && (
                  <Badge variant="outline" className="bg-amber-100 text-amber-900 border-amber-200">
                    source updated
                  </Badge>
                )}
                <span className="text-xs text-muted-foreground ml-auto">{fmtDateTime(l.created_at)}</span>
              </div>
              <div className="text-sm">{l.localized_text}</div>
              {l.approval_status === "withdrawn" && l.withdrawn_reason && (
                <div className="mt-2 text-xs text-red-800">Withdrawn: {l.withdrawn_reason}</div>
              )}
              <div className="flex items-center gap-2 mt-3">
                {l.approval_status === "draft" && (
                  <Button size="sm" variant="outline" className="h-7 text-xs"
                    disabled={submit.isPending}
                    onClick={() => submit.mutate(l.id)}
                    data-testid={`btn-localization-submit-${i}`}>
                    <Send className="h-3 w-3 mr-1" /> Submit for Review
                  </Button>
                )}
                {l.approval_status === "under_review" && (
                  <>
                    <Button size="sm" variant="outline" className="h-7 text-xs"
                      onClick={() => setPending({ id: l.id, mode: "approve" })}
                      data-testid={`btn-localization-approve-${i}`}>
                      <Check className="h-3 w-3 mr-1" /> Approve
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 text-xs"
                      onClick={() => setPending({ id: l.id, mode: "reject" })}
                      data-testid={`btn-localization-reject-${i}`}>
                      <X className="h-3 w-3 mr-1" /> Reject
                    </Button>
                  </>
                )}
                {l.approval_status === "approved" && (
                  <Button size="sm" variant="outline" className="h-7 text-xs text-red-700 border-red-200"
                    onClick={() => setPending({ id: l.id, mode: "withdraw" })}
                    data-testid={`btn-localization-withdraw-${i}`}>
                    <AlertTriangle className="h-3 w-3 mr-1" /> Withdraw
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {adding ? (
        <div className="rounded-md border border-dashed border-border p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Input placeholder="Language code (e.g. pt)" value={lang}
              onChange={(e) => setLang(e.target.value)} className="h-8 text-xs w-40"
              data-testid="input-localization-lang" />
            <Input placeholder="Language label (e.g. Portuguese)" value={langLabel}
              onChange={(e) => setLangLabel(e.target.value)} className="h-8 text-xs flex-1"
              data-testid="input-localization-lang-label" />
            <Input placeholder="Country (e.g. BR)" value={country}
              onChange={(e) => setCountry(e.target.value)} className="h-8 text-xs w-32"
              data-testid="input-localization-country" />
          </div>
          <Textarea placeholder="Localized claim text" value={text} rows={3}
            onChange={(e) => setText(e.target.value)} className="text-sm"
            data-testid="input-localization-text" />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setAdding(false)}>Cancel</Button>
            <Button size="sm"
              disabled={!lang.trim() || !country.trim() || !text.trim() || create.isPending}
              onClick={() => create.mutate()}
              data-testid="btn-save-localization">
              {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create Draft"}
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="outline" size="sm" onClick={() => setAdding(true)}
          data-testid="btn-add-localization">
          Add market version
        </Button>
      )}

      {pending && (
        <LocalizationActionDialog
          claimId={claim.id}
          localizationId={pending.id}
          mode={pending.mode}
          user={user}
          onClose={() => setPending(null)}
          onSuccess={() => { setPending(null); onSaved(); }}
        />
      )}
    </div>
  );
}

/** Approve / reject / withdraw a localization. Re-authentication is required
 *  for exactly the same reason it is on the claim itself: clearing a claim for
 *  a market is a regulated approval act, and the fact that the text is a
 *  translation does not make it a lesser one. */
function LocalizationActionDialog({
  claimId, localizationId, mode, user, onClose, onSuccess,
}: {
  claimId: number;
  localizationId: number;
  mode: "approve" | "reject" | "withdraw";
  user: { name?: string; email?: string } | null | undefined;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const title = mode === "approve" ? "Approve market version"
    : mode === "reject" ? "Reject market version"
    : "Withdraw market version";

  const go = async () => {
    setErr(null);
    setPending(true);
    try {
      await apiPost(
        `/api/admin/claims/${claimId}/localizations/${localizationId}/${mode}`,
        mode === "withdraw" ? { password, reason } : { password },
      );
      onSuccess();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Signing as {user?.name ?? "current user"}
            {user?.email ? ` <${user.email}>` : ""}. This action is recorded.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {mode === "withdraw" && (
            <Textarea placeholder="Reason for withdrawal (required)" value={reason} rows={3}
              onChange={(e) => setReason(e.target.value)} data-testid="input-localization-reason" />
          )}
          <div className="relative">
            <Input type={showPw ? "text" : "password"} placeholder="Password"
              value={password} onChange={(e) => setPassword(e.target.value)}
              data-testid="input-localization-password" />
            <button type="button" className="absolute right-2 top-2 text-muted-foreground"
              onClick={() => setShowPw((v) => !v)} aria-label="Toggle password visibility">
              {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {err && <p className="text-sm text-destructive" data-testid="localization-error">{err}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            disabled={pending || !password || (mode === "withdraw" && !reason.trim())}
            onClick={go}
            data-testid="btn-localization-confirm"
          >
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : title}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ActionDialog({
  mode, claim, user, onClose, onSuccess,
}: {
  mode: Exclude<ActionMode, null>;
  claim: ClaimDetail;
  user: { id: number; name: string; email: string } | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const { toast } = useToast();
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [comment, setComment] = useState("");
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const needsPassword = mode === "approve" || mode === "reject" || mode === "withdraw";
  const needsReason = mode === "withdraw";
  const statement =
    mode === "approve" ? "I attest that this claim is substantiated by the linked PI sections and meets all applicable regulatory requirements." :
    mode === "reject" ? "I am rejecting this claim and returning it to draft. The claim author should review my comments and resubmit." :
    mode === "withdraw" ? "I am withdrawing this approved claim. All documents currently using it will be flagged for re-review." :
    "I am submitting this claim for medical review.";

  const friendlyEsignError = (e: unknown): string => {
    const err = e as Error & { code?: string };
    const code = err.code ?? err.message;
    if (code === "invalid_credentials") return "Incorrect password. Please try again.";
    if (code === "rate_limited") return "Too many attempts. Please wait a minute and try again.";
    if (code === "password_required") return "Password is required to e-sign.";
    return err.message || "Something went wrong. Please try again.";
  };

  const submit = async () => {
    setErr(null);
    if (needsPassword && password.length === 0) { setErr("Password is required to e-sign."); return; }
    if (needsReason && reason.trim().length < 10) { setErr("Withdrawal reason required (min 10 chars)"); return; }
    setPending(true);
    try {
      const body: Record<string, unknown> = {};
      if (needsPassword) body.password = password;
      if (mode === "withdraw") body.reason = reason.trim();
      if (comment.trim()) body.comment = comment.trim();
      const r = await apiPost<{ ok: boolean; affected_documents?: { document_number: string }[] }>(
        `/api/admin/claims/${claim.id}/${mode}`,
        body,
      );
      toast({
        title:
          mode === "submit" ? "Submitted for review" :
          mode === "approve" ? "Claim approved" :
          mode === "reject" ? "Claim rejected" :
          "Claim withdrawn",
        description: mode === "withdraw" && r.affected_documents?.length
          ? `${r.affected_documents.length} document(s) flagged for re-review.`
          : undefined,
      });
      onSuccess();
    } catch (e) {
      setErr(friendlyEsignError(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-lg" data-testid={`dialog-${mode}`}>
        <DialogHeader>
          <DialogTitle>
            {mode === "submit" ? "Submit for Review" :
             mode === "approve" ? "Approve Claim" :
             mode === "reject" ? "Reject Claim" :
             "Withdraw Claim"}
          </DialogTitle>
          <DialogDescription>
            {mode === "submit"
              ? "Moves the claim from draft to under_review. Approvers can then act on it."
              : "This action is permanent and recorded with your e-signature."}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <div className="rounded-md bg-muted/40 border border-border p-3 text-sm">
            "{claim.claim_text}"
          </div>
          {needsReason && (
            <div>
              <label className="text-xs font-medium">Withdrawal Reason <span className="text-destructive">*</span></label>
              <Textarea
                value={reason} onChange={(e) => setReason(e.target.value)} rows={3} className="mt-1"
                placeholder="e.g. Updated safety profile per Q2 2026 PI revision"
                data-testid="input-reason"
              />
            </div>
          )}
          <div>
            <label className="text-xs font-medium">Comment {!needsReason && <span className="text-muted-foreground font-normal">(optional)</span>}</label>
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2} className="mt-1"
              data-testid="input-comment" />
          </div>
          {needsPassword && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3 space-y-3">
              <div className="text-xs font-semibold text-amber-950">E-Signature Required</div>
              <div className="text-xs text-amber-950/90 italic">"{statement}"</div>
              <div className="text-xs text-amber-950">
                Signed by: <strong>{user?.name}</strong> &lt;{user?.email}&gt; · {new Date().toLocaleString()}
              </div>
              <div>
                <label htmlFor="claims-esign-password" className="text-xs font-medium text-amber-950">Password</label>
                <div className="relative mt-1">
                  <Input id="claims-esign-password" type={showPw ? "text" : "password"} value={password}
                    onChange={(e) => { setPassword(e.target.value); setErr(null); }}
                    className="pr-9 bg-white"
                    data-testid="input-password" />
                  <button type="button" onClick={() => setShowPw((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground">
                    {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </div>
          )}
          {err && <p className="text-sm text-destructive" data-testid="text-error">{err}</p>}
        </div>
        <DialogFooter className="shrink-0 border-t border-border pt-4">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={pending} data-testid="btn-confirm">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
