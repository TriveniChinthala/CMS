import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Input } from "@/components/ui/input";
import { agentKeys, type AgentSessionScope } from "@/features/agent-studio";
import { PanelState } from "@/features/agent-studio/PanelState";
import type { DocumentChoice } from "./runInputs";

interface DamAsset { id: number; file_name: string; mime_type: string }
interface PiDoc {
  id: number;
  brand_id: number | null;
  brand_name?: string | null;
  country_code?: string | null;
  version: string;
  status: string;
  effective_date?: string | null;
  file_name?: string | null;
  sections?: Array<{ id: number; section_name: string; section_code: string | null; content?: string | null }>;
}
interface DocAsset {
  id: number;
  file_name: string;
  mime_type: string;
  document_version_id: number | null;
  storage_provider: string;
}
interface HarvestDocument {
  current_version_id: number | null;
  brand_id: number | null;
  molecule_id: number | null;
  target_country: string | null;
}

const key = (c: DocumentChoice) =>
  "asset_id" in c ? `asset:${c.asset_id}` : `pi:${c.pi_document_id}`;

/**
 * Choose CMS documents for a DocumentRef input: DAM PDF assets or PI document
 * PDFs. The server resolves, authorizes and pins each reference.
 */
export function DocumentPicker({
  scope,
  multiple,
  value,
  onChange,
  label,
}: {
  scope: AgentSessionScope;
  multiple: boolean;
  value: DocumentChoice[];
  onChange: (v: DocumentChoice[]) => void;
  label: string;
}) {
  const [source, setSource] = useState<"dam" | "pi">("dam");
  const [search, setSearch] = useState("");
  const q = useQuery({
    queryKey: [...agentKeys.scope(scope), "playground-sources", source, search],
    queryFn: async ({ signal }) => {
      if (source === "dam") {
        const params = new URLSearchParams({ q: search, format: "pdf", page: "1" });
        const data = await apiFetch<{ assets: DamAsset[] }>(`/api/dam/assets?${params}`, { signal });
        return data.assets
          .filter((a) => a.mime_type === "application/pdf")
          .map((a) => ({ choice: { asset_id: a.id } as DocumentChoice, label: a.file_name }));
      }
      const params = new URLSearchParams({ search, page: "1", per_page: "25" });
      const data = await apiFetch<PiDoc[] | { pi_documents: PiDoc[] }>(
        `/api/admin/reference/pi-documents?${params}`,
        { signal },
      );
      return (Array.isArray(data) ? data : data.pi_documents)
        .filter((p) => p.file_name)
        .map((p) => ({
          choice: { pi_document_id: p.id } as DocumentChoice,
          label: [p.brand_name, p.country_code, p.version, p.file_name].filter(Boolean).join(" · "),
        }));
    },
    retry: false,
  });
  const selected = new Set(value.map(key));
  return (
    <fieldset className="grid gap-2 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">
          Source
          <select
            aria-label={`${label} source`}
            className="h-9 rounded-md border bg-background px-2"
            value={source}
            onChange={(e) => setSource(e.target.value as "dam" | "pi")}
          >
            <option value="dam">DAM PDF assets</option>
            <option value="pi">PI documents</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Search
          <Input aria-label={`${label} search`} value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>
      <PanelState loading={q.isPending} error={q.error} />
      <ul className="max-h-56 overflow-auto rounded border text-sm empty:hidden">
        {(q.data ?? []).map(({ choice, label: text }) => (
          <li key={key(choice)} className="flex items-center gap-2 px-2 py-1">
            <input
              type={multiple ? "checkbox" : "radio"}
              name={`${label}-pick`}
              aria-label={text}
              checked={selected.has(key(choice))}
              onChange={(e) =>
                onChange(
                  multiple
                    ? e.target.checked
                      ? [...value, choice]
                      : value.filter((v) => key(v) !== key(choice))
                    : [choice],
                )
              }
            />
            {text}
          </li>
        ))}
      </ul>
      {q.data?.length === 0 && <p className="text-sm">No PDF documents found.</p>}
    </fieldset>
  );
}

export interface HarvestSelection {
  document_id: number;
  document_version_id: number;
  asset_ids: number[];
  selected_pi?: { reference_id: number; revision: string; section_ids?: number[] };
}

function piEffectiveDay(pi: PiDoc): string {
  return pi.effective_date ? String(pi.effective_date).slice(0, 10) : "";
}

function piLabel(p: PiDoc): string {
  return [p.brand_name, p.country_code, `v${p.version}`, p.file_name].filter(Boolean).join(" · ") || `PI ${p.id}`;
}

/**
 * Simplified Harvest source summary:
 * - Current-revision PDF attachments are automatically included (up to 8).
 * - Applicable approved PI document is automatically resolved by brand, market,
 *   and latest effective date, and ALL non-empty PI sections are sent to the
 *   Evidence Evaluator — business users never have to tick individual sections.
 * - A PI dropdown is shown only when multiple active PIs genuinely tie on
 *   effective date.
 */
export function HarvestSourceForm({
  scope,
  documentId: fixedDocumentId,
  onChange,
}: {
  scope: AgentSessionScope;
  documentId?: number;
  onChange: (v: HarvestSelection | null) => void;
}) {
  const [docText, setDocText] = useState(fixedDocumentId ? String(fixedDocumentId) : "");
  const documentId = fixedDocumentId ?? (Number(docText) > 0 ? Number(docText) : 0);
  const [chosenPiId, setChosenPiId] = useState(0);
  const material = useQuery({
    queryKey: [...agentKeys.scope(scope), "harvest-material", documentId],
    queryFn: ({ signal }) => apiFetch<{ document: HarvestDocument }>(`/api/documents/${documentId}`, { signal }),
    enabled: documentId > 0,
    retry: false,
  });
  const assets = useQuery({
    queryKey: [...agentKeys.scope(scope), "harvest-assets", documentId],
    queryFn: ({ signal }) => apiFetch<DocAsset[]>(`/api/documents/${documentId}/assets`, { signal }),
    enabled: documentId > 0,
    retry: false,
  });
  const pis = useQuery({
    queryKey: [...agentKeys.scope(scope), "harvest-pi-options"],
    queryFn: ({ signal }) => apiFetch<PiDoc[]>("/api/admin/reference/pi-documents", { signal }),
    retry: false,
  });
  const doc = material.data?.document;
  const revision = doc?.current_version_id;
  const market = doc?.target_country?.trim().toUpperCase();
  const currentPdfs = useMemo(
    () =>
      (assets.data ?? []).filter(
        (a) => revision != null && a.mime_type === "application/pdf" && a.document_version_id === revision,
      ),
    [assets.data, revision],
  );
  const pdfIds = useMemo(() => currentPdfs.map((a) => a.id), [currentPdfs]);
  const { matchingPis, tiedPis, autoPi } = useMemo(() => {
    const matches = (pis.data ?? [])
      .filter(
        (p) =>
          doc?.brand_id != null &&
          p.status === "active" &&
          p.brand_id === doc.brand_id &&
          (!market || p.country_code?.trim().toUpperCase() === market),
      )
      .sort((a, b) => {
        const cmp = piEffectiveDay(b).localeCompare(piEffectiveDay(a));
        return cmp !== 0 ? cmp : b.id - a.id;
      });
    if (matches.length === 0) return { matchingPis: matches, tiedPis: [] as PiDoc[], autoPi: null as PiDoc | null };
    const topDay = piEffectiveDay(matches[0]);
    const tied = matches.filter((p) => piEffectiveDay(p) === topDay);
    return {
      matchingPis: matches,
      tiedPis: tied,
      autoPi: tied.length === 1 ? tied[0] : null,
    };
  }, [pis.data, doc?.brand_id, market]);

  const resolvedPi = autoPi ?? (chosenPiId ? matchingPis.find((p) => p.id === chosenPiId) ?? null : null);
  const evidenceSectionsCount = useMemo(
    () => (resolvedPi?.sections ?? []).filter((s) => Boolean(s.content?.trim())).length,
    [resolvedPi],
  );
  const attachmentsReady = pdfIds.length >= 1 && pdfIds.length <= 8;
  const piReady = Boolean(resolvedPi && evidenceSectionsCount > 0 && evidenceSectionsCount <= 100);

  useEffect(() => {
    const ready =
      documentId > 0 &&
      Boolean(revision) &&
      doc?.brand_id != null &&
      doc.molecule_id != null &&
      attachmentsReady &&
      piReady &&
      resolvedPi != null;
    onChange(
      ready
        ? {
            document_id: documentId,
            document_version_id: revision!,
            asset_ids: pdfIds,
            selected_pi: { reference_id: resolvedPi.id, revision: resolvedPi.version },
          }
        : null,
    );
    // onChange is a stable setter from the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId, revision, doc?.brand_id, doc?.molecule_id, attachmentsReady, piReady, pdfIds, resolvedPi]);

  return (
    <fieldset className="grid gap-3 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">Harvest sources</legend>
      {!fixedDocumentId && (
        <DocumentSearch
          scope={scope}
          selectedId={documentId}
          onSelect={(id) => {
            setDocText(id ? String(id) : "");
            setChosenPiId(0);
          }}
        />
      )}
      <PanelState loading={documentId > 0 && (material.isPending || assets.isPending)} error={material.error || assets.error} />
      {doc && (doc.brand_id == null || doc.molecule_id == null) && (
        <p role="alert" className="text-sm text-destructive">This document needs a brand and molecule before Harvest can run.</p>
      )}
      {doc && assets.isSuccess && (
        <div className="grid gap-1 text-sm" data-testid="harvest-auto-attachments">
          <span className="font-medium">PDF attachments (included automatically)</span>
          {currentPdfs.length === 0 && (
            <p className="text-destructive">No PDF attachments on the current revision. Open the document and attach a versioned PDF.</p>
          )}
          {currentPdfs.length > 8 && (
            <p className="text-destructive">This revision has more than 8 PDF attachments, which exceeds the Harvest limit.</p>
          )}
          {currentPdfs.length > 0 && (
            <ul className="space-y-0.5 text-muted-foreground">
              {currentPdfs.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-2">
                  <span>{a.file_name}</span>
                  {a.storage_provider === "local" && (
                    <span className="text-xs text-muted-foreground">(local — staged automatically if readable)</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <PanelState loading={documentId > 0 && pis.isPending} error={pis.error} />
      {doc?.brand_id != null && pis.isSuccess && (
        <div className="grid gap-1 text-sm" data-testid="harvest-auto-pi">
          <span className="font-medium">Approved PI evidence</span>
          {matchingPis.length === 0 && (
            <p role="alert" className="text-destructive">
              {market
                ? `No active approved PI document matches this document’s brand and market (${market}).`
                : "No active approved PI document matches this document’s brand."}
            </p>
          )}
          {tiedPis.length > 1 && (
            <label className="grid max-w-md gap-1">
              <span className="text-muted-foreground">Multiple active PIs apply — choose which one to evaluate against:</span>
              <select
                aria-label="Approved PI revision"
                className="h-9 rounded-md border bg-background px-2"
                value={chosenPiId || ""}
                onChange={(e) => setChosenPiId(Number(e.target.value))}
              >
                <option value="">Choose PI document</option>
                {tiedPis.map((p) => (
                  <option key={p.id} value={p.id}>
                    {piLabel(p)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {resolvedPi && (
            <p className="text-muted-foreground" data-testid="harvest-resolved-pi-summary">
              {piLabel(resolvedPi)} ·{" "}
              {evidenceSectionsCount > 0
                ? `${evidenceSectionsCount} section${evidenceSectionsCount === 1 ? "" : "s"} included automatically`
                : "No evidence text found in this PI revision"}
            </p>
          )}
          {resolvedPi && evidenceSectionsCount === 0 && (
            <p role="alert" className="text-destructive">This approved PI revision has no sections with evidence text.</p>
          )}
          {resolvedPi && evidenceSectionsCount > 100 && (
            <p role="alert" className="text-destructive">This approved PI revision exceeds the 100-section evidence limit for one Harvest job.</p>
          )}
        </div>
      )}
    </fieldset>
  );
}

interface DocRow {
  id: number;
  title: string | null;
  document_number: string | null;
  status?: string | null;
}

/** Search CMS documents the user can read (the documents list API applies access rules). */
function DocumentSearch({
  scope,
  selectedId,
  onSelect,
}: {
  scope: AgentSessionScope;
  selectedId: number;
  onSelect: (id: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setTerm(search.trim()), 300);
    return () => window.clearTimeout(t);
  }, [search]);
  const q = useQuery({
    queryKey: [...agentKeys.scope(scope), "harvest-documents", term],
    queryFn: ({ signal }) =>
      apiFetch<{ documents: DocRow[] }>(
        `/api/documents?${new URLSearchParams({ q: term, per_page: "20", page: "1" })}`,
        { signal },
      ).then((r) => r.documents),
    retry: false,
  });
  return (
    <div className="grid gap-1.5 text-sm">
      <label className="grid max-w-md gap-1">
        Find the CMS document
        <Input
          type="search"
          aria-label="Search CMS documents"
          placeholder="Title or document number"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      <PanelState loading={q.isPending} error={q.error} />
      <ul className="max-h-48 overflow-auto rounded border empty:hidden" aria-label="Matching documents">
        {(q.data ?? []).map((d) => (
          <li key={d.id}>
            <label className="flex cursor-pointer items-center gap-2 px-2 py-1 hover:bg-muted">
              <input type="radio" name="harvest-document" checked={selectedId === d.id} onChange={() => onSelect(d.id)} />
              <span className="font-medium">{d.title || "Untitled"}</span>
              <span className="text-xs text-muted-foreground">
                {d.document_number ?? "#" + d.id}
                {d.status ? " · " + d.status : ""}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {q.data?.length === 0 && <p className="text-muted-foreground">No documents match.</p>}
    </div>
  );
}
