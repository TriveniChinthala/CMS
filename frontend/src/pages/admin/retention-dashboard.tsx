import { useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart, Bar, CartesianGrid, Cell, Legend, PieChart, Pie,
  ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis,
} from "recharts";
import { Archive, Gavel, Loader2, Play, ShieldAlert, Timer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useAuth } from "@/context/AuthContext";

/**
 * Admin > Retention (F19), with the policy editor (F16) beside it.
 *
 * The number this screen exists to make un-missable is "under legal hold". A
 * held document is reported as HELD and never as past retention, however long
 * its period has run — the hold is what governs it, and a retention dashboard
 * that showed a preserved document in a "past retention" bucket would be
 * inviting exactly the action the hold forbids.
 *
 * Nothing on this screen deletes anything. "Run sweep now" flags documents for
 * human review; see services/retention.ts.
 */

const RETENTION_BASE = "/api/admin/retention";

interface RetentionStatusRow {
  document_id: number;
  document_number: string;
  title: string;
  target_country: string | null;
  classification: string;
  approved_at: string | null;
  policy_id: number | null;
  policy_name: string | null;
  retention_period_days: number | null;
  retention_ends_at: string | null;
  days_remaining: number | null;
  under_legal_hold: boolean;
  state: "within" | "past" | "held" | "no_policy";
}

interface Policy {
  id: number;
  name: string;
  description: string | null;
  scope_type: string;
  scope_value: string;
  retention_period_days: number;
  retention_action: string;
  applies_to: string;
  is_active: boolean;
  regulation_reference: string | null;
}

interface StatusResponse {
  summary: {
    within_retention: number;
    past_retention: number;
    under_legal_hold: number;
    pending_review: number;
    no_policy: number;
  };
  approaching: RetentionStatusRow[];
  by_country: { country: string; count: number }[];
  expiring_by_quarter: { quarter: string; count: number }[];
  policies: Policy[];
}

interface ReviewItem {
  id: number;
  document_id: number;
  document_number: string | null;
  title: string | null;
  policy_name: string | null;
  retention_ends_at: string | null;
  suggested_action: string;
  status: string;
  created_at: string;
}

interface Vocabulary {
  scope_types: string[];
  actions: string[];
  applies_to: string[];
  classifications: string[];
}

// Same palette the other analytics pages hard-code.
const COUNTRY_HEX = ["#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#cbd5e1"];

const STATE_TONE: Record<RetentionStatusRow["state"], string> = {
  within: "border-emerald-200 bg-emerald-50 text-emerald-700",
  past: "border-amber-200 bg-amber-50 text-amber-700",
  held: "border-rose-200 bg-rose-50 text-rose-700",
  no_policy: "border-slate-200 bg-slate-50 text-slate-600",
};

const STATE_LABEL: Record<RetentionStatusRow["state"], string> = {
  within: "Within retention",
  past: "Past retention",
  held: "Legal hold",
  no_policy: "No policy",
};

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

export default function RetentionDashboardPage() {
  const { user } = useAuth();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");
  const qc = useQueryClient();
  const [editingPolicy, setEditingPolicy] = useState<Policy | null>(null);
  const [creatingPolicy, setCreatingPolicy] = useState(false);

  const statusQ = useQuery({
    queryKey: ["retention", "status"],
    queryFn: () => apiFetch<StatusResponse>(`${RETENTION_BASE}/status`),
    enabled: isTenantAdmin,
  });
  const reviewQ = useQuery({
    queryKey: ["retention", "review-items"],
    queryFn: () => apiFetch<{ items: ReviewItem[] }>(`${RETENTION_BASE}/review-items?status=open`),
    enabled: isTenantAdmin,
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ["retention"] });

  const sweepMut = useMutation({
    mutationFn: () => apiPost<{ flagged: number; skipped_legal_hold: number }>(`${RETENTION_BASE}/sweep`, {}),
    onSuccess: (r) => {
      toast({
        title: "Retention sweep complete",
        description: `${r.flagged} flagged for review, ${r.skipped_legal_hold} skipped because they are under legal hold. Nothing was deleted.`,
      });
      refresh();
    },
    onError: (e: Error) =>
      toast({ title: "Sweep failed", description: e.message, variant: "destructive" }),
  });

  if (!isTenantAdmin) return <Navigate to="/app/tasks" replace />;

  const d = statusQ.data;
  const reviewItems = reviewQ.data?.items ?? [];

  return (
    <div className="p-8">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold">
            <Archive className="h-5 w-5" /> Retention
          </h1>
          <p className="mt-0.5 max-w-3xl text-sm text-muted-foreground">
            How long approved material is kept, and what is approaching the end of its retention
            period. Retention never deletes anything: material past its window is flagged for a
            person to decide about, and a document under legal hold is never flagged at all.
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => sweepMut.mutate()}
          disabled={sweepMut.isPending}
          data-testid="button-run-retention-sweep"
        >
          {sweepMut.isPending
            ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            : <Play className="mr-1.5 h-3.5 w-3.5" />}
          Run sweep now
        </Button>
      </div>

      {statusQ.isLoading && (
        <Card className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </Card>
      )}
      {statusQ.error && (
        <Card className="p-4 text-sm text-destructive">
          Could not load retention status: {(statusQ.error as Error).message}
        </Card>
      )}

      {d && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
            <StatCard label="Within retention" value={d.summary.within_retention} icon={<Timer className="h-4 w-4" />} />
            <StatCard label="Past retention" value={d.summary.past_retention} tone="text-amber-600" icon={<ShieldAlert className="h-4 w-4" />} />
            <StatCard label="Under legal hold" value={d.summary.under_legal_hold} tone="text-rose-600" icon={<Gavel className="h-4 w-4" />} />
            <StatCard label="Pending review" value={d.summary.pending_review} tone="text-sky-600" />
            <StatCard label="No policy" value={d.summary.no_policy} tone="text-muted-foreground" />
          </div>

          <Tabs defaultValue="approaching">
            <TabsList>
              <TabsTrigger value="approaching" data-testid="tab-retention-approaching">Approaching end</TabsTrigger>
              <TabsTrigger value="review" data-testid="tab-retention-review">
                Review queue{reviewItems.length > 0 ? ` (${reviewItems.length})` : ""}
              </TabsTrigger>
              <TabsTrigger value="charts" data-testid="tab-retention-charts">Charts</TabsTrigger>
              <TabsTrigger value="policies" data-testid="tab-retention-policies">Policies</TabsTrigger>
            </TabsList>

            <TabsContent value="approaching">
              <Card className="overflow-hidden p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Document</TableHead>
                      <TableHead className="w-24">Country</TableHead>
                      <TableHead className="w-40">Policy</TableHead>
                      <TableHead className="w-28">Approved</TableHead>
                      <TableHead className="w-28">Retention ends</TableHead>
                      <TableHead className="w-28">Days left</TableHead>
                      <TableHead className="w-32">State</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.approaching.length === 0 && (
                      <TableRow><TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                        Nothing is within a year of the end of its retention period.
                      </TableCell></TableRow>
                    )}
                    {d.approaching.map((r) => (
                      <TableRow key={r.document_id} data-testid={`retention-row-${r.document_id}`}>
                        <TableCell>
                          <Link to={`/app/documents/${r.document_id}`} className="text-sm font-medium hover:underline">
                            {r.title}
                          </Link>
                          <div className="font-mono text-[11px] text-muted-foreground">{r.document_number}</div>
                        </TableCell>
                        <TableCell className="text-sm">{r.target_country ?? "—"}</TableCell>
                        <TableCell className="text-xs">
                          {r.policy_name ?? "—"}
                          {r.retention_period_days != null && (
                            <div className="text-muted-foreground">{r.retention_period_days} days</div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">{fmtDate(r.approved_at)}</TableCell>
                        <TableCell className="text-xs">{fmtDate(r.retention_ends_at)}</TableCell>
                        <TableCell className="text-sm tabular-nums">
                          {r.days_remaining != null ? r.days_remaining : "—"}
                        </TableCell>
                        <TableCell>
                          <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] ${STATE_TONE[r.state]}`}>
                            {STATE_LABEL[r.state]}
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            </TabsContent>

            <TabsContent value="review">
              <ReviewQueue items={reviewItems} onResolved={refresh} />
            </TabsContent>

            <TabsContent value="charts">
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card className="p-4">
                  <h2 className="mb-2 text-sm font-medium">Retention by country</h2>
                  {d.by_country.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No documents have a retention policy yet.</p>
                  ) : (
                    <div className="h-64">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={d.by_country}
                            dataKey="count"
                            nameKey="country"
                            innerRadius={50}
                            outerRadius={85}
                          >
                            {d.by_country.map((_, i) => (
                              <Cell key={i} fill={COUNTRY_HEX[i % COUNTRY_HEX.length]} />
                            ))}
                          </Pie>
                          <RTooltip />
                          <Legend />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </Card>

                <Card className="p-4">
                  <h2 className="mb-2 text-sm font-medium">Retention periods ending, by quarter</h2>
                  {d.expiring_by_quarter.length === 0 ? (
                    <p className="text-xs text-muted-foreground">Nothing has a computable retention end date yet.</p>
                  ) : (
                    <div className="h-64">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={d.expiring_by_quarter} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-muted" />
                          <XAxis dataKey="quarter" tick={{ fontSize: 11 }} angle={-12} textAnchor="end" height={54} />
                          <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                          <RTooltip formatter={(v: number) => [`${v} documents`, "Ending"]} />
                          <Bar dataKey="count" fill="#3b82f6" radius={[3, 3, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </Card>
              </div>
            </TabsContent>

            <TabsContent value="policies">
              <div className="mb-3 flex justify-end">
                <Button size="sm" onClick={() => { setEditingPolicy(null); setCreatingPolicy(true); }}
                  data-testid="button-new-retention-policy">
                  New Policy
                </Button>
              </div>
              <Card className="overflow-hidden p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Policy</TableHead>
                      <TableHead className="w-36">Scope</TableHead>
                      <TableHead className="w-28">Period</TableHead>
                      <TableHead className="w-32">Action</TableHead>
                      <TableHead className="w-20">Active</TableHead>
                      <TableHead className="w-20" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.policies.map((p) => (
                      <TableRow key={p.id} className={p.is_active ? "" : "opacity-60"}>
                        <TableCell>
                          <div className="text-sm font-medium">{p.name}</div>
                          {p.description && (
                            <div className="text-xs text-muted-foreground">{p.description}</div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          {p.scope_type}{p.scope_value ? `: ${p.scope_value}` : ""}
                        </TableCell>
                        <TableCell className="text-xs">
                          {p.retention_period_days} days
                          <div className="text-muted-foreground">
                            ≈ {(p.retention_period_days / 365).toFixed(1)} years
                          </div>
                        </TableCell>
                        <TableCell className="text-xs">{p.retention_action.replace(/_/g, " ")}</TableCell>
                        <TableCell className="text-xs">{p.is_active ? "Yes" : "No"}</TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2 text-[11px]"
                            onClick={() => { setEditingPolicy(p); setCreatingPolicy(false); }}
                          >
                            Edit
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
              <p className="mt-2 text-xs text-muted-foreground">
                "Archive" is a no-op on material that is already archived. "Review" and "Flag for
                deletion" both add the document to the review queue for a person to decide about —
                neither one deletes anything.
              </p>
            </TabsContent>
          </Tabs>
        </>
      )}

      {(editingPolicy || creatingPolicy) && (
        <PolicyDialog
          policy={editingPolicy}
          onClose={() => { setEditingPolicy(null); setCreatingPolicy(false); }}
          onSaved={() => { setEditingPolicy(null); setCreatingPolicy(false); refresh(); }}
        />
      )}
    </div>
  );
}

function StatCard({
  label, value, tone, icon,
}: { label: string; value: number; tone?: string; icon?: React.ReactNode }) {
  return (
    <Card className="p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}{label}
      </div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? ""}`}>{value}</div>
    </Card>
  );
}

function ReviewQueue({ items, onResolved }: { items: ReviewItem[]; onResolved: () => void }) {
  const [resolving, setResolving] = useState<ReviewItem | null>(null);
  const [resolution, setResolution] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () =>
      apiPost(`${RETENTION_BASE}/review-items/${resolving!.id}/resolve`, { resolution }),
    onSuccess: () => {
      toast({ title: "Review recorded" });
      setResolving(null);
      setResolution("");
      onResolved();
    },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <>
      <Card className="overflow-hidden p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Document</TableHead>
              <TableHead className="w-40">Policy</TableHead>
              <TableHead className="w-32">Retention ended</TableHead>
              <TableHead className="w-36">Suggested action</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.length === 0 && (
              <TableRow><TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                Nothing is waiting for a retention decision.
              </TableCell></TableRow>
            )}
            {items.map((it) => (
              <TableRow key={it.id} data-testid={`review-item-${it.id}`}>
                <TableCell>
                  <Link to={`/app/documents/${it.document_id}`} className="text-sm font-medium hover:underline">
                    {it.title ?? `Document #${it.document_id}`}
                  </Link>
                  <div className="font-mono text-[11px] text-muted-foreground">{it.document_number}</div>
                </TableCell>
                <TableCell className="text-xs">{it.policy_name ?? "—"}</TableCell>
                <TableCell className="text-xs">{fmtDate(it.retention_ends_at)}</TableCell>
                <TableCell className="text-xs">{it.suggested_action.replace(/_/g, " ")}</TableCell>
                <TableCell className="text-right">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => { setResolving(it); setError(null); }}
                    data-testid={`button-resolve-${it.id}`}
                  >
                    Record decision
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      {resolving && (
        <Dialog open onOpenChange={(o) => { if (!o) setResolving(null); }}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Record retention decision</DialogTitle>
              <DialogDescription>
                {resolving.document_number} — {resolving.title}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              <Alert>
                <AlertDescription className="text-xs">
                  This records what was decided. It does not delete the document — destroying a
                  record is a separate, deliberate action.
                </AlertDescription>
              </Alert>
              <div className="space-y-1.5">
                <Label htmlFor="retention-resolution">
                  Decision <span className="text-destructive">*</span>
                </Label>
                <Textarea
                  id="retention-resolution"
                  rows={3}
                  value={resolution}
                  onChange={(e) => { setResolution(e.target.value); setError(null); }}
                  placeholder="e.g. Retained for a further two years pending the ongoing enquiry."
                  data-testid="textarea-retention-resolution"
                />
              </div>
            </div>
            {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
            <DialogFooter>
              <Button variant="outline" onClick={() => setResolving(null)} disabled={mut.isPending}>Cancel</Button>
              <Button
                onClick={() => mut.mutate()}
                disabled={!resolution.trim() || mut.isPending}
                data-testid="button-confirm-resolve"
              >
                {mut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Record"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function PolicyDialog({
  policy, onClose, onSaved,
}: { policy: Policy | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(policy?.name ?? "");
  const [description, setDescription] = useState(policy?.description ?? "");
  const [scopeType, setScopeType] = useState(policy?.scope_type ?? "global");
  const [scopeValue, setScopeValue] = useState(policy?.scope_value ?? "");
  const [days, setDays] = useState(String(policy?.retention_period_days ?? 2192));
  const [action, setAction] = useState(policy?.retention_action ?? "archive");
  const [appliesTo, setAppliesTo] = useState(policy?.applies_to ?? "documents");
  const [isActive, setIsActive] = useState(policy?.is_active ?? true);
  const [reference, setReference] = useState(policy?.regulation_reference ?? "");
  const [error, setError] = useState<string | null>(null);

  const vocabQ = useQuery({
    queryKey: ["retention", "vocabulary"],
    queryFn: () => apiFetch<Vocabulary>(`${RETENTION_BASE}/policies/vocabulary`),
    staleTime: Infinity,
  });

  const mut = useMutation({
    mutationFn: () => {
      const payload = {
        name,
        description: description || null,
        scope_type: scopeType,
        scope_value: scopeType === "global" ? "" : scopeValue,
        retention_period_days: Number(days),
        retention_action: action,
        applies_to: appliesTo,
        is_active: isActive,
        regulation_reference: reference || null,
      };
      return policy
        ? apiPatch(`${RETENTION_BASE}/policies/${policy.id}`, payload)
        : apiPost(`${RETENTION_BASE}/policies`, payload);
    },
    onSuccess: () => { toast({ title: policy ? "Policy saved" : "Policy created" }); onSaved(); },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "duplicate_scope"
          ? "Another policy already covers that scope."
          : e.message,
      ),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{policy ? "Edit Retention Policy" : "New Retention Policy"}</DialogTitle>
          <DialogDescription>
            The most specific matching policy governs a document: content type, then brand, then
            country, then global.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="policy-name">Name <span className="text-destructive">*</span></Label>
            <Input id="policy-name" value={name} onChange={(e) => setName(e.target.value)}
              data-testid="input-policy-name" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Scope</Label>
              <Select value={scopeType} onValueChange={setScopeType}>
                <SelectTrigger data-testid="select-policy-scope"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(vocabQ.data?.scope_types ?? [scopeType]).map((s) => (
                    <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="policy-scope-value">
                Scope value {scopeType !== "global" && <span className="text-destructive">*</span>}
              </Label>
              <Input
                id="policy-scope-value"
                value={scopeType === "global" ? "" : scopeValue}
                onChange={(e) => setScopeValue(e.target.value)}
                disabled={scopeType === "global"}
                placeholder={scopeType === "country" ? "e.g. IN" : scopeType === "global" ? "—" : "id"}
                data-testid="input-policy-scope-value"
              />
              {scopeType === "country" && (
                <p className="text-[11px] text-muted-foreground">
                  Two-letter ISO code, matching this system's country data (IN, VN, MM, NP).
                </p>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="policy-days">Retention period (days)</Label>
              <Input
                id="policy-days"
                type="number"
                value={days}
                onChange={(e) => setDays(e.target.value)}
                data-testid="input-policy-days"
              />
              {Number(days) > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  ≈ {(Number(days) / 365).toFixed(1)} years from approval.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Action at end of period</Label>
              <Select value={action} onValueChange={setAction}>
                <SelectTrigger data-testid="select-policy-action"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(vocabQ.data?.actions ?? [action]).map((a) => (
                    <SelectItem key={a} value={a}>{a.replace(/_/g, " ")}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                None of these deletes anything.
              </p>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Applies to</Label>
            <Select value={appliesTo} onValueChange={setAppliesTo}>
              <SelectTrigger data-testid="select-policy-applies-to"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(vocabQ.data?.applies_to ?? [appliesTo]).map((a) => (
                  <SelectItem key={a} value={a}>{a}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-description">Description</Label>
            <Textarea id="policy-description" rows={2} value={description}
              onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="policy-reference">Regulation reference</Label>
            <Input id="policy-reference" value={reference} onChange={(e) => setReference(e.target.value)}
              placeholder="Your own counsel's citation for this period." />
          </div>
          <div className="flex items-center gap-2">
            <Switch id="policy-active" checked={isActive} onCheckedChange={setIsActive} />
            <Label htmlFor="policy-active">Active</Label>
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!name.trim() || mut.isPending}
            data-testid="button-save-policy"
          >
            {mut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : policy ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
