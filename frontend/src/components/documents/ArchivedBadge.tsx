import { Archive } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * M9 — the one "Archived" marker for a document whose `is_disabled` flag is set
 * (Bulk Archive and the single-document Disable toggle both set it). Used by
 * every surface that can list such a document: the Documents table and cards,
 * binder views, the cart and the document page.
 */
export function ArchivedBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold font-sans border border-zinc-300 bg-zinc-100 text-zinc-700 uppercase tracking-wide whitespace-nowrap",
        className,
      )}
      title="Archived: hidden from the default Documents list and from every non-admin user"
      data-testid="badge-archived"
    >
      <Archive className="h-2.5 w-2.5" aria-hidden /> Archived
    </span>
  );
}
