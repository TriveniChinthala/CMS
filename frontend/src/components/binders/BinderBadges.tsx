import { Archive, Building2, CircleCheck, Globe, Lock, PencilLine, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";

/** Locked / unlocked — the binder's own lock (migration 109). */
export function LockBadge({ lockedAt, className }: { lockedAt: string | null; className?: string }) {
  if (!lockedAt) {
    return (
      <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] text-muted-foreground whitespace-nowrap", className)}>
        Unlocked
      </span>
    );
  }
  return (
    <span
      className={cn("inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-900 text-[10px] whitespace-nowrap", className)}
      title={`Locked ${new Date(lockedAt).toLocaleString()}`}
    >
      <Lock className="h-2.5 w-2.5" /> Locked
    </span>
  );
}

const VISIBILITY: Record<string, { label: string; title: string; icon: typeof Globe; tone: string }> = {
  tenant: { label: "All users", title: "Visible to every user of the organisation", icon: Globe, tone: "text-muted-foreground" },
  division: { label: "Division", title: "Visible to the divisions its brand belongs to", icon: Building2, tone: "border-sky-200 bg-sky-50 text-sky-800" },
  private: { label: "Private", title: "Visible to its creator and tenant admins only", icon: UserRound, tone: "border-violet-200 bg-violet-50 text-violet-800" },
};

/** Who may see the binder (migration 112) — distinct from the lock badge. */
export function VisibilityBadge({ scope, className }: { scope: string | undefined; className?: string }) {
  const v = VISIBILITY[scope ?? "tenant"] ?? VISIBILITY.tenant!;
  const Icon = v.icon;
  return (
    <span
      className={cn("inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] whitespace-nowrap", v.tone, className)}
      title={v.title}
      data-testid={`visibility-badge-${scope ?? "tenant"}`}
    >
      <Icon className="h-2.5 w-2.5" /> {v.label}
    </span>
  );
}

/**
 * Visibility picker: All users / Division only (needs a brand — the brand is
 * what maps the binder to divisions) / Private.
 */
export function VisibilityPicker<T extends string = "tenant" | "division" | "private">({
  value, onChange, name = "binder-visibility", allowInherit = false,
}: {
  value: T;
  onChange: (v: T) => void;
  name?: string;
  /** Offer "Same as parent binder" (a new section; the server inherits the parent's scope). */
  allowInherit?: boolean;
}) {
  const opts: Array<[string, string, string]> = [
    ...(allowInherit ? [["inherit", "Same as parent binder", "Sections can only be narrowed, never shown to more people than their binder."] as [string, string, string]] : []),
    ["tenant", "All users", "Everyone in the organisation can see this binder."],
    ["division", "Division only", "Only users in the divisions the chosen brand belongs to."],
    ["private", "Private", "Only you (and tenant admins)."],
  ];
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium">Visibility</legend>
      {opts.map(([v, label, hint]) => (
        <label key={v} className="flex items-start gap-2 text-sm cursor-pointer">
          <input
            type="radio"
            name={name}
            value={v}
            checked={value === v}
            onChange={() => onChange(v as T)}
            className="mt-1"
            data-testid={`${name}-${v}`}
          />
          <span>
            {label}
            <span className="block text-xs text-muted-foreground">{hint}</span>
          </span>
        </label>
      ))}
      <p className="text-xs text-muted-foreground">Documents inside are still shown only to people allowed to read them.</p>
    </fieldset>
  );
}

const LIFECYCLE: Record<string, { label: string; title: string; icon: typeof Globe; tone: string }> = {
  draft: { label: "Draft", title: "Not yet shared: only its creator and tenant admins see it until a document is filed or it is activated", icon: PencilLine, tone: "border-slate-300 bg-slate-50 text-slate-700" },
  active: { label: "Active", title: "In use", icon: CircleCheck, tone: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  locked: { label: "Locked", title: "Frozen: a version snapshot was recorded", icon: Lock, tone: "border-amber-300 bg-amber-50 text-amber-900" },
  archived: { label: "Archived", title: "Retired: hidden from default views and read-only until restored", icon: Archive, tone: "border-zinc-300 bg-zinc-100 text-zinc-600" },
};

/** Lifecycle status (migration 113): draft / active / locked / archived. */
export function LifecycleBadge({ status, className }: { status: string | undefined; className?: string }) {
  const v = LIFECYCLE[status ?? "active"] ?? LIFECYCLE.active!;
  const Icon = v.icon;
  return (
    <span
      className={cn("inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] whitespace-nowrap", v.tone, className)}
      title={v.title}
      data-testid={`lifecycle-badge-${status ?? "active"}`}
    >
      <Icon className="h-2.5 w-2.5" /> {v.label}
    </span>
  );
}
