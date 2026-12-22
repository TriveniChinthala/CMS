import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowUpRight, Check, Eye, EyeOff, FileText, GitBranch, Languages,
  Loader2, PenLine, Plus, Search, Send, Trash2, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

// ---------------------------------------------------------------------------
// Reusable Text Assets library (Roadmap #27).
//
// The second approvable library, alongside Claims. The lifecycle controls
// mirror the claim detail page's on purpose: same statuses, same button
// placement, same re-authentication dialog for the deciding transitions. A
// reviewer should not have to learn two ways to approve something.
// ---------------------------------------------------------------------------

interface TextAsset {
  id: number;
  name: string;
  asset_type: "headline" | "copy_block" | "cta" | "boilerplate" | "image" | "claim_block";
  content: string;
  /** Roadmap #97 — `{}` for the plain-copy types. See MODULE_PAYLOAD_FIELDS. */
  module_payload: Record<string, unknown>;
  approval_status: "draft" | "under_review" | "approved" | "withdrawn";
  approved_at: string | null;
  withdrawn_at: string | null;
  withdrawn_reason: string | null;
  usage_count: number;
  document_count: number;
  created_at: string;
  /**
   * Versioning (migration 094). A version is a separate ROW, which is why
   * these live on the asset rather than on some family wrapper.
   *
   * `root_asset_id` NULL means this row IS version 1 of its family.
   * `superseded_by_id` NULL means it is the current tip of its line — anything
   * non-null is an OLDER version, and documents still assembled from it are
   * carrying superseded copy.
   */
  version: number;
  root_asset_id: number | null;
  superseded_by_id: number | null;
  version_notes: string | null;
  /**
   * Localization (migration 095). `country_code` NULL means GLOBAL — not
   * scoped to a market — which is the same "not scoped" convention `brand_id`
   * already uses on this table.
   */
  language_code: string;
  country_code: string | null;
  /**
   * The optional, tenant-gated approval ceremony (migration 096). Both stay
   * NULL forever for a tenant that has not switched it on, which is the
   * default and is why the UI only renders them when present.
   */
  esignature_id: number | null;
  approval_code: string | null;
}

/** Whether THIS tenant requires the optional ceremony. Asked before the
 *  approve dialog renders, so an opted-out tenant never sees the extra field. */
interface ModuleApprovalSettings {
  module_esignature_required: boolean;
  module_approval_code_required: boolean;
  default_signature_meaning: string;
}

interface AffectedDocument {
  document_id: number;
  document_number: string;
  title: string;
  positions: number;
}

/**
 * A module's copy for one market (migration 095).
 *
 * It has its OWN approval_status, evaluated independently of the source's — a
 * module approved in the UK is not thereby approved in Brazil — which is why
 * this carries a full lifecycle rather than a text field.
 */
interface TextAssetLocalization {
  id: number;
  source_asset_id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  localized_name: string;
  localized_content: string;
  approval_status: "draft" | "under_review" | "approved" | "withdrawn";
  withdrawn_reason: string | null;
  source_version_at_localization: number;
  /** The source moved on and nobody has revisited this translation. */
  requires_update: boolean;
  update_reason: string | null;
}

interface TextAssetUsage {
  id: number;
  document_id: number;
  document_number: string | null;
  document_title: string | null;
  usage_context: string | null;
  used_by_name: string | null;
  used_at: string;
}

const STATUS_CLASSES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700 border-slate-200",
  under_review: "bg-blue-100 text-blue-800 border-blue-200",
  approved: "bg-green-100 text-green-800 border-green-200",
  withdrawn: "bg-red-100 text-red-800 border-red-200",
};

// Roadmap #97 widened this library into the MODULE library that Modular Content
// assembles documents from. `image` and `claim_block` are things plain text
// cannot represent; the four originals are unchanged.
const TYPE_LABELS: Record<string, string> = {
  headline: "Headline",
  copy_block: "Copy block",
  cta: "Call to action",
  boilerplate: "Boilerplate",
  image: "Image",
  claim_block: "Claim",
};

/**
 * The structured fields each module type carries beyond `content`, mirroring
 * validateModulePayload in services/textAssets.ts.
 *
 * Declared as data rather than as per-type JSX so the two cannot drift: a type
 * added to TYPE_LABELS without an entry here simply offers no extra fields,
 * which is the correct behaviour for the four plain-copy types and a visible
 * omission for a structured one.
 *
 * The server validates all of this again — this is the form, not the control.
 */
const MODULE_PAYLOAD_FIELDS: Record<
  string,
  Array<{ key: string; label: string; placeholder: string; required: boolean; numeric?: boolean }>
> = {
  image: [
    // Absolute, because the rendered module leaves this system: a mail client
    // fetches the image itself, so a path that only resolves inside the app
    // would arrive broken.
    { key: "src", label: "Image URL", placeholder: "https://cdn.example.com/pack.png", required: true },
    { key: "alt", label: "Alt text", placeholder: "Falls back to the content field", required: false },
    { key: "width", label: "Width (px)", placeholder: "600", required: false, numeric: true },
    { key: "href", label: "Link (optional)", placeholder: "https://…", required: false },
  ],
  cta: [
    // Where a prescriber is being sent is a compliance question, so the URL is
    // part of what the reviewer approves rather than something chosen per use.
    { key: "href", label: "Link", placeholder: "https://alpha.example.com/request", required: false },
  ],
  claim_block: [
    { key: "claim_id", label: "Approved claim ID", placeholder: "e.g. 42", required: true, numeric: true },
  ],
};

function fmtDateTime(iso: string | null): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : iso;
}

type ActionMode = "approve" | "reject" | "withdraw";

export default function TextAssetsPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [action, setAction] = useState<{ asset: TextAsset; mode: ActionMode } | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [versionsFor, setVersionsFor] = useState<number | null>(null);
  const [localizationsFor, setLocalizationsFor] = useState<number | null>(null);
  const [newVersionFor, setNewVersionFor] = useState<TextAsset | null>(null);
  const [pushFor, setPushFor] = useState<TextAsset | null>(null);

  const assetsQ = useQuery({
    queryKey: ["admin", "text-assets", statusFilter, typeFilter, search],
    queryFn: () => {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (typeFilter) params.set("asset_type", typeFilter);
      if (search.trim()) params.set("search", search.trim());
      return apiFetch<TextAsset[]>(`/api/admin/text-assets?${params.toString()}`);
    },
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "text-assets"] });

  const submit = useMutation({
    mutationFn: (id: number) => apiPost(`/api/admin/text-assets/${id}/submit`, {}),
    onSuccess: () => { toast({ title: "Submitted for review" }); invalidate(); },
    onError: (e: Error) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/text-assets/${id}`),
    onSuccess: () => { toast({ title: "Text asset deleted" }); invalidate(); },
    onError: (e: Error) => toast({ title: "Failed to delete", description: e.message, variant: "destructive" }),
  });

  const assets = assetsQ.data ?? [];

  return (
    <div className="p-8 max-w-5xl">
      <div className="flex items-start justify-between mb-6">
        <div>
          <h1 className="text-lg font-semibold">Text Assets</h1>
          <p className="text-sm text-muted-foreground">
            Pre-approved copy — headlines, copy blocks, calls to action and
            boilerplate — reusable across documents once approved. Every
            insertion into a document is recorded.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="gap-1.5" data-testid="btn-new-text-asset">
          <Plus className="h-4 w-4" /> New Text Asset
        </Button>
      </div>

      <div className="flex items-center gap-2 mb-4">
        <div className="relative flex-1">
          <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input placeholder="Search name or content…" value={search}
            onChange={(e) => setSearch(e.target.value)} className="h-8 pl-7 text-xs"
            data-testid="input-search-text-assets" />
        </div>
        <select className="h-8 rounded-md border border-input bg-background px-2 text-xs"
          value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}
          data-testid="select-status-filter">
          <option value="">All statuses</option>
          {["draft", "under_review", "approved", "withdrawn"].map((s) => (
            <option key={s} value={s}>{s.replace("_", " ")}</option>
          ))}
        </select>
        <select className="h-8 rounded-md border border-input bg-background px-2 text-xs"
          value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}
          data-testid="select-type-filter">
          <option value="">All types</option>
          {Object.entries(TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </div>

      {assetsQ.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : assets.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground"
          data-testid="text-assets-empty">
          No text assets yet. Create one to start building the reusable copy library.
        </div>
      ) : (
        <div className="space-y-2">
          {assets.map((a) => (
            <div key={a.id} className="rounded-md border border-border bg-card p-3"
              data-testid={`text-asset-row-${a.id}`}>
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className="text-sm font-medium">{a.name}</span>
                <Badge variant="outline" className="text-[10px]">
                  {TYPE_LABELS[a.asset_type] ?? a.asset_type}
                </Badge>
                <Badge variant="outline" className={STATUS_CLASSES[a.approval_status]}
                  data-testid={`text-asset-status-${a.id}`}>
                  {a.approval_status.replace("_", " ")}
                </Badge>
                {/* The version badge is shown for EVERY row, including v1.
                    Showing it only from v2 would mean the absence of a badge
                    carried meaning, and a reviewer would have to know that
                    convention to read the library correctly. */}
                <Badge variant="outline" className="text-[10px]"
                  data-testid={`text-asset-version-${a.id}`}>
                  v{a.version}
                </Badge>
                {a.superseded_by_id != null && (
                  <Badge variant="outline" className="text-[10px] bg-amber-100 text-amber-900 border-amber-200"
                    data-testid={`text-asset-superseded-${a.id}`}>
                    superseded
                  </Badge>
                )}
                {/* The module's approval code, once issued (migration 096).
                    Rendered only when present, because it IS absent for every
                    tenant that has not opted in — an empty slot labelled
                    "Approval code" would read as a missing value rather than
                    as a feature nobody turned on. */}
                {a.approval_code && (
                  <Badge variant="outline" className="text-[10px] font-mono"
                    data-testid={`text-asset-approval-code-${a.id}`}>
                    {a.approval_code}
                  </Badge>
                )}
                {a.esignature_id != null && (
                  <Badge variant="outline" className="text-[10px]"
                    title="This approval carries an electronic signature"
                    data-testid={`text-asset-signed-${a.id}`}>
                    <PenLine className="h-2.5 w-2.5 mr-0.5 inline" /> signed
                  </Badge>
                )}
                <button
                  className="text-xs text-muted-foreground underline ml-auto"
                  onClick={() => setExpanded(expanded === a.id ? null : a.id)}
                  data-testid={`btn-toggle-usage-${a.id}`}
                >
                  {/* Both numbers are shown because they answer different
                      questions and can legitimately differ — the same snippet
                      can be used twice in one document. */}
                  used {a.usage_count}× in {a.document_count} document{a.document_count === 1 ? "" : "s"}
                </button>
              </div>
              <div className="text-sm whitespace-pre-wrap">{a.content}</div>
              {a.approval_status === "withdrawn" && a.withdrawn_reason && (
                <div className="mt-2 text-xs text-red-800">Withdrawn: {a.withdrawn_reason}</div>
              )}

              {expanded === a.id && <UsageList assetId={a.id} />}
              {versionsFor === a.id && <VersionHistory assetId={a.id} currentId={a.id} />}
              {localizationsFor === a.id && <LocalizationsSection asset={a} user={user} />}

              <div className="flex items-center gap-2 mt-3">
                {a.approval_status === "draft" && (
                  <>
                    <Button size="sm" variant="outline" className="h-7 text-xs"
                      disabled={submit.isPending} onClick={() => submit.mutate(a.id)}
                      data-testid={`btn-submit-text-asset-${a.id}`}>
                      <Send className="h-3 w-3 mr-1" /> Submit for Review
                    </Button>
                    {a.usage_count === 0 && (
                      <Button size="sm" variant="ghost" className="h-7 text-xs text-red-700"
                        disabled={remove.isPending} onClick={() => remove.mutate(a.id)}
                        data-testid={`btn-delete-text-asset-${a.id}`}>
                        <Trash2 className="h-3 w-3 mr-1" /> Delete
                      </Button>
                    )}
                  </>
                )}
                {a.approval_status === "under_review" && (
                  <>
                    <Button size="sm" variant="outline" className="h-7 text-xs"
                      onClick={() => setAction({ asset: a, mode: "approve" })}
                      data-testid={`btn-approve-text-asset-${a.id}`}>
                      <Check className="h-3 w-3 mr-1" /> Approve
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 text-xs"
                      onClick={() => setAction({ asset: a, mode: "reject" })}
                      data-testid={`btn-reject-text-asset-${a.id}`}>
                      <X className="h-3 w-3 mr-1" /> Reject
                    </Button>
                  </>
                )}
                {a.approval_status === "approved" && (
                  <Button size="sm" variant="outline" className="h-7 text-xs text-red-700 border-red-200"
                    onClick={() => setAction({ asset: a, mode: "withdraw" })}
                    data-testid={`btn-withdraw-text-asset-${a.id}`}>
                    <AlertTriangle className="h-3 w-3 mr-1" /> Withdraw
                  </Button>
                )}

                {/* Versioning (migration 094).

                    "New Version" is offered only on the TIP of a family whose
                    review is finished — the server refuses both other cases,
                    and offering a button that always fails is worse than not
                    offering it. While a module is still draft or under_review
                    the right move is to edit it, which is still allowed. */}
                {(a.approval_status === "approved" || a.approval_status === "withdrawn")
                  && a.superseded_by_id == null && (
                  <Button size="sm" variant="outline" className="h-7 text-xs"
                    onClick={() => setNewVersionFor(a)}
                    data-testid={`btn-new-version-${a.id}`}>
                    <GitBranch className="h-3 w-3 mr-1" /> New Version
                  </Button>
                )}

                {/* Push lives on the OLD row, not the new one, because that is
                    the row documents are still assembled from — it is the one
                    a reviewer is looking at when they ask "why is this still
                    in use?". */}
                {a.superseded_by_id != null && a.document_count > 0 && (
                  <Button size="sm" variant="outline" className="h-7 text-xs"
                    onClick={() => setPushFor(a)}
                    data-testid={`btn-push-to-assemblies-${a.id}`}>
                    <ArrowUpRight className="h-3 w-3 mr-1" /> Push to Assemblies
                  </Button>
                )}

                <button
                  className="text-xs text-muted-foreground underline"
                  onClick={() => setVersionsFor(versionsFor === a.id ? null : a.id)}
                  data-testid={`btn-toggle-versions-${a.id}`}
                >
                  {versionsFor === a.id ? "Hide history" : "Version history"}
                </button>
                <button
                  className="text-xs text-muted-foreground underline"
                  onClick={() => setLocalizationsFor(localizationsFor === a.id ? null : a.id)}
                  data-testid={`btn-toggle-localizations-${a.id}`}
                >
                  {localizationsFor === a.id ? "Hide localizations" : "Localizations"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {createOpen && (
        <CreateTextAssetDialog
          onClose={() => setCreateOpen(false)}
          onCreated={() => { setCreateOpen(false); invalidate(); }}
        />
      )}
      {action && (
        <TextAssetActionDialog
          asset={action.asset}
          mode={action.mode}
          user={user}
          onClose={() => setAction(null)}
          onSuccess={() => { setAction(null); invalidate(); }}
        />
      )}
      {newVersionFor && (
        <NewVersionDialog
          asset={newVersionFor}
          onClose={() => setNewVersionFor(null)}
          onCreated={() => { setNewVersionFor(null); invalidate(); }}
        />
      )}
      {pushFor && (
        <PushToAssembliesDialog
          asset={pushFor}
          user={user}
          onClose={() => setPushFor(null)}
          onSuccess={() => { setPushFor(null); invalidate(); }}
        />
      )}
    </div>
  );
}

/**
 * Every version of one module's family, oldest first.
 *
 * Shows the full row for each version rather than a diff: these are separate
 * approvable objects with separate statuses and separate assemblies, and
 * collapsing them into "what changed" would hide the thing that actually
 * matters here — that v1 is still approved and still in eleven documents.
 */
function VersionHistory({ assetId, currentId }: { assetId: number; currentId: number }) {
  const versionsQ = useQuery({
    queryKey: ["admin", "text-assets", assetId, "versions"],
    queryFn: () => apiFetch<{ versions: TextAsset[] }>(`/api/admin/text-assets/${assetId}/versions`),
  });
  const versions = versionsQ.data?.versions ?? [];
  return (
    <div className="mt-3 rounded-md border border-border bg-muted/30 p-2"
      data-testid={`version-history-${assetId}`}>
      {versionsQ.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : versions.length <= 1 ? (
        <p className="text-xs text-muted-foreground italic">
          No earlier versions — this is version 1.
        </p>
      ) : (
        <ol className="space-y-1">
          {versions.map((v) => (
            <li key={v.id} className="text-xs flex items-center gap-2"
              data-testid={`version-row-${v.id}`}>
              <GitBranch className="h-3 w-3 text-muted-foreground shrink-0" />
              <span className="font-medium">v{v.version}</span>
              <Badge variant="outline" className={`text-[10px] ${STATUS_CLASSES[v.approval_status]}`}>
                {v.approval_status.replace("_", " ")}
              </Badge>
              {v.id === currentId && (
                <Badge variant="outline" className="text-[10px]">this one</Badge>
              )}
              {v.version_notes && (
                <span className="text-muted-foreground truncate">{v.version_notes}</span>
              )}
              <span className="text-muted-foreground ml-auto shrink-0">
                {fmtDateTime(v.approved_at ?? v.created_at)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * A module's copy for other markets (migration 095).
 *
 * Each row is separately approvable, and the controls say so: a localization
 * has its own Submit / Approve / Reject / Withdraw, with the same password
 * re-entry on the deciding two that the source module requires. Showing them as
 * plain translations with no lifecycle would be the single most misleading
 * thing this screen could do — a Brazilian reviewer's approval is the only
 * thing that makes Brazilian copy usable in Brazil.
 */
function LocalizationsSection({
  asset, user,
}: {
  asset: TextAsset;
  user: { name?: string; email?: string } | null | undefined;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [action, setAction] =
    useState<{ loc: TextAssetLocalization; mode: ActionMode } | null>(null);

  const key = ["admin", "text-assets", asset.id, "localizations"];
  const locsQ = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<{ localizations: TextAssetLocalization[] }>(
      `/api/admin/text-assets/${asset.id}/localizations`,
    ),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: key });

  const submit = useMutation({
    mutationFn: (locId: number) =>
      apiPost(`/api/admin/text-assets/${asset.id}/localizations/${locId}/submit`, {}),
    onSuccess: () => { toast({ title: "Localization submitted for review" }); invalidate(); },
    onError: (e: Error) =>
      toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (locId: number) =>
      apiDelete(`/api/admin/text-assets/${asset.id}/localizations/${locId}`),
    onSuccess: () => { toast({ title: "Localization deleted" }); invalidate(); },
    onError: (e: Error) =>
      toast({ title: "Failed to delete", description: e.message, variant: "destructive" }),
  });

  const locs = locsQ.data?.localizations ?? [];

  return (
    <div className="mt-3 rounded-md border border-border bg-muted/30 p-2"
      data-testid={`localizations-${asset.id}`}>
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-medium">
          Localizations
          <span className="text-muted-foreground font-normal">
            {" "}— source is {asset.language_code}
            {asset.country_code ? ` (${asset.country_code})` : " (global)"}
          </span>
        </p>
        <Button size="sm" variant="outline" className="h-6 text-[11px]"
          onClick={() => setCreateOpen(true)}
          data-testid={`btn-add-localization-${asset.id}`}>
          <Languages className="h-3 w-3 mr-1" /> Add
        </Button>
      </div>

      {locsQ.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : locs.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">
          No localizations yet. A localization is separately approved for its own market.
        </p>
      ) : (
        <ul className="space-y-2">
          {locs.map((l) => (
            <li key={l.id} className="rounded border border-border bg-card p-2"
              data-testid={`localization-row-${l.id}`}>
              <div className="flex items-center gap-2 flex-wrap mb-1">
                <span className="text-xs font-medium">{l.localized_name}</span>
                <Badge variant="outline" className="text-[10px]">
                  {l.target_language_label} · {l.target_country_code}
                </Badge>
                <Badge variant="outline" className={`text-[10px] ${STATUS_CLASSES[l.approval_status]}`}
                  data-testid={`localization-status-${l.id}`}>
                  {l.approval_status.replace("_", " ")}
                </Badge>
                {l.requires_update && (
                  <Badge variant="outline"
                    className="text-[10px] bg-amber-100 text-amber-900 border-amber-200"
                    data-testid={`localization-stale-${l.id}`}>
                    needs update
                  </Badge>
                )}
              </div>
              <div className="text-xs whitespace-pre-wrap">{l.localized_content}</div>
              {l.requires_update && l.update_reason && (
                <p className="text-[11px] text-amber-900 mt-1">
                  {l.update_reason} — this translation was made from version{" "}
                  {l.source_version_at_localization} and has not been revisited.
                </p>
              )}
              {l.approval_status === "withdrawn" && l.withdrawn_reason && (
                <p className="text-[11px] text-red-800 mt-1">Withdrawn: {l.withdrawn_reason}</p>
              )}

              <div className="flex items-center gap-1.5 mt-2">
                {l.approval_status === "draft" && (
                  <>
                    <Button size="sm" variant="outline" className="h-6 text-[11px]"
                      disabled={submit.isPending} onClick={() => submit.mutate(l.id)}
                      data-testid={`btn-submit-localization-${l.id}`}>
                      <Send className="h-3 w-3 mr-1" /> Submit
                    </Button>
                    <Button size="sm" variant="ghost" className="h-6 text-[11px] text-red-700"
                      disabled={remove.isPending} onClick={() => remove.mutate(l.id)}
                      data-testid={`btn-delete-localization-${l.id}`}>
                      <Trash2 className="h-3 w-3 mr-1" /> Delete
                    </Button>
                  </>
                )}
                {l.approval_status === "under_review" && (
                  <>
                    <Button size="sm" variant="outline" className="h-6 text-[11px]"
                      onClick={() => setAction({ loc: l, mode: "approve" })}
                      data-testid={`btn-approve-localization-${l.id}`}>
                      <Check className="h-3 w-3 mr-1" /> Approve
                    </Button>
                    <Button size="sm" variant="outline" className="h-6 text-[11px]"
                      onClick={() => setAction({ loc: l, mode: "reject" })}
                      data-testid={`btn-reject-localization-${l.id}`}>
                      <X className="h-3 w-3 mr-1" /> Reject
                    </Button>
                  </>
                )}
                {l.approval_status === "approved" && (
                  <Button size="sm" variant="outline"
                    className="h-6 text-[11px] text-red-700 border-red-200"
                    onClick={() => setAction({ loc: l, mode: "withdraw" })}
                    data-testid={`btn-withdraw-localization-${l.id}`}>
                    <AlertTriangle className="h-3 w-3 mr-1" /> Withdraw
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {createOpen && (
        <CreateLocalizationDialog
          asset={asset}
          onClose={() => setCreateOpen(false)}
          onCreated={() => { setCreateOpen(false); invalidate(); }}
        />
      )}
      {action && (
        <LocalizationActionDialog
          asset={asset}
          localization={action.loc}
          mode={action.mode}
          user={user}
          onClose={() => setAction(null)}
          onSuccess={() => { setAction(null); invalidate(); }}
        />
      )}
    </div>
  );
}

/**
 * Create a localization. Always lands in draft — the server has no path that
 * mints an approved one, and this dialog says so rather than leaving a reviewer
 * to discover it.
 */
function CreateLocalizationDialog({
  asset, onClose, onCreated,
}: { asset: TextAsset; onClose: () => void; onCreated: () => void }) {
  const { toast } = useToast();
  const [languageCode, setLanguageCode] = useState("");
  const [languageLabel, setLanguageLabel] = useState("");
  const [countryCode, setCountryCode] = useState("");
  const [name, setName] = useState(asset.name);
  const [content, setContent] = useState("");

  const create = useMutation({
    mutationFn: () => apiPost(`/api/admin/text-assets/${asset.id}/localizations`, {
      target_language_code: languageCode.trim(),
      target_language_label: languageLabel.trim() || languageCode.trim(),
      target_country_code: countryCode.trim().toUpperCase(),
      localized_name: name.trim(),
      localized_content: content.trim(),
    }),
    onSuccess: () => {
      toast({
        title: "Localization created",
        description: "It starts in draft and must be approved for its own market before use.",
      });
      onCreated();
    },
    onError: (e: Error) =>
      toast({ title: "Failed to create", description: e.message, variant: "destructive" }),
  });

  const ready = languageCode.trim() && countryCode.trim() && name.trim() && content.trim();

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Localize "{asset.name}"</DialogTitle>
          <DialogDescription>
            A localization carries its own approval. Approving the {asset.language_code} source
            does not approve this copy for its market — a reviewer for that market has to.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <Input placeholder="Language code (pt)" value={languageCode}
              onChange={(e) => setLanguageCode(e.target.value)}
              data-testid="input-localization-language-code" />
            <Input placeholder="Label (Portuguese)" value={languageLabel}
              onChange={(e) => setLanguageLabel(e.target.value)}
              data-testid="input-localization-language-label" />
            <Input placeholder="Country (BR)" value={countryCode}
              onChange={(e) => setCountryCode(e.target.value)}
              data-testid="input-localization-country-code" />
          </div>
          <Input placeholder="Name in this market" value={name}
            onChange={(e) => setName(e.target.value)}
            data-testid="input-localization-name" />
          <div className="rounded-md border border-border bg-muted/40 p-2">
            <p className="text-[11px] text-muted-foreground mb-1">Source ({asset.language_code})</p>
            <p className="text-xs whitespace-pre-wrap">{asset.content}</p>
          </div>
          <Textarea placeholder="The localized copy" value={content} rows={5}
            onChange={(e) => setContent(e.target.value)}
            data-testid="input-localization-content" />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!ready || create.isPending} onClick={() => create.mutate()}
            data-testid="btn-create-localization">
            {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create Draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Re-authentication on a localization's deciding transitions — the same
 *  ceremony the source module's own approve / reject / withdraw require. */
function LocalizationActionDialog({
  asset, localization, mode, user, onClose, onSuccess,
}: {
  asset: TextAsset;
  localization: TextAssetLocalization;
  mode: ActionMode;
  user: { name?: string; email?: string } | null | undefined;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const title = mode === "approve" ? "Approve localization"
    : mode === "reject" ? "Reject localization"
    : "Withdraw localization";

  const go = async () => {
    setErr(null);
    setPending(true);
    try {
      await apiPost(
        `/api/admin/text-assets/${asset.id}/localizations/${localization.id}/${mode}`,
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
            "{localization.localized_name}" ({localization.target_language_label} ·{" "}
            {localization.target_country_code}) — signing as {user?.name ?? "current user"}
            {user?.email ? ` <${user.email}>` : ""}.
            {mode === "approve" && localization.requires_update && (
              <> This translation was made from version{" "}
                {localization.source_version_at_localization} of the source, which has since
                been updated. Approving it approves the text as written here.</>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {mode === "withdraw" && (
            <Textarea placeholder="Reason for withdrawal (required)" value={reason} rows={3}
              onChange={(e) => setReason(e.target.value)}
              data-testid="input-localization-reason" />
          )}
          <div className="relative">
            <Input type={showPw ? "text" : "password"} placeholder="Password" value={password}
              onChange={(e) => setPassword(e.target.value)}
              data-testid="input-localization-password" />
            <button type="button" className="absolute right-2 top-2 text-muted-foreground"
              onClick={() => setShowPw((v) => !v)} aria-label="Toggle password visibility">
              {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {err && <p className="text-sm text-destructive" data-testid="localization-action-error">{err}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={pending || !password || (mode === "withdraw" && !reason.trim())}
            onClick={go} data-testid="btn-confirm-localization-action">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : title}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Mint the next version.
 *
 * No password: the new row is a DRAFT and no document changes, so this is
 * authoring rather than a decision. The password comes later, on the new
 * version's own approval — the same line the rest of this library draws.
 */
function NewVersionDialog({
  asset, onClose, onCreated,
}: { asset: TextAsset; onClose: () => void; onCreated: () => void }) {
  const { toast } = useToast();
  const [content, setContent] = useState(asset.content);
  const [notes, setNotes] = useState("");
  const [payload, setPayload] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const f of MODULE_PAYLOAD_FIELDS[asset.asset_type] ?? []) {
      const v = asset.module_payload?.[f.key];
      if (v != null) out[f.key] = String(v);
    }
    return out;
  });

  const payloadFields = MODULE_PAYLOAD_FIELDS[asset.asset_type] ?? [];
  const missingRequired = payloadFields.some((f) => f.required && !(payload[f.key] ?? "").trim());

  const create = useMutation({
    mutationFn: () => {
      const modulePayload: Record<string, unknown> = {};
      for (const f of payloadFields) {
        const raw = (payload[f.key] ?? "").trim();
        if (!raw) continue;
        modulePayload[f.key] = f.numeric ? Number(raw) : raw;
      }
      return apiPost(`/api/admin/text-assets/${asset.id}/new-version`, {
        content: content.trim(),
        version_notes: notes.trim() || null,
        ...(payloadFields.length > 0 ? { module_payload: modulePayload } : {}),
      });
    },
    onSuccess: () => {
      toast({
        title: `Version ${asset.version + 1} created`,
        description: "It starts in draft. Documents already assembled from the current version are unchanged.",
      });
      onCreated();
    },
    onError: (e: Error) =>
      toast({ title: "Failed to create version", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New version of "{asset.name}"</DialogTitle>
          <DialogDescription>
            This creates version {asset.version + 1} as a new draft. It does not change
            any document: the {asset.document_count} document
            {asset.document_count === 1 ? "" : "s"} assembled from version {asset.version} keep
            that version until somebody pushes them across.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Textarea value={content} rows={5} onChange={(e) => setContent(e.target.value)}
            data-testid="input-new-version-content" />
          {payloadFields.map((f) => (
            <div key={f.key} className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor={`version-${f.key}`}>
                {f.label}{f.required ? " *" : ""}
              </label>
              <Input id={`version-${f.key}`} placeholder={f.placeholder}
                value={payload[f.key] ?? ""}
                onChange={(e) => setPayload((p) => ({ ...p, [f.key]: e.target.value }))}
                data-testid={`input-version-${f.key}`} />
            </div>
          ))}
          <Textarea placeholder="What changed, and why (optional — a note to the next reviewer)"
            value={notes} rows={2} onChange={(e) => setNotes(e.target.value)}
            data-testid="input-new-version-notes" />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!content.trim() || missingRequired || create.isPending}
            onClick={() => create.mutate()} data-testid="btn-confirm-new-version">
            {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" />
              : `Create version ${asset.version + 1}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Move documents off this (superseded) version and onto the newer one.
 *
 * THE COUNT IS FETCHED AND SHOWN BEFORE THE BUTTON IS USABLE. This rewrites
 * the content of material that has already been reviewed, so "you are about to
 * change 11 documents" is the whole point of the dialog — a confirm that does
 * not say how much it is about to do is not a confirm.
 *
 * Password re-entry, because bulk-rewriting approved material is at least as
 * consequential as approving one module.
 */
function PushToAssembliesDialog({
  asset, user, onClose, onSuccess,
}: {
  asset: TextAsset;
  user: { name?: string; email?: string } | null | undefined;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const { toast } = useToast();
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const affectedQ = useQuery({
    queryKey: ["admin", "text-assets", asset.id, "affected-documents"],
    queryFn: () => apiFetch<{ documents: AffectedDocument[] }>(`/api/modules/${asset.id}/documents`),
  });
  const affected = affectedQ.data?.documents ?? [];

  const go = async () => {
    setErr(null);
    setPending(true);
    try {
      const r = await apiPost<{ updated: number; documents: number[]; skipped: number[] }>(
        `/api/admin/text-assets/${asset.id}/push-to-assemblies`,
        { password, target_version_id: asset.superseded_by_id },
      );
      toast({
        title: `Pushed to ${r.updated} document${r.updated === 1 ? "" : "s"}`,
        // Never silently swallowed: a document left behind is still carrying
        // the superseded copy, and the pusher is the only person who will know
        // to chase it.
        description: r.skipped.length > 0
          ? `${r.skipped.length} document${r.skipped.length === 1 ? " was" : "s were"} left unchanged — locked by approval, or not editable by you.`
          : undefined,
      });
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
          <DialogTitle>Push to assemblies</DialogTitle>
          <DialogDescription>
            Replace version {asset.version} of "{asset.name}" with the newer version in every
            document that currently carries it — signing as {user?.name ?? "current user"}
            {user?.email ? ` <${user.email}>` : ""}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {affectedQ.isLoading ? (
            <p className="text-xs text-muted-foreground">Checking which documents are affected…</p>
          ) : (
            <div className="rounded-md border border-border bg-muted/30 p-2"
              data-testid="push-affected-documents">
              <p className="text-xs font-medium mb-1">
                {affected.length} document{affected.length === 1 ? "" : "s"} will be re-assembled
              </p>
              <ul className="space-y-0.5 max-h-40 overflow-y-auto">
                {affected.map((d) => (
                  <li key={d.document_id} className="text-xs flex items-center gap-2">
                    <FileText className="h-3 w-3 text-muted-foreground shrink-0" />
                    <span className="font-medium">{d.document_number}</span>
                    <span className="text-muted-foreground truncate">{d.title}</span>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-muted-foreground mt-1.5">
                Documents locked by their own approval are skipped, and reported afterwards.
              </p>
            </div>
          )}
          <div className="relative">
            <Input type={showPw ? "text" : "password"} placeholder="Password" value={password}
              onChange={(e) => setPassword(e.target.value)} data-testid="input-push-password" />
            <button type="button" className="absolute right-2 top-2 text-muted-foreground"
              onClick={() => setShowPw((v) => !v)} aria-label="Toggle password visibility">
              {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {err && <p className="text-sm text-destructive" data-testid="push-error">{err}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={pending || !password || affectedQ.isLoading || affected.length === 0}
            onClick={go} data-testid="btn-confirm-push">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" />
              : `Push to ${affected.length} document${affected.length === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The append-only usage log behind the count — every insertion, not a
 *  deduplicated list of documents. */
function UsageList({ assetId }: { assetId: number }) {
  const usagesQ = useQuery({
    queryKey: ["admin", "text-assets", assetId, "usages"],
    queryFn: () => apiFetch<{ usages: TextAssetUsage[] }>(`/api/admin/text-assets/${assetId}/usages`),
  });
  const usages = usagesQ.data?.usages ?? [];
  return (
    <div className="mt-3 rounded-md border border-border bg-muted/30 p-2" data-testid={`usage-list-${assetId}`}>
      {usagesQ.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : usages.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">Not used in any document yet.</p>
      ) : (
        <ul className="space-y-1">
          {usages.map((u) => (
            <li key={u.id} className="text-xs flex items-center gap-2">
              <FileText className="h-3 w-3 text-muted-foreground shrink-0" />
              <span className="font-medium">{u.document_number ?? `#${u.document_id}`}</span>
              <span className="text-muted-foreground truncate">{u.document_title}</span>
              {u.usage_context && <Badge variant="outline" className="text-[10px]">{u.usage_context}</Badge>}
              <span className="text-muted-foreground ml-auto shrink-0">
                {u.used_by_name ?? "-"} · {fmtDateTime(u.used_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CreateTextAssetDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [assetType, setAssetType] = useState<string>("headline");
  const [content, setContent] = useState("");
  const [payload, setPayload] = useState<Record<string, string>>({});

  const payloadFields = MODULE_PAYLOAD_FIELDS[assetType] ?? [];
  const missingRequired = payloadFields.some(
    (f) => f.required && !(payload[f.key] ?? "").trim(),
  );

  const create = useMutation({
    mutationFn: () => {
      // Only the fields this TYPE declares are sent, and only when filled. The
      // server REFUSES a payload on a plain-copy type rather than ignoring it,
      // so leftovers from a type the author changed away from would be a 400.
      const modulePayload: Record<string, unknown> = {};
      for (const f of payloadFields) {
        const raw = (payload[f.key] ?? "").trim();
        if (!raw) continue;
        modulePayload[f.key] = f.numeric ? Number(raw) : raw;
      }
      return apiPost("/api/admin/text-assets", {
        name: name.trim(),
        asset_type: assetType,
        content: content.trim(),
        ...(payloadFields.length > 0 ? { module_payload: modulePayload } : {}),
      });
    },
    onSuccess: () => {
      toast({ title: "Text asset created", description: "It starts in draft and must clear review before use." });
      onCreated();
    },
    onError: (e: Error) => toast({ title: "Failed to create", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New Text Asset</DialogTitle>
          <DialogDescription>
            Created in draft. It becomes reusable once it has been approved.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Input placeholder="Name (e.g. Q3 campaign headline)" value={name}
            onChange={(e) => setName(e.target.value)} data-testid="input-text-asset-name" />
          <select className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
            value={assetType}
            onChange={(e) => { setAssetType(e.target.value); setPayload({}); }}
            data-testid="select-text-asset-type">
            {Object.entries(TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <Textarea
            placeholder={
              assetType === "image"
                ? "Alt text / caption — this is what a reviewer approves, and what a recipient with images blocked actually sees"
                : assetType === "claim_block"
                  ? "The claim text as it will appear in material"
                  : "The copy itself"
            }
            value={content} rows={5}
            onChange={(e) => setContent(e.target.value)} data-testid="input-text-asset-content" />
          {payloadFields.map((f) => (
            <div key={f.key} className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor={`module-${f.key}`}>
                {f.label}{f.required ? " *" : ""}
              </label>
              <Input
                id={`module-${f.key}`}
                placeholder={f.placeholder}
                value={payload[f.key] ?? ""}
                onChange={(e) => setPayload((p) => ({ ...p, [f.key]: e.target.value }))}
                data-testid={`input-module-${f.key}`}
              />
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!name.trim() || !content.trim() || missingRequired || create.isPending}
            onClick={() => create.mutate()} data-testid="btn-create-text-asset">
            {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create Draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Re-authentication on approve / reject / withdraw, the same as the Claims
 *  Library requires — approving reusable copy is an approval act. */
function TextAssetActionDialog({
  asset, mode, user, onClose, onSuccess,
}: {
  asset: TextAsset;
  mode: ActionMode;
  user: { name?: string; email?: string } | null | undefined;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [reason, setReason] = useState("");
  const [intent, setIntent] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const title = mode === "approve" ? "Approve text asset"
    : mode === "reject" ? "Reject text asset"
    : "Withdraw text asset";

  /**
   * The tenant's optional ceremony settings (migration 096).
   *
   * Asked only for an approval, and the signature block below renders only if
   * the answer says this tenant requires one. For every tenant that has not
   * opted in — the default — this dialog is exactly the one that shipped
   * before the feature existed.
   */
  const settingsQ = useQuery({
    queryKey: ["admin", "text-assets", "approval-settings"],
    queryFn: () => apiFetch<ModuleApprovalSettings>("/api/admin/text-assets/approval-settings"),
    enabled: mode === "approve",
  });
  const needsSignature = mode === "approve" && !!settingsQ.data?.module_esignature_required;
  const issuesCode = mode === "approve" && !!settingsQ.data?.module_approval_code_required;
  // Shown verbatim and sent back unchanged, so the sentence stored as the
  // signature's `meaning` is the one the signer actually read. Defaulting in
  // the browser instead would let the two drift apart silently.
  const meaning = settingsQ.data?.default_signature_meaning ?? "";

  const go = async () => {
    setErr(null);
    setPending(true);
    try {
      await apiPost(`/api/admin/text-assets/${asset.id}/${mode}`,
        mode === "withdraw" ? { password, reason }
          : needsSignature ? { password, meaning, intent: intent.trim() || null }
            : { password });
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
            "{asset.name}" — signing as {user?.name ?? "current user"}
            {user?.email ? ` <${user.email}>` : ""}.
            {mode === "withdraw" && asset.usage_count > 0 && (
              <> This snippet has already been used {asset.usage_count} time
                {asset.usage_count === 1 ? "" : "s"}; withdrawing it stops further
                use but keeps that record.</>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {mode === "withdraw" && (
            <Textarea placeholder="Reason for withdrawal (required)" value={reason} rows={3}
              onChange={(e) => setReason(e.target.value)} data-testid="input-text-asset-reason" />
          )}

          {/* The electronic signature block — rendered ONLY when this tenant
              requires one. The meaning is displayed, not editable: it is the
              assertion being made, and letting a signer reword what they are
              asserting would defeat the purpose of recording it. */}
          {needsSignature && (
            <div className="rounded-md border border-border bg-muted/40 p-3 space-y-2"
              data-testid="module-signature-block">
              <div className="flex items-center gap-1.5">
                <PenLine className="h-3.5 w-3.5 text-muted-foreground" />
                <p className="text-xs font-medium">Electronic signature</p>
              </div>
              <p className="text-xs text-muted-foreground italic">"{meaning}"</p>
              <Input placeholder="Intent (optional)" value={intent}
                onChange={(e) => setIntent(e.target.value)}
                data-testid="input-signature-intent" />
              <p className="text-[11px] text-muted-foreground">
                Entering your password below signs this statement. The signature is bound to
                this module's exact content and cannot be altered afterwards.
              </p>
            </div>
          )}
          {issuesCode && (
            <p className="text-[11px] text-muted-foreground" data-testid="module-code-notice">
              An approval code will be issued for this module on approval.
            </p>
          )}

          <div className="relative">
            <Input type={showPw ? "text" : "password"} placeholder="Password" value={password}
              onChange={(e) => setPassword(e.target.value)} data-testid="input-text-asset-password" />
            <button type="button" className="absolute right-2 top-2 text-muted-foreground"
              onClick={() => setShowPw((v) => !v)} aria-label="Toggle password visibility">
              {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {err && <p className="text-sm text-destructive" data-testid="text-asset-action-error">{err}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={pending || !password || (mode === "withdraw" && !reason.trim())}
            onClick={go} data-testid="btn-confirm-text-asset-action">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : title}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
