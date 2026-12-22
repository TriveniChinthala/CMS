// Reference Data > SKU Code Templates.
//
// A template says how the code of a Custom SKU is built once (for example {BRAND:3}-{SKU}). The dialog is
// deliberately as small as the Approval Codes one: a name, one text input with placeholder chips, one read-only Example
// line and an Active switch. What the template means is decided by the server: the Example line and the problems under
// the input are its answer (POST /example), asked as the text changes.

import { useEffect, useRef, useState, type FormEvent, type SyntheticEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Hash, Loader2, Pencil, Plus, Power, PowerOff, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiPost, apiPut, apiDelete } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import {
  FormField, SKU_TEMPLATES_KEY, SKU_TEMPLATES_URL, apiFieldErrors, cacheSkuTemplate, uncacheSkuTemplate, useSkuTemplates,
  type SkuCodeTemplate, type SkuTemplatePlaceholder, type SkuTemplatesResponse,
} from "./sku-shared";

const NO_ROWS: SkuCodeTemplate[] = [];
const NAME_MAX = 80;
/** What a new template starts with, so the Example line shows something to learn from. */
const DEFAULT_TEMPLATE = "{BRAND:3}-{SKU}";

interface ExampleResult {
  ok: boolean;
  example: string | null;
  problems: string[];
  template_string: string;
}

/** The server's answer to a template text, with the text it was asked about (an answer to older text is not shown). */
type ExampleState = ExampleResult & { asked: string };

type DialogErrors = Partial<Record<"name" | "template_string" | "is_active", string>>;

const usedByText = (n: number) => `${n} SKU${n === 1 ? "" : "s"}`;

function StatusBadge({ active }: { active: boolean }) {
  return active
    ? <Badge variant="secondary" className="bg-emerald-50 text-emerald-700 border-emerald-200">active</Badge>
    : <Badge variant="outline" className="text-muted-foreground">inactive</Badge>;
}

export default function SkuCodeTemplatesPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const query = useSkuTemplates();
  const rows = query.data?.rows ?? NO_ROWS;

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<SkuCodeTemplate | null>(null);

  const setActive = useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) =>
      apiPost<SkuCodeTemplate>(`${SKU_TEMPLATES_URL}/${id}/${active ? "activate" : "deactivate"}`, {}),
    onSuccess: (t) => {
      cacheSkuTemplate(qc, t);
      toast(
        t.is_active
          ? { title: "Template activated", description: `${t.name} can be chosen for new Custom SKUs again.` }
          : { title: "Template deactivated", description: `${t.name} can no longer be chosen for new Custom SKUs. SKUs already made from it keep their codes.` },
      );
    },
    onError: (e: Error) => toast({ title: "Could not change the status", description: e.message, variant: "destructive" }),
  });

  const del = useMutation({
    mutationFn: (t: SkuCodeTemplate) => apiDelete<{ ok: boolean }>(`${SKU_TEMPLATES_URL}/${t.id}`),
    onSuccess: (_d, t) => {
      uncacheSkuTemplate(qc, t.id);
      toast({ title: "Template deleted", description: t.name });
    },
    onError: (e: Error) => {
      // A template that SKUs were made from since the list was loaded answers 409 "deactivate it instead".
      void qc.invalidateQueries({ queryKey: SKU_TEMPLATES_KEY });
      toast({ title: "Could not delete the template", description: e.message, variant: "destructive" });
    },
  });

  const onDelete = async (t: SkuCodeTemplate) => {
    if (await confirm({
      title: `Delete template "${t.name}"?`,
      description: "No SKU was made from it, so it is removed completely.",
      confirmLabel: "Delete",
    })) del.mutate(t);
  };

  const table = useReferenceTable({
    rows,
    searchKeys: ["name", "template_string", "example", (t) => (t.is_active ? "active" : "inactive")],
    defaultSortKey: "name",
    sortAccessors: { is_active: (t) => t.is_active },
  });
  const loadFailed = query.isError && query.data === undefined;
  const emptyMsg = loadFailed
    ? ""
    : referenceEmptyLabel(query.isPending, table.total, table.matched, "No SKU code templates yet.", "templates");

  const openNew = () => { setEditing(null); setOpen(true); };
  const openEdit = (t: SkuCodeTemplate) => { setEditing(t); setOpen(true); };

  /** Row actions, shared by the table and the phone cards. A used template cannot be deleted, only deactivated. */
  const renderActions = (t: SkuCodeTemplate) => {
    const toggling = setActive.isPending && setActive.variables?.id === t.id;
    return (
      <>
        <Button size="icon" variant="ghost" className="h-8 w-8" onClick={() => openEdit(t)}
          aria-label={`Edit ${t.name}`} title="Edit" data-testid={`button-edit-sku-template-${t.id}`}>
          <Pencil className="h-3.5 w-3.5" />
        </Button>
        <Button size="icon" variant="ghost" className="h-8 w-8" disabled={toggling}
          onClick={() => setActive.mutate({ id: t.id, active: !t.is_active })}
          aria-label={`${t.is_active ? "Deactivate" : "Activate"} ${t.name}`} title={t.is_active ? "Deactivate" : "Activate"}
          data-testid={`button-toggle-sku-template-${t.id}`}>
          {toggling
            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : t.is_active ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
        </Button>
        {t.used_by > 0 ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                role="button"
                aria-disabled="true"
                aria-label={`Delete ${t.name} is not available: used templates can only be deactivated`}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-destructive opacity-30 cursor-not-allowed"
                data-testid={`button-delete-sku-template-${t.id}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </span>
            </TooltipTrigger>
            <TooltipContent>Used by {usedByText(t.used_by)}: used templates can only be deactivated</TooltipContent>
          </Tooltip>
        ) : (
          <Button size="icon" variant="ghost" className="h-8 w-8 text-destructive hover:text-destructive"
            onClick={() => void onDelete(t)} aria-label={`Delete ${t.name}`} title="Delete"
            data-testid={`button-delete-sku-template-${t.id}`}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </>
    );
  };

  const sortProps = { sortKey: table.sortKey, sortDir: table.sortDir, onSort: table.toggleSort } as const;

  return (
    <div className="p-4 sm:p-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">SKU Code Templates</h1>
          <p className="text-sm text-muted-foreground mt-0.5 max-w-2xl">
            Define how the code of a Custom SKU is built from its brand, the SKU variant typed on the SKU form, a running
            number and the year. A SKU keeps the code it was made with, so changing a template only affects SKUs created
            afterwards.
          </p>
        </div>
        <Button size="sm" onClick={openNew} disabled={!query.data} className="gap-1.5 shrink-0 self-start sm:self-auto"
          data-testid="new-sku-template-btn">
          <Plus className="h-4 w-4" /> New Template
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search templates…" />
      </div>

      {loadFailed ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-6 space-y-3" role="alert" data-testid="sku-templates-error">
          <p className="text-sm font-medium text-destructive flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" /> Could not load the SKU code templates
          </p>
          <p className="text-sm text-muted-foreground">{query.error instanceof Error ? query.error.message : "Something went wrong."}</p>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}
            data-testid="button-retry-sku-templates">
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${query.isFetching ? "animate-spin" : ""}`} /> Retry
          </Button>
        </div>
      ) : emptyMsg ? (
        <div className="rounded-md border border-border bg-card py-8 text-center text-sm text-muted-foreground" data-testid="sku-templates-empty">
          {emptyMsg}
        </div>
      ) : (
        <div className="rounded-md border border-border bg-card overflow-hidden">
          {/* Phones: one card per template (no sideways scrolling). */}
          <div className="md:hidden divide-y divide-border" data-testid="sku-templates-cards">
            {table.rows.map((t) => (
              <div key={t.id} className={`p-3 space-y-2 ${t.is_active ? "" : "opacity-70"}`} data-testid={`sku-template-card-${t.id}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium text-sm break-words">{t.name}</div>
                    <div className="font-mono text-[11px] text-muted-foreground break-all">{t.template_string}</div>
                  </div>
                  <div className="shrink-0"><StatusBadge active={t.is_active} /></div>
                </div>
                <div className="text-xs text-muted-foreground">
                  Example: <span className="font-mono text-foreground break-all">{t.example ?? "-"}</span>
                </div>
                {t.problems?.length > 0 && (
                  <p className="text-[11px] text-amber-700" data-testid={`sku-template-needs-edit-${t.id}`}>Needs an edit before it can make a SKU: {t.problems[0]}</p>
                )}
                <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                  <span>{t.used_by > 0 ? `Used by ${usedByText(t.used_by)}` : "Not used yet"}</span>
                  <span>Created {t.created_at?.split(" ")[0]}</span>
                </div>
                <div className="flex items-center gap-1">{renderActions(t)}</div>
              </div>
            ))}
          </div>

          <div className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead label="Name" columnKey="name" {...sortProps} />
                  <SortableHead label="Template" columnKey="template_string" {...sortProps} />
                  <SortableHead label="Example" columnKey="example" {...sortProps} />
                  <SortableHead label="Used by" columnKey="used_by" {...sortProps} className="w-24" />
                  <SortableHead label="Status" columnKey="is_active" {...sortProps} className="w-24" />
                  <SortableHead label="Created" columnKey="created_at" {...sortProps} />
                  <TableHead className="w-32" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {table.rows.map((t) => (
                  <TableRow key={t.id} data-testid={`sku-template-row-${t.id}`} className={t.is_active ? "" : "opacity-60"}>
                    <TableCell className="font-medium">
                      <span className="inline-flex items-center gap-2">
                        <Hash className="h-3.5 w-3.5 text-muted-foreground shrink-0" /> {t.name}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs break-all">{t.template_string}</TableCell>
                    <TableCell className="font-mono text-xs break-all">
                      {t.example ?? "-"}
                      {t.problems?.length > 0 && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="ml-2 inline-flex items-center gap-1 font-sans text-[11px] text-amber-700" data-testid={`sku-template-needs-edit-${t.id}`}>
                              <AlertTriangle className="h-3 w-3" /> needs an edit
                            </span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-xs">{t.problems[0]}</TooltipContent>
                        </Tooltip>
                      )}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums text-muted-foreground">{t.used_by}</TableCell>
                    <TableCell><StatusBadge active={t.is_active} /></TableCell>
                    <TableCell className="text-sm text-muted-foreground">{t.created_at?.split(" ")[0]}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1 justify-end">{renderActions(t)}</div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <TemplateDialog
        open={open}
        onOpenChange={setOpen}
        template={editing}
        usedBy={editing ? (rows.find((r) => r.id === editing.id)?.used_by ?? editing.used_by) : 0}
        placeholders={query.data?.placeholders ?? []}
        sample={query.data?.sample}
        maxCodeLength={query.data?.max_code_length ?? 40}
      />
      {dialog}
    </div>
  );
}

/** Add a template, or change one (the same fields): name, template string, active. */
function TemplateDialog({
  open, onOpenChange, template, usedBy, placeholders, sample, maxCodeLength,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The template being changed; null adds a new one. */
  template: SkuCodeTemplate | null;
  usedBy: number;
  placeholders: SkuTemplatePlaceholder[];
  sample: SkuTemplatesResponse["sample"] | undefined;
  maxCodeLength: number;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [templateString, setTemplateString] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [errors, setErrors] = useState<DialogErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [example, setExample] = useState<ExampleState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Where the caret (or selection) of the template input is. -1 = never placed: append at the end.
  const caret = useRef({ start: -1, end: -1 });

  useEffect(() => {
    if (!open) return;
    setName(template?.name ?? "");
    setTemplateString(template?.template_string ?? DEFAULT_TEMPLATE);
    setIsActive(template?.is_active ?? true);
    setErrors({});
    setFormError(null);
    setExample(null);
    caret.current = { start: -1, end: -1 };
  }, [open, template]);

  // The Example line and the problems are the server's judgement of what is typed, asked about 300 ms after the last change.
  useEffect(() => {
    if (!open || !templateString.trim()) return;
    let cancelled = false;
    const handle = setTimeout(async () => {
      let result: ExampleState;
      try {
        const r = await apiPost<ExampleResult>(`${SKU_TEMPLATES_URL}/example`, { template_string: templateString });
        result = { ...r, asked: templateString };
      } catch (e) {
        result = { ok: false, example: null, problems: [(e as Error).message], template_string: templateString, asked: templateString };
      }
      if (!cancelled) setExample(result);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [open, templateString]);

  const rememberCaret = (e: SyntheticEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    caret.current = { start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
  };

  /**
   * Put a placeholder into the text where the caret is (replacing what is selected), then give the focus back to the
   * input. The caret is remembered on every select / key / click / focus / blur, because clicking a chip would otherwise
   * leave a stale selection. A placeholder with a length ({BRAND:N}) is inserted as it is, with the N selected so the
   * next key replaces it.
   */
  const insertToken = (token: string) => {
    const value = templateString;
    const at = caret.current;
    const start = at.start < 0 ? value.length : Math.min(at.start, value.length);
    const end = at.end < 0 ? start : Math.min(Math.max(at.end, start), value.length);
    const n = token.indexOf(":N");
    const selStart = n >= 0 ? start + n + 1 : start + token.length;
    const selEnd = n >= 0 ? selStart + 1 : selStart;
    caret.current = { start: selStart, end: selEnd };
    setTemplateString(value.slice(0, start) + token + value.slice(end));
    setErrors((e) => ({ ...e, template_string: undefined }));
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(selStart, selEnd);
    });
  };

  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), template_string: templateString, is_active: isActive };
      return template
        ? apiPut<SkuCodeTemplate>(`${SKU_TEMPLATES_URL}/${template.id}`, body)
        : apiPost<SkuCodeTemplate>(SKU_TEMPLATES_URL, body);
    },
    onSuccess: (saved) => {
      cacheSkuTemplate(qc, saved);
      onOpenChange(false);
      toast({
        title: template ? "Template updated" : "Template added",
        description: saved.example ? `${saved.name}: for example ${saved.example}` : saved.name,
      });
    },
    onError: (err: Error) => {
      const fields = apiFieldErrors(err, ["name", "template_string", "is_active"] as const);
      if (Object.keys(fields).length > 0) setErrors(fields);
      else setFormError(err.message);
    },
  });

  // The server's answer counts only when it is about the text now in the input.
  const answer = example && example.asked === templateString ? example : null;
  const typed = templateString.trim() !== "";
  const checking = typed && !answer;
  const canSave = name.trim() !== "" && typed && !!answer?.ok && !save.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setFormError(null);
    save.mutate();
  };

  const problems = answer && !answer.ok ? answer.problems : [];
  const exampleText = answer?.ok ? answer.example : null;

  return (
    <Dialog open={open} onOpenChange={(o) => !save.isPending && onOpenChange(o)}>
      <DialogContent className="sm:max-w-2xl" data-testid="dialog-sku-template">
        <DialogHeader>
          <DialogTitle>{template ? "Edit SKU Code Template" : "New SKU Code Template"}</DialogTitle>
          <DialogDescription>How the code of a Custom SKU is built from its brand and SKU.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4" noValidate>
          {template && usedBy > 0 && (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="sku-template-used-note">
              {usedByText(usedBy)} {usedBy === 1 ? "was" : "were"} made from this template. Changing it affects only SKUs created
              afterwards: the codes of the SKUs that exist never change.
            </p>
          )}

          <FormField id="sku-template-name" label={<>Name <span className="text-destructive">*</span></>} error={errors.name}>
            <Input
              id="sku-template-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setErrors((x) => ({ ...x, name: undefined }));
              }}
              maxLength={NAME_MAX}
              placeholder="e.g. Brand - SKU"
              autoComplete="off"
              disabled={save.isPending}
              data-testid="input-name"
            />
          </FormField>

          <div className="space-y-1 min-w-0">
            <label htmlFor="sku-template-string" className="text-xs font-medium">
              Template string <span className="text-destructive">*</span>
            </label>
            <Input
              id="sku-template-string"
              ref={inputRef}
              value={templateString}
              onChange={(e) => {
                setTemplateString(e.target.value);
                setErrors((x) => ({ ...x, template_string: undefined }));
                rememberCaret(e);
              }}
              onSelect={rememberCaret}
              onKeyUp={rememberCaret}
              onClick={rememberCaret}
              onFocus={rememberCaret}
              onBlur={rememberCaret}
              placeholder="{BRAND:3}-{SKU}"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={save.isPending}
              className="font-mono text-sm"
              aria-describedby="sku-template-help"
              aria-invalid={problems.length > 0 || !!errors.template_string}
              data-testid="input-template-string"
            />
            <div className="mt-2 flex flex-wrap gap-1.5" data-testid="placeholder-palette">
              {placeholders.map((p) => (
                <button
                  key={p.token}
                  type="button"
                  title={`${p.label}: ${p.description}`}
                  // Keep the focus (and the selection) in the input while a chip is pressed.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertToken(p.token)}
                  disabled={save.isPending}
                  className="px-2 py-0.5 rounded border border-border bg-muted/60 hover:bg-muted text-[11px] font-mono text-foreground transition disabled:opacity-50"
                  data-testid={`placeholder-${p.token}`}
                >
                  {p.token}
                </button>
              ))}
            </div>
            <p id="sku-template-help" className="text-[11px] text-muted-foreground">
              Click a placeholder to put it where the cursor is. Replace the N of {"{BRAND:N}"} and {"{SEQ:N}"} with a number.
              Use {"{SKU}"} or {"{SEQ:N}"} at least once. {"{SKU}"} is the SKU variant label typed on the SKU form (AB, ABB ...);
              {"{SEQ}"} counts per template and brand. Outside placeholders only letters, digits and - _ . / are allowed. A code
              has at most {maxCodeLength} characters. Editing a template changes only SKUs created afterwards.
            </p>
            {problems.length > 0 ? (
              <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-destructive" role="alert" data-testid="sku-template-problems">
                {problems.map((p) => <li key={p}>{p}</li>)}
              </ul>
            ) : errors.template_string ? (
              <p className="text-[11px] text-destructive" role="alert" data-testid="sku-template-problems">{errors.template_string}</p>
            ) : null}
          </div>

          <div className="rounded-md border border-border bg-muted/40 p-3" data-testid="sku-template-example">
            <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1 flex items-center gap-1.5">
              Example {checking && <Loader2 className="h-3 w-3 animate-spin" aria-label="Checking" />}
            </div>
            {exampleText ? (
              <div className="font-mono text-lg font-semibold text-foreground break-all" data-testid="sku-template-example-output">{exampleText}</div>
            ) : (
              <div className="text-xs text-muted-foreground">
                {!typed ? "Type a template to see an example." : checking ? "…" : "No example until the problems above are fixed."}
              </div>
            )}
            {sample && (
              <div className="text-[10px] text-muted-foreground mt-1">
                Made with brand {sample.brand} and SKU variant {sample.sku_variant}. A number placeholder shows 1. Nothing is saved or counted.
              </div>
            )}
          </div>

          <div className="flex items-start gap-3">
            <Switch id="sku-template-active" checked={isActive} onCheckedChange={setIsActive} disabled={save.isPending}
              className="mt-0.5" data-testid="switch-template-active" />
            <label htmlFor="sku-template-active" className="text-sm cursor-pointer">
              Active{" "}
              <span className="text-xs text-muted-foreground">
                - only an active template can be chosen for a new Custom SKU; SKUs already made from it keep their codes
              </span>
            </label>
          </div>

          {errors.is_active && <p className="text-xs text-destructive" role="alert">{errors.is_active}</p>}
          {formError && <p className="text-xs text-destructive" role="alert" data-testid="sku-template-form-error">{formError}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending}>Cancel</Button>
            <Button type="submit" disabled={!canSave} data-testid="save-sku-template-btn">
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : template ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
