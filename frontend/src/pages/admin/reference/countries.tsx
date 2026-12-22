import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { toAsciiCountryName } from "@/lib/iso-countries";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { CountryDialog, type Country } from "@/components/master-data/country-dialog";

export default function Countries() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Country | null>(null);

  const { data: countries = [], isLoading } = useQuery({
    queryKey: ["countries", "include_aliases"],
    // Every stored row, including a country also held under its other ISO
    // spelling (pickers elsewhere get one entry per country).
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries?include_aliases=1"),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["countries"] });
    qc.invalidateQueries({ queryKey: ["ref", "countries"] });
  };

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/countries/${id}`),
    onSuccess: invalidate,
  });

  const table = useReferenceTable({
    rows: countries,
    searchKeys: [
      "country_code",
      "country_name",
      (c) => (c.is_home ? "home yes" : ""),
    ],
    defaultSortKey: "country_code",
    sortAccessors: {
      is_home: (c) => c.is_home,
    },
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No countries yet.", "countries");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Countries in Scope</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Markets and regulatory jurisdictions</p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Country
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search code, name, home…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Code" columnKey="country_code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Country Name" columnKey="country_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Home Country" columnKey="is_home" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={4} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((c) => (
              <TableRow key={c.id}>
                <TableCell className="font-mono font-semibold text-sm">
                  {c.country_code}
                  {c.alias_of ? (
                    <Badge variant="outline" className="ml-2 font-sans font-normal" title={`Pickers, filters and reports treat this as ${c.alias_of}`}>
                      Alias of {c.alias_of}
                    </Badge>
                  ) : null}
                </TableCell>
                <TableCell>{c.country_name ? toAsciiCountryName(c.country_name) : "-"}</TableCell>
                <TableCell>
                  {c.is_home ? <Badge variant="default">Home</Badge> : <span className="text-muted-foreground text-sm">{"-"}</span>}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(c); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={async () => {
                        if (await confirm({ title: `Delete country "${c.country_code}"?`, confirmLabel: "Delete" })) {
                          deleteMutation.mutate(c.id);
                        }
                      }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <CountryDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
