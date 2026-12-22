import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import {
  LanguageDialog, normalizeCountryCodes, type Language,
} from "@/components/master-data/language-dialog";

export default function LanguagesPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Language | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: languages = [], isLoading } = useQuery({
    queryKey: ["admin", "languages"],
    queryFn: () => apiFetch<Language[]>("/api/admin/reference/languages"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "languages"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/languages/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const onDelete = async (l: Language) => {
    setDeleteError(null);
    if (l.doc_count > 0) {
      setDeleteError(`"${l.name}" is used by ${l.doc_count} document(s) - remove first.`);
      return;
    }
    if (await confirm({ title: `Delete language "${l.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(l.id);
    }
  };

  function formatCountries(l: Language) {
    if (l.country_association === "common") return <span className="text-muted-foreground text-xs">All countries</span>;
    const codes = normalizeCountryCodes(l.countries_json);
    if (codes.length === 0) return <span className="text-muted-foreground text-xs">{"-"}</span>;
    return (
      <div className="flex flex-wrap gap-1">
        {codes.map((c) => (
          <span key={c} className="font-mono text-xs bg-muted rounded px-1 py-0.5">{c}</span>
        ))}
      </div>
    );
  }

  function countriesSearchText(l: Language) {
    if (l.country_association === "common") return "all countries common";
    return normalizeCountryCodes(l.countries_json).join(" ");
  }

  const table = useReferenceTable({
    rows: languages,
    searchKeys: [
      "name",
      "slug",
      (l) => (l.country_association === "common" ? "common" : "country-specific"),
      countriesSearchText,
      "status",
      "doc_count",
    ],
    defaultSortKey: "name",
    sortAccessors: {
      country_association: (l) => l.country_association,
      countries: countriesSearchText,
    },
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No languages yet. Click + Add Language to create one.", "languages",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Languages</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
             Common languages appear in all documents;
            country-specific ones appear only when matching countries are selected.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Language
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, slug, scope, countries…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Slug" columnKey="slug" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Scope" columnKey="country_association" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Countries" columnKey="countries" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Documents" columnKey="doc_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((l) => (
              <TableRow key={l.id} className={l.status === "inactive" ? "opacity-60" : ""}>
                <TableCell className="font-medium">{l.name}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{l.slug}</TableCell>
                <TableCell>
                  <Badge variant={l.country_association === "common" ? "outline" : "secondary"} className="text-xs">
                    {l.country_association === "common" ? "Common" : "Country-specific"}
                  </Badge>
                </TableCell>
                <TableCell>{formatCountries(l)}</TableCell>
                <TableCell>
                  <Badge variant={l.status === "active" ? "default" : "secondary"}>{l.status}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {l.doc_count === 0 ? <span>{"-"}</span> : <span>{l.doc_count} doc{l.doc_count !== 1 ? "s" : ""}</span>}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(l); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => onDelete(l)}
                      disabled={l.doc_count > 0}
                      title={l.doc_count > 0 ? "Remove from all documents first" : "Delete"}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <LanguageDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
