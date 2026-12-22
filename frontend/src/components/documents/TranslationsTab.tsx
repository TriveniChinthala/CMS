import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ISO_ALPHA3_OPTIONS } from "@/lib/iso-countries";
import { Globe2, Plus, AlertTriangle, ArrowRight, GitCompare } from "lucide-react";

interface TranslationRow {
  id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  translation_status: string;
  translated_document_id: number | null;
  translated_document_number: string | null;
  translated_document_title: string | null;
  translator_name: string | null;
  translator_email: string | null;
  submitted_at: string | null;
  requires_update: boolean;
  update_reason: string | null;
}
interface SourceView {
  is_source: true;
  translations: TranslationRow[];
  summary: {
    total_languages: number; approved: number; in_review: number;
    in_translation: number; pending: number; source_updated: number; coverage_pct: number;
  };
}
interface TranslationView {
  is_source: false;
  source_document: { id: number; document_number: string; title: string; country: string | null; language: string; current_version: number; last_updated: string } | null;
  translation_info?: { id: number; target_language: string; target_country: string; status: string; translator_name: string | null; requires_update: boolean; update_reason: string | null };
  translations?: [];
}
type TranslationsView = SourceView | TranslationView;

const STATUS_STYLE: Record<string, string> = {
  pending: "bg-muted text-muted-foreground border-border",
  assigned: "bg-blue-50 text-blue-700 border-blue-200",
  in_translation: "bg-blue-100 text-blue-800 border-blue-300",
  submitted: "bg-amber-50 text-amber-700 border-amber-200",
  under_review: "bg-amber-100 text-amber-800 border-amber-300",
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  source_updated: "bg-red-50 text-red-700 border-red-200",
};
const STATUS_LABEL: Record<string, string> = {
  pending: "Pending", assigned: "Assigned", in_translation: "In Translation", submitted: "Submitted",
  under_review: "Under Review", approved: "Approved", source_updated: "Source Updated",
};

export function TranslationsTab({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [showAddLanguage, setShowAddLanguage] = useState(false);
  const [languageCode, setLanguageCode] = useState("");
  const [languageLabel, setLanguageLabel] = useState("");
  const [countryCode, setCountryCode] = useState("");

  const viewQ = useQuery({
    queryKey: ["document-translations", documentId],
    queryFn: () => apiFetch<TranslationsView>(`/api/documents/${documentId}/translations`),
  });

  const addLanguageMut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${documentId}/translations`, {
      target_language_code: languageCode.trim(), target_language_label: languageLabel.trim(), target_country_code: countryCode,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["document-translations", documentId] });
      setShowAddLanguage(false); setLanguageCode(""); setLanguageLabel(""); setCountryCode("");
    },
  });

  const createDocMut = useMutation({
    mutationFn: (translationId: number) => apiPost(`/api/documents/${documentId}/translations/${translationId}/create-document`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document-translations", documentId] }),
  });

  const createAllPendingMut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${documentId}/translations/create-all-pending`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document-translations", documentId] }),
  });

  const acknowledgeMut = useMutation({
    mutationFn: (translationId: number) => apiPost(`/api/documents/${documentId}/translations/${translationId}/acknowledge-update`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document-translations", documentId] }),
  });

  if (viewQ.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const view = viewQ.data;
  if (!view) return null;

  if (!view.is_source && view.source_document) {
    const info = view.translation_info!;
    return (
      <div className="space-y-4">
        <Card className="p-4 bg-muted/40 flex items-start gap-3">
          <Globe2 className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
          <div className="text-sm space-y-1">
            <p>
              This is a <strong>{info.target_language}</strong> translation of{" "}
              <Link to={`/app/documents/${view.source_document.id}`} className="underline font-medium">
                {view.source_document.document_number}
              </Link>{" "}
              ({view.source_document.title}).
            </p>
            <Badge variant="outline" className={STATUS_STYLE[info.status]}>{STATUS_LABEL[info.status] ?? info.status}</Badge>
          </div>
        </Card>

        {info.requires_update && (
          <Card className="p-4 border-red-300 bg-red-50 dark:bg-red-950/30 space-y-2">
            <div className="flex items-center gap-2 text-sm font-medium text-red-700">
              <AlertTriangle className="h-4 w-4" /> Source document has changed
            </div>
            {info.update_reason && <p className="text-sm text-red-700">{info.update_reason}</p>}
            <Button size="sm" variant="outline" onClick={() => acknowledgeMut.mutate(info.id)} disabled={acknowledgeMut.isPending}>
              Acknowledge &amp; Update
            </Button>
          </Card>
        )}

        <Link to={`/app/documents/${documentId}/translation-compare`}>
          <Button size="sm" variant="outline"><GitCompare className="h-4 w-4 mr-1" /> Compare with Source</Button>
        </Link>
      </div>
    );
  }

  if (!view.is_source) {
    return <p className="text-sm text-muted-foreground">This document has no translations, and is not itself a translation.</p>;
  }

  const { translations, summary } = view;
  const segments = [
    { key: "approved", color: "bg-emerald-500", n: summary.approved },
    { key: "in_review", color: "bg-amber-500", n: summary.in_review },
    { key: "in_translation", color: "bg-blue-500", n: summary.in_translation },
    { key: "source_updated", color: "bg-red-500", n: summary.source_updated },
    { key: "pending", color: "bg-muted-foreground/30", n: summary.pending },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <p className="text-sm text-muted-foreground">
          {summary.total_languages} language{summary.total_languages !== 1 ? "s" : ""} · {summary.approved} approved · {summary.in_review} in review ·{" "}
          {summary.in_translation} in translation · {summary.pending} pending
          {summary.source_updated > 0 && <> · {summary.source_updated} source updated</>}
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => setShowAddLanguage((s) => !s)}><Plus className="h-4 w-4 mr-1" /> Add Language</Button>
          {summary.pending > 0 && (
            <Button size="sm" onClick={() => createAllPendingMut.mutate()} disabled={createAllPendingMut.isPending}>
              {createAllPendingMut.isPending ? "Creating…" : "Create All Pending"}
            </Button>
          )}
        </div>
      </div>

      <div className="h-2 rounded-full overflow-hidden flex w-full bg-muted">
        {segments.filter((s) => s.n > 0).map((s) => (
          <div key={s.key} className={s.color} style={{ width: `${(s.n / summary.total_languages) * 100}%` }} />
        ))}
      </div>

      {showAddLanguage && (
        <Card className="p-4 space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label className="text-xs">Language code</Label>
              <Input value={languageCode} onChange={(e) => setLanguageCode(e.target.value)} placeholder="e.g. th-TH" className="h-8" />
            </div>
            <div>
              <Label className="text-xs">Language name</Label>
              <Input value={languageLabel} onChange={(e) => setLanguageLabel(e.target.value)} placeholder="e.g. Thai" className="h-8" />
            </div>
            <div>
              <Label className="text-xs">Target country</Label>
              <Select value={countryCode} onValueChange={setCountryCode}>
                <SelectTrigger className="h-8"><SelectValue placeholder="Select" /></SelectTrigger>
                <SelectContent>{ISO_ALPHA3_OPTIONS.map((c) => <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          <Button size="sm" onClick={() => addLanguageMut.mutate()} disabled={!languageCode || !languageLabel || !countryCode || addLanguageMut.isPending}>
            {addLanguageMut.isPending ? "Adding…" : "Add"}
          </Button>
          {addLanguageMut.isError && <p className="text-xs text-destructive">{(addLanguageMut.error as Error).message}</p>}
        </Card>
      )}

      <div className="border rounded-md overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th className="text-left px-3 py-2 font-medium">Language</th>
              <th className="text-left px-3 py-2 font-medium">Country</th>
              <th className="text-left px-3 py-2 font-medium">Document #</th>
              <th className="text-left px-3 py-2 font-medium">Status</th>
              <th className="text-left px-3 py-2 font-medium">Translator</th>
              <th className="text-left px-3 py-2 font-medium">Submitted</th>
              <th className="text-right px-3 py-2 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {translations.map((t) => (
              <tr key={t.id} className="border-t">
                <td className="px-3 py-2">{t.target_language_label}</td>
                <td className="px-3 py-2">{t.target_country_code}</td>
                <td className="px-3 py-2">{t.translated_document_number ?? "—"}</td>
                <td className="px-3 py-2">
                  <Badge variant="outline" className={STATUS_STYLE[t.requires_update ? "source_updated" : t.translation_status]}>
                    {t.requires_update ? "Source Updated" : (STATUS_LABEL[t.translation_status] ?? t.translation_status)}
                  </Badge>
                </td>
                <td className="px-3 py-2 text-muted-foreground">{t.translator_name ?? "—"}</td>
                <td className="px-3 py-2 text-muted-foreground">{t.submitted_at ? new Date(t.submitted_at).toLocaleDateString() : "—"}</td>
                <td className="px-3 py-2 text-right">
                  {t.translated_document_id ? (
                    <Link to={`/app/documents/${t.translated_document_id}`}>
                      <Button size="sm" variant="ghost"><ArrowRight className="h-3.5 w-3.5 mr-1" /> View</Button>
                    </Link>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => createDocMut.mutate(t.id)} disabled={createDocMut.isPending}>
                      {createDocMut.isPending ? "Translating…" : "Create AI Draft"}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {createDocMut.isError && <p className="text-xs text-destructive">{(createDocMut.error as Error).message}</p>}
    </div>
  );
}
