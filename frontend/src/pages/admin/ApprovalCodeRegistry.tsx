import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, Search, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Tenant-wide approval code registry (migration 050).
//
// Distinct from admin/approval-codes, which manages code TEMPLATES. This page
// is the searchable record of codes that have actually been ISSUED — the thing
// a regulator or a field team asks about by number.
// ---------------------------------------------------------------------------

interface RegistryRow {
  id: number;
  code: string;
  status: "active" | "superseded" | "revoked" | "expired";
  document_id: number | null;
  document_number: string | null;
  document_title: string | null;
  brand_name: string | null;
  molecule_name: string | null;
  country_code: string | null;
  issued_at: string;
  issued_by_name: string | null;
  expiry_date: string | null;
  revoked_at: string | null;
  revoked_by_name: string | null;
  revocation_reason: string | null;
  expired_at: string | null;
  superseded_at: string | null;
  stage_name: string | null;
}

interface RegistryPage {
  rows: RegistryRow[];
  total: number;
  page: number;
  page_size: number;
}

interface CodeDetail {
  code: RegistryRow;
  signatures: Array<{
    id: number; signer_name_snapshot: string; signer_email_snapshot: string;
    meaning: string; statement_text: string; intent: string; signed_at: string;
  }>;
  downstream: {
    translations: Array<{
      id: number; target_language_label: string; target_country_code: string;
      translation_status: string; requires_update: boolean;
    }>;
    referencing_documents: Array<{ id: number; document_number: string; title: string }>;
  };
}

const STATUS_STYLE: Record<RegistryRow["status"], string> = {
  active:     "bg-emerald-500/10 text-emerald-700 border-emerald-500/30",
  superseded: "bg-slate-500/10 text-slate-700 border-slate-500/30",
  revoked:    "bg-red-500/10 text-red-700 border-red-500/30",
  expired:    "bg-amber-500/10 text-amber-700 border-amber-500/30",
};

function StatusBadge({ status }: { status: RegistryRow["status"] }) {
  return (
    <span className={cn(
      "inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide font-medium",
      STATUS_STYLE[status],
    )}>
      {status}
    </span>
  );
}

function fmt(d: string | null): string {
  if (!d) return "—";
  const parsed = new Date(d);
  return Number.isNaN(parsed.getTime()) ? d : parsed.toLocaleDateString();
}

export default function ApprovalCodeRegistry() {
  const { user, userType } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const qc = useQueryClient();

  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [countryCode, setCountryCode] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [detailCode, setDetailCode] = useState<string | null>(null);
  const [revokeRow, setRevokeRow] = useState<RegistryRow | null>(null);

  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (status !== "all") params.set("status", status);
  if (countryCode.trim()) params.set("country_code", countryCode.trim());
  if (dateFrom) params.set("date_from", dateFrom);
  if (dateTo) params.set("date_to", dateTo);
  params.set("page", String(page));
  params.set("page_size", "25");

  const listQ = useQuery({
    queryKey: ["approval-code-registry", params.toString()],
    queryFn: () => apiFetch<RegistryPage>(`/api/approval-codes?${params.toString()}`),
  });

  const detailQ = useQuery({
    queryKey: ["approval-code-detail", detailCode],
    queryFn: () => apiFetch<CodeDetail>(`/api/approval-codes/${encodeURIComponent(detailCode!)}`),
    enabled: detailCode != null,
  });

  const totalPages = Math.max(1, Math.ceil((listQ.data?.total ?? 0) / (listQ.data?.page_size ?? 25)));

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold">Approval Code Registry</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Every approval code this organisation has issued, with its document, signers and
          current status.
        </p>
      </div>

      <Card className="p-4 mb-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <Label htmlFor="registry-q" className="text-xs">Search</Label>
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                id="registry-q"
                data-testid="input-registry-search"
                className="pl-8"
                placeholder="Code, document number or title"
                value={q}
                onChange={(e) => { setQ(e.target.value); setPage(1); }}
              />
            </div>
          </div>
          <div>
            <Label htmlFor="registry-status" className="text-xs">Status</Label>
            <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
              <SelectTrigger id="registry-status" data-testid="select-registry-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="superseded">Superseded</SelectItem>
                <SelectItem value="revoked">Revoked</SelectItem>
                <SelectItem value="expired">Expired</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label htmlFor="registry-country" className="text-xs">Country</Label>
            <Input
              id="registry-country"
              placeholder="e.g. IND"
              value={countryCode}
              onChange={(e) => { setCountryCode(e.target.value); setPage(1); }}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label htmlFor="registry-from" className="text-xs">Issued from</Label>
              <Input id="registry-from" type="date" value={dateFrom}
                onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} />
            </div>
            <div>
              <Label htmlFor="registry-to" className="text-xs">to</Label>
              <Input id="registry-to" type="date" value={dateTo}
                onChange={(e) => { setDateTo(e.target.value); setPage(1); }} />
            </div>
          </div>
        </div>
      </Card>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Code</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Document</TableHead>
                <TableHead>Brand / Molecule</TableHead>
                <TableHead>Country</TableHead>
                <TableHead>Issued</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {listQ.isLoading && (
                <TableRow><TableCell colSpan={8} className="text-sm text-muted-foreground py-6">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!listQ.isLoading && (listQ.data?.rows.length ?? 0) === 0 && (
                <TableRow><TableCell colSpan={8} className="text-sm text-muted-foreground py-6">
                  No approval codes match these filters.
                </TableCell></TableRow>
              )}
              {listQ.data?.rows.map((r) => (
                <TableRow key={r.id} data-testid={`row-code-${r.id}`}>
                  <TableCell className="font-mono text-xs">{r.code}</TableCell>
                  <TableCell><StatusBadge status={r.status} /></TableCell>
                  <TableCell className="text-xs">
                    <div className="font-mono">{r.document_number ?? "—"}</div>
                    <div className="text-muted-foreground truncate max-w-[220px]">{r.document_title ?? ""}</div>
                  </TableCell>
                  <TableCell className="text-xs">
                    <div>{r.brand_name ?? "—"}</div>
                    <div className="text-muted-foreground">{r.molecule_name ?? ""}</div>
                  </TableCell>
                  <TableCell className="text-xs">{r.country_code ?? "—"}</TableCell>
                  <TableCell className="text-xs">
                    <div>{fmt(r.issued_at)}</div>
                    <div className="text-muted-foreground">{r.issued_by_name ?? ""}</div>
                  </TableCell>
                  <TableCell className="text-xs">{fmt(r.expiry_date)}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button variant="ghost" size="sm" onClick={() => setDetailCode(r.code)}>
                      Details
                    </Button>
                    {isTenantAdmin && r.status === "active" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-600"
                        data-testid={`button-revoke-${r.id}`}
                        onClick={() => setRevokeRow(r)}
                      >
                        <ShieldOff className="h-3.5 w-3.5 mr-1" /> Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      <div className="flex items-center justify-between mt-3 text-sm">
        <span className="text-muted-foreground">
          {listQ.data?.total ?? 0} code{(listQ.data?.total ?? 0) === 1 ? "" : "s"}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Previous
          </Button>
          <span className="text-xs text-muted-foreground">Page {page} of {totalPages}</span>
          <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Next
          </Button>
        </div>
      </div>

      {/* Detail ------------------------------------------------------------ */}
      <Dialog open={detailCode != null} onOpenChange={(o) => { if (!o) setDetailCode(null); }}>
        <DialogContent className="sm:max-w-[680px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-mono text-base">{detailCode}</DialogTitle>
            <DialogDescription>Approval code detail and downstream material.</DialogDescription>
          </DialogHeader>
          {detailQ.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {detailQ.data && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <Field label="Status"><StatusBadge status={detailQ.data.code.status} /></Field>
                <Field label="Document">
                  {detailQ.data.code.document_number ?? "—"}
                  <span className="block text-xs text-muted-foreground">{detailQ.data.code.document_title}</span>
                </Field>
                <Field label="Current stage">{detailQ.data.code.stage_name ?? "—"}</Field>
                <Field label="Brand / molecule">
                  {detailQ.data.code.brand_name ?? "—"}
                  <span className="block text-xs text-muted-foreground">{detailQ.data.code.molecule_name}</span>
                </Field>
                <Field label="Issued">
                  {fmt(detailQ.data.code.issued_at)}
                  <span className="block text-xs text-muted-foreground">{detailQ.data.code.issued_by_name}</span>
                </Field>
                <Field label="Expires">{fmt(detailQ.data.code.expiry_date)}</Field>
                {detailQ.data.code.status === "revoked" && (
                  <>
                    <Field label="Revoked">
                      {fmt(detailQ.data.code.revoked_at)}
                      <span className="block text-xs text-muted-foreground">{detailQ.data.code.revoked_by_name}</span>
                    </Field>
                    <Field label="Revocation reason">{detailQ.data.code.revocation_reason ?? "—"}</Field>
                  </>
                )}
                {detailQ.data.code.status === "expired" && (
                  <Field label="Expired at">{fmt(detailQ.data.code.expired_at)}</Field>
                )}
                {detailQ.data.code.status === "superseded" && (
                  <Field label="Superseded at">{fmt(detailQ.data.code.superseded_at)}</Field>
                )}
              </div>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                  E-signatures ({detailQ.data.signatures.length})
                </h3>
                {detailQ.data.signatures.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No signatures recorded.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {detailQ.data.signatures.map((s) => (
                      <li key={s.id} className="text-xs border-l-2 border-muted pl-2">
                        <span className="font-medium">{s.signer_name_snapshot}</span>{" "}
                        <span className="text-muted-foreground">({s.signer_email_snapshot})</span>
                        {" — "}{s.meaning} / {s.intent} · {fmt(s.signed_at)}
                        <span className="block text-muted-foreground italic">“{s.statement_text}”</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                  Downstream material
                </h3>
                {detailQ.data.downstream.translations.length === 0 &&
                 detailQ.data.downstream.referencing_documents.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Nothing downstream uses this code.</p>
                ) : (
                  <ul className="text-xs space-y-1">
                    {detailQ.data.downstream.translations.map((t) => (
                      <li key={`t-${t.id}`}>
                        Translation — {t.target_language_label} ({t.target_country_code}), {t.translation_status}
                        {t.requires_update && (
                          <span className="ml-1.5 text-amber-600 font-medium">needs update</span>
                        )}
                      </li>
                    ))}
                    {detailQ.data.downstream.referencing_documents.map((d) => (
                      <li key={`d-${d.id}`}>
                        Referenced by <span className="font-mono">{d.document_number}</span> — {d.title}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Revoke ------------------------------------------------------------ */}
      {revokeRow && (
        <RevokeDialog
          row={revokeRow}
          onClose={() => setRevokeRow(null)}
          onDone={() => {
            setRevokeRow(null);
            qc.invalidateQueries({ queryKey: ["approval-code-registry"] });
            qc.invalidateQueries({ queryKey: ["approval-code-detail"] });
          }}
        />
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div>{children}</div>
    </div>
  );
}

function RevokeDialog({
  row, onClose, onDone,
}: {
  row: RegistryRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRevoke() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{ flaggedDocumentIds: number[]; flaggedTranslationIds: number[] }>(
        `/api/approval-codes/${encodeURIComponent(row.code)}/revoke`,
        { method: "POST", body: JSON.stringify({ reason: reason.trim(), password }) },
      );
      toast({
        title: `Approval code ${row.code} revoked.`,
        description:
          `${res.flaggedDocumentIds.length} document(s) and ${res.flaggedTranslationIds.length} ` +
          "translation(s) flagged for re-review.",
      });
      onDone();
    } catch (e) {
      const err = e as Error & { payload?: { message?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-red-600">
            <AlertTriangle className="h-4 w-4" /> Revoke approval code
          </DialogTitle>
          <DialogDescription>
            Revoking <span className="font-mono">{row.code}</span> voids the approval it represents.
            The document, anything citing it, and its translations are flagged for re-review, and the
            owner plus every signer are notified.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="revoke-reason">Reason</Label>
            <Textarea
              id="revoke-reason"
              data-testid="input-revoke-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why is this approval being withdrawn?"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="revoke-password">Confirm your password</Label>
            <Input
              id="revoke-password"
              data-testid="input-revoke-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {error && (
            <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button
            variant="destructive"
            onClick={handleRevoke}
            disabled={reason.trim().length < 10 || !password || submitting}
            data-testid="button-confirm-revoke"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Revoke Code
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
