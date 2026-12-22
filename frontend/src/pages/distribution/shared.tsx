/**
 * Building blocks shared by the two CRM Publishing channels (CLM Distribution and Email Distribution),
 * so both read and behave identically: one toolbar, one list row, one detail header.
 */
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronDown, ChevronLeft, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { FacetChips } from "@/components/facet-filter";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

export type MobilePane = "list" | "detail";

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Status pill — one colour language for every state on this page
// ---------------------------------------------------------------------------

export type Tone = "neutral" | "success" | "danger" | "warning" | "info" | "violet" | "indigo" | "orange";

const TONE_PILL: Record<Tone, string> = {
  neutral: "border-border bg-muted/60 text-muted-foreground",
  success: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300",
  danger: "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-300",
  warning: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300",
  info: "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300",
  violet: "border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800/60 dark:bg-violet-950/40 dark:text-violet-300",
  indigo: "border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-800/60 dark:bg-indigo-950/40 dark:text-indigo-300",
  orange: "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-800/60 dark:bg-orange-950/40 dark:text-orange-300",
};

/** The colour bar at the left edge of a list row. */
export const TONE_RAIL: Record<Tone, string> = {
  neutral: "bg-slate-300 dark:bg-slate-600",
  success: "bg-emerald-500",
  danger: "bg-rose-500",
  warning: "bg-amber-400",
  info: "bg-blue-500",
  violet: "bg-violet-500",
  indigo: "bg-indigo-400",
  orange: "bg-orange-500",
};

export function StatusPill({
  tone = "neutral", icon, children, className, ...rest
}: Readonly<{ tone?: Tone; icon?: ReactNode; children: ReactNode; className?: string; "data-testid"?: string }>) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4",
        TONE_PILL[tone],
        className,
      )}
      {...rest}
    >
      {icon}
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Search + keyboard shortcut
// ---------------------------------------------------------------------------

/** "/" jumps to the search box, unless the user is already typing somewhere. */
export function useSlashFocus(ref: RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      e.preventDefault();
      ref.current?.focus();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [ref]);
}

function SearchField({
  value, onChange, placeholder, ariaLabel, testId, inputRef,
}: Readonly<{
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  ariaLabel: string;
  testId: string;
  inputRef: RefObject<HTMLInputElement | null>;
}>) {
  return (
    <div className="relative w-full sm:w-72">
      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
      <Input
        ref={inputRef}
        className="h-9 bg-background pl-8 pr-8 text-sm"
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            onChange("");
            e.currentTarget.blur();
          }
        }}
        data-testid={testId}
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="absolute right-2 top-2.5 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : (
        <kbd className="pointer-events-none absolute right-2 top-2 hidden h-5 select-none items-center rounded border bg-muted px-1.5 text-[10px] font-medium text-muted-foreground sm:inline-flex">/</kbd>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Toolbar: status tabs on top, then search / filters / result count
// ---------------------------------------------------------------------------

export interface StatusTab<V extends string> {
  value: V;
  label: string;
  count: number;
  /** Colour of the small dot, so a tab matches the rail of its rows. */
  tone?: Tone;
}

const TONE_DOT: Record<Tone, string> = {
  neutral: "bg-slate-400",
  success: "bg-emerald-500",
  danger: "bg-rose-500",
  warning: "bg-amber-500",
  info: "bg-blue-500",
  violet: "bg-violet-500",
  indigo: "bg-indigo-400",
  orange: "bg-orange-500",
};

export interface WorkspaceToolbarProps<V extends string> {
  tabsLabel: string;
  tabs: StatusTab<V>[];
  activeTab: V;
  onTabChange: (v: V) => void;
  tabTestId: (v: V) => string;
  search: { value: string; onChange: (v: string) => void; placeholder: string; ariaLabel: string; testId: string };
  onRefresh: () => void;
  refreshing: boolean;
  refreshTestId: string;
  /** The facet filter dropdowns. */
  filters: ReactNode;
  chips: { key: string; label: string; onRemove: () => void }[];
  chipsTestId: string;
  resultText: string;
  resultTestId: string;
  /** Show "Clear all" when anything narrows the list. */
  canClear: boolean;
  onClear: () => void;
  clearTestId: string;
  testId: string;
  filtersTestId: string;
}

export function WorkspaceToolbar<V extends string>(p: Readonly<WorkspaceToolbarProps<V>>) {
  const searchRef = useRef<HTMLInputElement>(null);
  useSlashFocus(searchRef);
  return (
    <div className="shrink-0 rounded-xl border bg-card shadow-sm" data-testid={p.testId}>
      <div
        role="tablist"
        aria-label={p.tabsLabel}
        className="flex items-center gap-1 overflow-x-auto border-b px-2 pt-1.5 [scrollbar-width:none]"
      >
        {p.tabs.map((t) => {
          const active = p.activeTab === t.value;
          return (
            <button
              key={t.value}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={p.tabTestId(t.value)}
              onClick={() => p.onTabChange(t.value)}
              className={cn(
                "relative -mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.tone && <span className={cn("h-1.5 w-1.5 rounded-full", TONE_DOT[t.tone])} aria-hidden="true" />}
              {t.label}
              <span
                className={cn(
                  "min-w-[1.25rem] rounded-full px-1.5 text-center text-[11px] font-semibold tabular-nums",
                  active ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
                )}
              >
                {t.count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5" data-testid={p.filtersTestId}>
        <SearchField {...p.search} inputRef={searchRef} />
        <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <SlidersHorizontal className="h-3.5 w-3.5" /> Filter
        </span>
        {p.filters}
        <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums" data-testid={p.resultTestId} aria-live="polite">{p.resultText}</span>
          {p.canClear && (
            <button
              type="button"
              onClick={p.onClear}
              data-testid={p.clearTestId}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" /> Clear all
            </button>
          )}
          <Button
            variant="outline"
            size="icon"
            onClick={p.onRefresh}
            disabled={p.refreshing}
            className="h-9 w-9"
            title="Refresh"
            aria-label="Refresh"
            data-testid={p.refreshTestId}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", p.refreshing && "animate-spin")} />
          </Button>
        </div>
      </div>

      {p.chips.length > 0 && (
        <div className="border-t bg-muted/20 px-3 py-2">
          <FacetChips chips={p.chips} testId={p.chipsTestId} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Master / detail layout
// ---------------------------------------------------------------------------

export function MasterDetail({
  mobilePane, onMobilePane, listLabel, hasSelection, listTestId, detailTestId, list, detail, className,
}: Readonly<{
  mobilePane: MobilePane;
  onMobilePane: (p: MobilePane) => void;
  /** "Documents" / "Templates": the phone tab for the list. */
  listLabel: string;
  hasSelection: boolean;
  listTestId: string;
  detailTestId: string;
  list: ReactNode;
  detail: ReactNode;
  className?: string;
}>) {
  const tab = (pane: MobilePane, label: string, testId: string, disabled?: boolean) => (
    <button
      type="button"
      className={cn(
        "flex-1 rounded-md py-2 text-xs font-medium transition-colors disabled:opacity-50",
        mobilePane === pane ? "bg-background text-foreground shadow-sm" : "text-muted-foreground",
      )}
      onClick={() => onMobilePane(pane)}
      data-testid={testId}
      disabled={disabled}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="flex shrink-0 gap-1 rounded-lg border bg-muted/40 p-1 lg:hidden">
        {tab("list", listLabel, listTestId)}
        {tab("detail", "Details", detailTestId, !hasSelection)}
      </div>
      <div className={cn("grid min-h-0 flex-1 grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-[minmax(19rem,26rem)_minmax(0,1fr)]", className)}>
        <Card className={cn("flex min-h-0 flex-col overflow-hidden", mobilePane === "detail" && "hidden lg:flex")}>
          {list}
        </Card>
        <Card className={cn("flex min-h-0 flex-col overflow-hidden", mobilePane === "list" && "hidden lg:flex")}>
          <div className="min-h-0 flex-1 overflow-y-auto">{detail}</div>
        </Card>
      </div>
    </>
  );
}

/** The scrolling list column: rows, loading skeleton or empty state, then the pagination bar passed as `footer`. */
export const LIST_SCROLL_CLASS = "min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-2";

export function ListRow({
  selected, tone, eyebrow, title, subtitle, badges, trailing, onClick, testId, titleTestId,
}: Readonly<{
  selected: boolean;
  tone: Tone;
  eyebrow: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badges?: ReactNode;
  trailing?: ReactNode;
  onClick: () => void;
  testId: string;
  titleTestId?: string;
}>) {
  return (
    <li>
      <button
        type="button"
        data-testid={testId}
        aria-current={selected ? "true" : undefined}
        onClick={onClick}
        className={cn(
          "relative w-full overflow-hidden rounded-lg border py-3 pl-4 pr-3 text-left transition-colors",
          selected
            ? "border-primary/40 bg-primary/5 shadow-sm"
            : "border-transparent hover:border-border hover:bg-muted/50",
        )}
      >
        <span className={cn("absolute bottom-2.5 left-0 top-2.5 w-1 rounded-r-full", TONE_RAIL[tone])} aria-hidden="true" />
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[11px] text-muted-foreground">{eyebrow}</span>
          {trailing}
        </div>
        <div className="mt-0.5 line-clamp-2 text-sm font-semibold leading-snug text-foreground" data-testid={titleTestId}>
          {title}
        </div>
        {subtitle && <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div>}
        {badges && <div className="mt-2 flex flex-wrap items-center gap-1.5">{badges}</div>}
      </button>
    </li>
  );
}

export function EmptyState({
  icon, title, hint, action, testId,
}: Readonly<{ icon: ReactNode; title: string; hint?: string; action?: ReactNode; testId?: string }>) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center" data-testid={testId}>
      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">{icon}</div>
      <p className="text-sm font-semibold text-foreground">{title}</p>
      {hint && <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">{hint}</p>}
      {action}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail pane
// ---------------------------------------------------------------------------

/**
 * Pinned to the top of the detail pane while the body scrolls, so the title, state and the
 * main actions are always in view.
 */
export function DetailHeader({
  eyebrow, title, titleTestId, badges, meta, actions, onBack,
}: Readonly<{
  eyebrow?: ReactNode;
  title: ReactNode;
  titleTestId?: string;
  badges?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  onBack?: () => void;
}>) {
  return (
    <div className="sticky top-0 z-10 border-b bg-card/95 px-4 py-4 backdrop-blur sm:px-6">
      {onBack && (
        <button
          type="button"
          className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-primary lg:hidden"
          onClick={onBack}
        >
          <ChevronLeft className="h-3.5 w-3.5" /> Back to list
        </button>
      )}
      <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0 space-y-1.5">
          {eyebrow && <div className="truncate font-mono text-[11px] text-muted-foreground">{eyebrow}</div>}
          <h2 className="break-words text-lg font-semibold leading-snug text-foreground sm:text-xl" data-testid={titleTestId}>
            {title}
          </h2>
          {(badges || meta) && (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              {badges}
              {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
            </div>
          )}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  );
}

export function DetailBody({ children, testId }: Readonly<{ children: ReactNode; testId?: string }>) {
  return <div className="space-y-5 p-4 sm:p-6" data-testid={testId}>{children}</div>;
}

/** A titled card. Pass `collapsible` for the secondary, technical ones so the main story stays short. */
export function Section({
  title, description, icon, aside, collapsible, defaultOpen = true, children, testId,
}: Readonly<{
  title: string;
  description?: string;
  icon?: ReactNode;
  /** Small text or a badge on the right of the title. */
  aside?: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
  testId?: string;
}>) {
  const [open, setOpen] = useState(defaultOpen);
  const heading = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-foreground">{title}</span>
          {description && <span className="block text-xs font-normal text-muted-foreground">{description}</span>}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {aside}
        {collapsible && <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", open && "rotate-180")} />}
      </span>
    </>
  );

  if (!collapsible) {
    return (
      <section className="rounded-xl border bg-card" data-testid={testId}>
        <div className="flex items-center justify-between gap-3 border-b px-4 py-3">{heading}</div>
        <div className="p-4">{children}</div>
      </section>
    );
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-xl border bg-card" data-testid={testId}>
      <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left">
        {heading}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t p-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** Label / value pairs in a responsive grid. Empty values show a dash. */
export function Facts({
  items, columns = 3,
}: Readonly<{ items: { label: string; value: ReactNode; wide?: boolean }[]; columns?: 2 | 3 }>) {
  return (
    <dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2", columns === 3 && "xl:grid-cols-3")}>
      {items.map((f) => (
        <div key={f.label} className={cn("min-w-0", f.wide && "sm:col-span-2")}>
          <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{f.label}</dt>
          <dd className="mt-0.5 break-words text-sm text-foreground">{f.value || "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A coloured message strip: what is blocking, or what happens next. */
export function Notice({
  tone = "info", icon, title, children, testId,
}: Readonly<{ tone?: "info" | "warning" | "danger" | "success"; icon?: ReactNode; title?: string; children?: ReactNode; testId?: string }>) {
  const styles = {
    info: "border-indigo-200 bg-indigo-50/70 text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-200",
    warning: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200",
    danger: "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200",
    success: "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200",
  }[tone];
  return (
    <div className={cn("flex gap-3 rounded-xl border px-4 py-3 text-sm", styles)} role={tone === "danger" ? "alert" : undefined} data-testid={testId}>
      {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
      <div className="min-w-0 space-y-0.5">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className="text-[13px] leading-relaxed opacity-90">{children}</div>}
      </div>
    </div>
  );
}
