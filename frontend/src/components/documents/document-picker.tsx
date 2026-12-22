import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface PickedDocument { id: number; document_number: string; title: string }

const PICKER_PAGE_SIZE = 50;

/**
 * Type-ahead document picker (beta blocker B3).
 *
 * Pickers used to load the whole library (GET /api/documents unpaged, or the
 * first 200 rows) and filter in the browser — slow at thousands of documents,
 * and silently missing everything past row 200. This asks the server instead:
 * an empty box shows the newest documents, typing runs the same search the
 * Library uses (number fragments, word prefixes, titles), one page at a time.
 * Visibility is the server's, so only documents the caller can read appear.
 */
export function DocumentPicker({
  value,
  onChange,
  excludeIds = [],
  placeholder = "Select a document…",
  searchPlaceholder = "Search by number or title…",
  emptyLabel = "No documents found.",
  disabled,
  id,
  testId,
  className,
}: {
  /** Selected document id, or "" for none. */
  value: string;
  onChange: (id: string, doc: PickedDocument | null) => void;
  excludeIds?: number[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  disabled?: boolean;
  id?: string;
  testId?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [picked, setPicked] = useState<PickedDocument | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  useEffect(() => { if (!value) setPicked(null); }, [value]);

  const qs = new URLSearchParams({ page: "1", per_page: String(PICKER_PAGE_SIZE) });
  if (debounced) qs.set("q", debounced);
  const docsQ = useQuery({
    queryKey: ["documents", "picker", qs.toString()],
    queryFn: () => apiFetch<{ documents: PickedDocument[]; total: number }>(`/api/documents?${qs.toString()}`),
    enabled: open,
    placeholderData: (prev) => prev,
    staleTime: 15_000,
  });
  const rows = (docsQ.data?.documents ?? []).filter((d) => !excludeIds.includes(d.id));
  const more = (docsQ.data?.total ?? 0) > PICKER_PAGE_SIZE;

  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          id={id}
          data-testid={testId}
          className={cn("w-full min-w-0 justify-between overflow-hidden font-normal", !picked && "text-muted-foreground", className)}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {picked ? `${picked.document_number} — ${picked.title}` : placeholder}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="z-[100] overflow-hidden p-0"
        style={{ width: "var(--radix-popover-trigger-width)", maxWidth: "calc(100vw - 2rem)" }}
        align="start"
        sideOffset={4}
        collisionPadding={12}
        onWheel={(event) => event.stopPropagation()}
      >
        {/* The server already matched the rows, so cmdk must not filter again. */}
        <Command shouldFilter={false} className="min-w-0 max-w-full overflow-hidden">
          <CommandInput value={query} onValueChange={setQuery} placeholder={searchPlaceholder} />
          <CommandList className="cms-scrollbar max-h-[min(16rem,40dvh)]">
            {docsQ.isFetching && rows.length === 0 ? (
              <div className="flex items-center justify-center py-6 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
              </div>
            ) : (
              <CommandEmpty>{emptyLabel}</CommandEmpty>
            )}
            <CommandGroup>
              {rows.map((d) => (
                <CommandItem
                  key={d.id}
                  value={String(d.id)}
                  onSelect={() => {
                    setPicked(d);
                    onChange(String(d.id), d);
                    setOpen(false);
                  }}
                  className="min-w-0 items-start"
                >
                  <Check className={cn("mt-0.5 h-4 w-4", value === String(d.id) ? "opacity-100" : "opacity-0")} />
                  <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug">
                    {d.document_number} — {d.title}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
            {more && (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                Showing the first {PICKER_PAGE_SIZE} matches — type more to narrow.
              </p>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
