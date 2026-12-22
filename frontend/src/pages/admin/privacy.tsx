import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

interface Consent {
  id: number;
  data_subject_name: string;
  data_subject_email: string | null;
  data_subject_type: string;
  consent_basis: string;
  consent_scope: string | null;
  consent_given_at: string | null;
  consent_expiry: string | null;
  consent_withdrawn_at: string | null;
  status: string;
  related_asset_ids: number[];
}

interface DsarRequest {
  id: number;
  request_type: string;
  data_subject_name: string;
  data_subject_email: string | null;
  status: string;
  due_date: string;
  response_notes: string | null;
  related_asset_ids: number[];
}

function parseIds(raw: string): number[] {
  return raw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
}

export default function PrivacyPage() {
  const qc = useQueryClient();
  const [creatingConsent, setCreatingConsent] = useState(false);
  const [creatingDsar, setCreatingDsar] = useState(false);
  const [consentForm, setConsentForm] = useState({
    data_subject_name: "", data_subject_email: "", data_subject_type: "patient",
    consent_basis: "consent", consent_scope: "", related_asset_ids: "",
  });
  const [dsarForm, setDsarForm] = useState({
    request_type: "access", data_subject_name: "", data_subject_email: "", related_asset_ids: "",
  });

  const consents = useQuery({
    queryKey: ["privacy-consents"],
    queryFn: () => apiFetch<{ consents: Consent[] }>("/api/admin/privacy/consents"),
  });
  const dsars = useQuery({
    queryKey: ["privacy-dsar"],
    queryFn: () => apiFetch<{ requests: DsarRequest[] }>("/api/admin/privacy/dsar"),
  });

  const createConsent = useMutation({
    mutationFn: () =>
      apiPost("/api/admin/privacy/consents", {
        ...consentForm,
        related_asset_ids: parseIds(consentForm.related_asset_ids),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["privacy-consents"] });
      setCreatingConsent(false);
      toast({ title: "Consent record created" });
    },
  });

  const withdraw = useMutation({
    mutationFn: (id: number) => apiPatch(`/api/admin/privacy/consents/${id}`, { withdraw: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["privacy-consents"] });
      toast({ title: "Consent withdrawn", description: "Related assets are now blocked from distribution." });
    },
  });

  const createDsar = useMutation({
    mutationFn: () =>
      apiPost("/api/admin/privacy/dsar", {
        ...dsarForm,
        related_asset_ids: parseIds(dsarForm.related_asset_ids),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["privacy-dsar"] });
      setCreatingDsar(false);
      toast({ title: "DSAR logged" });
    },
  });

  const erase = useMutation({
    mutationFn: (id: number) =>
      apiPost<{ erased: number[]; blocked: Array<{ asset_id: number; reason: string }> }>(
        `/api/admin/privacy/dsar/${id}/erase`, {},
      ),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: ["privacy-dsar"] });
      toast({
        title: "Erasure executed",
        description: `${data.erased.length} erased, ${data.blocked.length} retained (legal hold or retention).`,
      });
    },
    onError: (e: Error) => toast({ title: "Erasure failed", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <ShieldCheck className="h-5 w-5" /> Privacy
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Consent records for people appearing in assets, and data-subject requests under GDPR.
        </p>
      </div>

      <Tabs defaultValue="consents">
        <TabsList>
          <TabsTrigger value="consents">Consent records</TabsTrigger>
          <TabsTrigger value="dsar">DSAR requests</TabsTrigger>
        </TabsList>

        <TabsContent value="consents" className="space-y-3 mt-3">
          <Button size="sm" onClick={() => setCreatingConsent(true)}>
            <Plus className="h-4 w-4 mr-1" /> New consent record
          </Button>
          <Card className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Data subject</th>
                  <th className="text-left px-3 py-2 font-medium">Type</th>
                  <th className="text-left px-3 py-2 font-medium">Basis</th>
                  <th className="text-left px-3 py-2 font-medium">Expiry</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {consents.data?.consents.map((c) => (
                  <tr key={c.id} className="border-t">
                    <td className="px-3 py-2">
                      <div className="font-medium">{c.data_subject_name}</div>
                      <div className="text-xs text-muted-foreground">{c.data_subject_email}</div>
                    </td>
                    <td className="px-3 py-2">{c.data_subject_type}</td>
                    <td className="px-3 py-2">{c.consent_basis}</td>
                    <td className="px-3 py-2">{c.consent_expiry?.slice(0, 10) ?? "—"}</td>
                    <td className="px-3 py-2">
                      <Badge variant="outline" className={c.status === "withdrawn" ? "bg-red-100 text-red-800 border-red-200" : ""}>
                        {c.status}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 text-right">
                      {c.status !== "withdrawn" && (
                        <Button size="sm" variant="ghost" onClick={() => withdraw.mutate(c.id)}>Withdraw</Button>
                      )}
                    </td>
                  </tr>
                ))}
                {consents.data?.consents.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">No consent records.</td></tr>
                )}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        <TabsContent value="dsar" className="space-y-3 mt-3">
          <Button size="sm" onClick={() => setCreatingDsar(true)}>
            <Plus className="h-4 w-4 mr-1" /> Log DSAR
          </Button>
          <Card className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Data subject</th>
                  <th className="text-left px-3 py-2 font-medium">Type</th>
                  <th className="text-left px-3 py-2 font-medium">Due</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {dsars.data?.requests.map((r) => (
                  <tr key={r.id} className="border-t">
                    <td className="px-3 py-2">
                      <div className="font-medium">{r.data_subject_name}</div>
                      <div className="text-xs text-muted-foreground">{r.data_subject_email}</div>
                    </td>
                    <td className="px-3 py-2">{r.request_type}</td>
                    <td className="px-3 py-2">{r.due_date?.slice(0, 10)}</td>
                    <td className="px-3 py-2"><Badge variant="outline">{r.status}</Badge></td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <Button asChild size="sm" variant="ghost">
                        <a href={`/api/admin/privacy/dsar/${r.id}/export`}>
                          <Download className="h-3.5 w-3.5 mr-1" /> Export
                        </a>
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => erase.mutate(r.id)}>
                        <Trash2 className="h-3.5 w-3.5 mr-1" /> Erase
                      </Button>
                    </td>
                  </tr>
                ))}
                {dsars.data?.requests.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">No requests.</td></tr>
                )}
              </tbody>
            </table>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={creatingConsent} onOpenChange={setCreatingConsent}>
        <DialogContent>
          <DialogHeader><DialogTitle>New consent record</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="c-name" className="text-xs">Data subject name</Label>
              <Input id="c-name" value={consentForm.data_subject_name}
                onChange={(e) => setConsentForm({ ...consentForm, data_subject_name: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="c-email" className="text-xs">Email</Label>
              <Input id="c-email" value={consentForm.data_subject_email}
                onChange={(e) => setConsentForm({ ...consentForm, data_subject_email: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="c-type" className="text-xs">Subject type</Label>
                <select id="c-type" className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                  value={consentForm.data_subject_type}
                  onChange={(e) => setConsentForm({ ...consentForm, data_subject_type: e.target.value })}>
                  <option value="patient">Patient</option>
                  <option value="hcp">HCP</option>
                  <option value="model">Model</option>
                  <option value="employee">Employee</option>
                </select>
              </div>
              <div>
                <Label htmlFor="c-basis" className="text-xs">Lawful basis</Label>
                <select id="c-basis" className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                  value={consentForm.consent_basis}
                  onChange={(e) => setConsentForm({ ...consentForm, consent_basis: e.target.value })}>
                  <option value="consent">Consent</option>
                  <option value="contract">Contract</option>
                  <option value="legitimate_interest">Legitimate interest</option>
                  <option value="legal_obligation">Legal obligation</option>
                </select>
              </div>
            </div>
            <div>
              <Label htmlFor="c-assets" className="text-xs">Related asset IDs (comma separated)</Label>
              <Input id="c-assets" value={consentForm.related_asset_ids}
                onChange={(e) => setConsentForm({ ...consentForm, related_asset_ids: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreatingConsent(false)}>Cancel</Button>
            <Button disabled={!consentForm.data_subject_name.trim()} onClick={() => createConsent.mutate()}>Create</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={creatingDsar} onOpenChange={setCreatingDsar}>
        <DialogContent>
          <DialogHeader><DialogTitle>Log a data-subject request</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="d-type" className="text-xs">Request type</Label>
              <select id="d-type" className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={dsarForm.request_type}
                onChange={(e) => setDsarForm({ ...dsarForm, request_type: e.target.value })}>
                <option value="access">Access</option>
                <option value="erasure">Erasure</option>
                <option value="rectification">Rectification</option>
                <option value="portability">Portability</option>
                <option value="restriction">Restriction</option>
              </select>
            </div>
            <div>
              <Label htmlFor="d-name" className="text-xs">Data subject name</Label>
              <Input id="d-name" value={dsarForm.data_subject_name}
                onChange={(e) => setDsarForm({ ...dsarForm, data_subject_name: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="d-email" className="text-xs">Email</Label>
              <Input id="d-email" value={dsarForm.data_subject_email}
                onChange={(e) => setDsarForm({ ...dsarForm, data_subject_email: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="d-assets" className="text-xs">Related asset IDs (comma separated)</Label>
              <Input id="d-assets" value={dsarForm.related_asset_ids}
                onChange={(e) => setDsarForm({ ...dsarForm, related_asset_ids: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreatingDsar(false)}>Cancel</Button>
            <Button disabled={!dsarForm.data_subject_name.trim()} onClick={() => createDsar.mutate()}>Log request</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
