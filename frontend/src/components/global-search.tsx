import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FileText, Library, Loader2, Search, Shield } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { useDebounced } from "@/hooks/use-debounced";
import { useAuth } from "@/context/AuthContext";
import { menuItemShown } from "@/lib/tenantMenu";

interface SearchDoc {
  id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
}
interface SearchClaim {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  brand_id: number | null;
  brand_name: string | null;
}
interface SearchBinder {
  id: number;
  name: string;
  parent_binder_id: number | null;
  /** Caller-visible documents in the binder and its sections; null if unavailable. */
  document_count: number | null;
}
interface SearchResponse {
  documents: SearchDoc[];
  claims: SearchClaim[];
  binders?: SearchBinder[];
}

const STATUS_CLASSES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700 border-slate-200",
  under_review: "bg-blue-100 text-blue-800 border-blue-200",
  approved: "bg-green-100 text-green-800 border-green-200",
  withdrawn: "bg-red-100 text-red-800 border-red-200",
  expired: "bg-amber-100 text-amber-900 border-amber-200",
};

export default function GlobalSearch() {
  const navigate = useNavigate();
  const { tenant } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query, 250);

  // Cmd/Ctrl+K opens the palette from anywhere in the app.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const enabled = open && debouncedQuery.trim().length >= 2;
  const searchQ = useQuery({
    queryKey: ["global-search", debouncedQuery.trim()],
    queryFn: () =>
      apiFetch<SearchResponse>(`/api/search?q=${encodeURIComponent(debouncedQuery.trim())}`),
    enabled,
  });

  const docs = searchQ.data?.documents ?? [];
  const claims = searchQ.data?.claims ?? [];
  // CMS-264: binders are listed only for tenants with Binders switched on.
  const bindersOn = menuItemShown("/app/binders", tenant?.enabled_menu_items);
  const binders = bindersOn ? searchQ.data?.binders ?? [] : [];
  const searchLabel = bindersOn ? "Search documents, claims and binders…" : "Search documents and claims…";
  const tooShort = query.trim().length < 2;
  const loading = enabled && searchQ.isFetching;
  const noMatches = enabled && !searchQ.isFetching && docs.length === 0 && claims.length === 0 && binders.length === 0;

  const onOpenChange = (o: boolean) => {
    setOpen(o);
    if (!o) setQuery("");
  };

  const go = (path: string) => {
    onOpenChange(false);
    navigate(path);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full max-w-[520px] items-center gap-2 rounded-md border border-white/20 bg-white/10 px-3 py-1.5 text-sm text-white/70 transition-colors hover:bg-white/20"
        data-testid="button-global-search"
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="flex-1 text-left truncate">{searchLabel}</span>
        <kbd className="pointer-events-none hidden sm:inline-flex h-5 select-none items-center gap-1 rounded border bg-background px-1.5 font-mono text-[10px] font-medium text-muted-foreground">
          <span className="text-xs">⌘</span>K
        </kbd>
      </button>

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent dismissible className="overflow-hidden p-0 max-w-xl top-[20%] translate-y-0">
          {/* Server-side search: cmdk's built-in filtering is disabled. */}
          <Command shouldFilter={false} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-input]]:h-12">
            <CommandInput
              placeholder={searchLabel}
              value={query}
              onValueChange={setQuery}
              data-testid="input-global-search"
            />
            <CommandList>
              {tooShort && (
                <div className="py-6 text-center text-sm text-muted-foreground">
                  Type at least 2 characters to search.
                </div>
              )}
              {loading && (
                <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Searching…
                </div>
              )}
              {noMatches && <CommandEmpty>No matches</CommandEmpty>}
              {!tooShort && !loading && docs.length > 0 && (
                <CommandGroup heading="Documents">
                  {docs.map((d) => (
                    <CommandItem
                      key={`doc-${d.id}`}
                      value={`doc-${d.id}`}
                      onSelect={() => go(`/app/documents/${d.id}`)}
                      className="gap-2"
                      data-testid={`search-result-doc-${d.id}`}
                    >
                      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="font-mono text-xs text-muted-foreground shrink-0">{d.document_number}</span>
                      <span className="truncate flex-1">{d.title}</span>
                      {d.current_stage_name && (
                        <Badge variant="outline" className="shrink-0 text-[10px]">{d.current_stage_name}</Badge>
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {!tooShort && !loading && binders.length > 0 && (
                <CommandGroup heading="Binders">
                  {binders.map((b) => (
                    <CommandItem
                      key={`binder-${b.id}`}
                      value={`binder-${b.id}`}
                      onSelect={() => go(`/app/binders/${b.id}`)}
                      className="gap-2"
                      data-testid={`search-result-binder-${b.id}`}
                    >
                      <Library className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="truncate flex-1">{b.name}</span>
                      {b.parent_binder_id !== null && (
                        <span className="text-[10px] text-muted-foreground shrink-0">section</span>
                      )}
                      {b.document_count !== null && (
                        <Badge variant="outline" className="shrink-0 text-[10px]">
                          {b.document_count} doc{b.document_count === 1 ? "" : "s"}
                        </Badge>
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {!tooShort && !loading && claims.length > 0 && (
                <CommandGroup heading="Claims">
                  {claims.map((c) => (
                    <CommandItem
                      key={`claim-${c.id}`}
                      value={`claim-${c.id}`}
                      onSelect={() => go(`/app/admin/claims?search=${encodeURIComponent(c.claim_text.slice(0, 80))}`)}
                      className="gap-2"
                      data-testid={`search-result-claim-${c.id}`}
                    >
                      <Shield className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="truncate flex-1">{c.claim_text}</span>
                      {c.brand_name && (
                        <span className="text-xs text-muted-foreground shrink-0">{c.brand_name}</span>
                      )}
                      <Badge
                        variant="outline"
                        className={`shrink-0 text-[10px] capitalize ${STATUS_CLASSES[c.approval_status] ?? ""}`}
                      >
                        {c.approval_status.replace("_", " ")}
                      </Badge>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  );
}
