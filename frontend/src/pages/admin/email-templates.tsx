import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  useListEmailTemplates,
  useGetEmailTemplate,
  usePutEmailTemplate,
  useDeleteEmailTemplate,
  usePreviewEmailTemplate,
  useCreateEmailTemplate,
  useSendEmailTemplate,
} from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { buildResponsivePreviewHtml } from "./email-preview-html";
import { useCrmEmailFeature } from "@/lib/crm-email-feature";
import {
  Mail, Loader2, RotateCcw, Save, AlertTriangle, Pencil, CheckCircle2, Plus, Send, Trash2, ArrowUpRight, CloudUpload, Search, ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

interface DraftState {
  subjectTemplate: string;
  bodyHtmlTemplate: string;
  headlineTemplate: string;
  preheaderTemplate: string;
  ctaLabel: string;
  enabled: boolean;
}

interface AdminUserRow {
  id: number;
  name: string | null;
  email: string;
  status: string;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^[^a-z]+/, "")
    .slice(0, 64);
}

export default function EmailTemplatesPage() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const list = useListEmailTemplates();
  const crmEnabled = useCrmEmailFeature();
  const [searchParams, setSearchParams] = useSearchParams();
  const [selected, setSelected] = useState<string | null>(searchParams.get("event"));

  // Auto-select the first template if none is selected so the editor is never blank
  useEffect(() => {
    const all = list.data?.templates;
    if (!all || all.length === 0) return;
    if (selected && all.some((t) => t.eventType === selected)) return;
    const fromParam = searchParams.get("event");
    if (fromParam && all.some((t) => t.eventType === fromParam)) {
      setSelected(fromParam);
      return;
    }
    setSelected(all[0].eventType);
  }, [list.data?.templates, selected, searchParams]);

  function handleSelect(eventType: string) {
    setSelected(eventType);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("event", eventType);
      return next;
    });
  }

  const detail = useGetEmailTemplate(selected ?? "", {
    query: { enabled: !!selected, queryKey: ["getEmailTemplate", selected] },
  });
  const putMut = usePutEmailTemplate();
  const delMut = useDeleteEmailTemplate();
  const previewMut = usePreviewEmailTemplate();

  const createMut = useCreateEmailTemplate();
  const sendMut = useSendEmailTemplate();

  const [draft, setDraft] = useState<DraftState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [revertOpen, setRevertOpen] = useState(false);

  // New-custom-template dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newKey, setNewKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);

  // Send dialog state
  const [sendOpen, setSendOpen] = useState(false);
  const [sendRecipients, setSendRecipients] = useState<number[]>([]);
  const [sendValues, setSendValues] = useState<Record<string, string>>({});
  const [recipientFilter, setRecipientFilter] = useState("");

  const usersQuery = useQuery({
    queryKey: ["/api/admin/users", "email-template-send"],
    queryFn: () => apiFetch<AdminUserRow[]>("/api/admin/users"),
    enabled: sendOpen,
  });
  const [preview, setPreview] = useState<{ subject: string; html: string; warnings: string[] } | null>(null);
  const lastFocusedRef = useRef<"subject" | "body" | "headline" | "preheader">("body");
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const d = detail.data;

  // Load server detail into draft when the selection/detail changes.
  useEffect(() => {
    if (!d) return;
    setDraft({
      subjectTemplate: d.subjectTemplate,
      bodyHtmlTemplate: d.bodyHtmlTemplate,
      headlineTemplate: d.headlineTemplate ?? "",
      preheaderTemplate: d.preheaderTemplate ?? "",
      ctaLabel: d.ctaLabel ?? "",
      enabled: d.enabled,
    });
    setDirty(false);
    setPreview(null);
  }, [d?.eventType, d?.updatedAt, d?.overridden]); // eslint-disable-line react-hooks/exhaustive-deps

  // Debounced live preview whenever the draft changes.
  useEffect(() => {
    if (!selected || !draft) return;
    const t = setTimeout(() => {
      previewMut.mutate(
        {
          eventType: selected,
          data: {
            draft: {
              subjectTemplate: draft.subjectTemplate,
              bodyHtmlTemplate: draft.bodyHtmlTemplate,
              headlineTemplate: draft.headlineTemplate || null,
              preheaderTemplate: draft.preheaderTemplate || null,
              ctaLabel: draft.ctaLabel || null,
            },
          },
        },
        { onSuccess: (r) => setPreview(r) },
      );
    }, 500);
    return () => clearTimeout(t);
  }, [selected, draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const tokens = d?.tokens ?? [];

  function update(patch: Partial<DraftState>) {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setDirty(true);
  }

  function insertToken(token: string) {
    if (!draft) return;
    const text = `{{${token}}}`;
    if (lastFocusedRef.current === "subject" && subjectRef.current) {
      const el = subjectRef.current;
      const pos = el.selectionStart ?? draft.subjectTemplate.length;
      update({
        subjectTemplate: draft.subjectTemplate.slice(0, pos) + text + draft.subjectTemplate.slice(el.selectionEnd ?? pos),
      });
    } else if (bodyRef.current) {
      const el = bodyRef.current;
      const pos = el.selectionStart ?? draft.bodyHtmlTemplate.length;
      update({
        bodyHtmlTemplate: draft.bodyHtmlTemplate.slice(0, pos) + text + draft.bodyHtmlTemplate.slice(el.selectionEnd ?? pos),
      });
    } else {
      update({ bodyHtmlTemplate: draft.bodyHtmlTemplate + text });
    }
  }

  function save() {
    if (!selected || !draft) return;
    putMut.mutate(
      {
        eventType: selected,
        data: {
          subjectTemplate: draft.subjectTemplate,
          bodyHtmlTemplate: draft.bodyHtmlTemplate,
          headlineTemplate: draft.headlineTemplate || null,
          preheaderTemplate: draft.preheaderTemplate || null,
          ctaLabel: draft.ctaLabel || null,
          enabled: draft.enabled,
        },
      },
      {
        onSuccess: (r) => {
          setDirty(false);
          qc.invalidateQueries({ queryKey: ["/admin/email-templates"] });
          qc.invalidateQueries();
          if (r.warnings.length > 0) {
            toast({
              title: "Saved with warnings",
              description: r.warnings.join(" "),
            });
          } else {
            toast({ title: "Template saved", description: "This event now uses your custom template." });
          }
        },
        onError: (e) =>
          toast({ title: "Save failed", description: (e as Error).message, variant: "destructive" }),
      },
    );
  }

  function revert() {
    if (!selected) return;
    delMut.mutate(
      { eventType: selected },
      {
        onSuccess: () => {
          setRevertOpen(false);
          qc.invalidateQueries();
          toast({ title: "Reverted to default", description: "This event now uses the built-in template." });
        },
        onError: (e) =>
          toast({ title: "Revert failed", description: (e as Error).message, variant: "destructive" }),
      },
    );
  }

  function createTemplate() {
    const key = newKey.trim();
    if (!newLabel.trim() || !key) return;
    createMut.mutate(
      {
        data: {
          eventKey: key,
          label: newLabel.trim(),
          subjectTemplate: "{{subject}}",
          bodyHtmlTemplate:
            "<p>Hello {{recipient_name}},</p>\n<p>{{message}}</p>\n<p>Regards,<br/>The team</p>",
        },
      },
      {
        onSuccess: () => {
          setCreateOpen(false);
          setNewLabel("");
          setNewKey("");
          setKeyTouched(false);
          qc.invalidateQueries();
          handleSelect(key);
          toast({
            title: "Template created",
            description: "Edit the subject and body, then use Send to deliver it.",
          });
        },
        onError: (e) => {
          const msg = (e as Error).message;
          toast({
            title: "Create failed",
            description: msg.includes("event_key_exists")
              ? "That key is already in use - pick a different one."
              : msg.includes("invalid_event_key")
                ? "Keys must be lowercase letters, numbers, and underscores, starting with a letter."
                : msg,
            variant: "destructive",
          });
        },
      },
    );
  }

  function openSendDialog() {
    const values: Record<string, string> = {};
    for (const t of tokens) {
      if (t.token !== "recipient_name") values[t.token] = "";
    }
    setSendValues(values);
    setSendRecipients([]);
    setRecipientFilter("");
    setSendOpen(true);
  }

  function sendTemplate() {
    if (!selected || sendRecipients.length === 0) return;
    sendMut.mutate(
      { eventType: selected, data: { recipientUserIds: sendRecipients, tokenValues: sendValues } },
      {
        onSuccess: (r) => {
          setSendOpen(false);
          const parts = [`Sent to ${r.sent} recipient${r.sent === 1 ? "" : "s"}.`];
          if (r.skipped > 0) parts.push(`${r.skipped} skipped (inactive or notifications off).`);
          if (r.failed > 0) parts.push(`${r.failed} failed.`);
          toast({
            title: r.failed > 0 ? "Sent with problems" : "Email sent",
            description: [...parts, ...r.warnings].join(" "),
            variant: r.failed > 0 ? "destructive" : undefined,
          });
        },
        onError: (e) =>
          toast({ title: "Send failed", description: (e as Error).message, variant: "destructive" }),
      },
    );
  }

  const [templateSearch, setTemplateSearch] = useState("");
  const [listCollapsed, setListCollapsed] = useState(false);
  const [pageSize, setPageSize] = useState<number>(5);
  const [page, setPage] = useState<number>(1);
  const [categoryFilter, setCategoryFilter] = useState<"all" | "custom" | "system">("all");

  const templates = list.data?.templates ?? [];
  const builtinTemplates = useMemo(() => templates.filter((t) => !t.isCustom), [templates]);
  const customTemplates = useMemo(() => templates.filter((t) => t.isCustom), [templates]);

  const filteredCustom = useMemo(() => {
    const q = templateSearch.trim().toLowerCase();
    if (!q) return customTemplates;
    return customTemplates.filter(
      (t) => t.label.toLowerCase().includes(q) || t.eventType.toLowerCase().includes(q),
    );
  }, [customTemplates, templateSearch]);

  const filteredBuiltin = useMemo(() => {
    const q = templateSearch.trim().toLowerCase();
    if (!q) return builtinTemplates;
    return builtinTemplates.filter(
      (t) =>
        t.label.toLowerCase().includes(q) ||
        t.eventType.toLowerCase().includes(q) ||
        (t.triggerSummary && t.triggerSummary.toLowerCase().includes(q)),
    );
  }, [builtinTemplates, templateSearch]);

  const activeTemplateList = useMemo(() => {
    if (categoryFilter === "custom") return filteredCustom;
    if (categoryFilter === "system") return filteredBuiltin;
    return [...filteredCustom, ...filteredBuiltin];
  }, [categoryFilter, filteredCustom, filteredBuiltin]);

  const totalPages = Math.max(1, Math.ceil(activeTemplateList.length / pageSize));

  // Reset page when search or category filter or page size changes
  useEffect(() => {
    setPage(1);
  }, [templateSearch, categoryFilter, pageSize]);

  // If a template is selected, ensure the active page shows it
  useEffect(() => {
    if (!selected) return;
    const idx = activeTemplateList.findIndex((t) => t.eventType === selected);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / pageSize) + 1;
      if (targetPage !== page) {
        setPage(targetPage);
      }
    }
  }, [selected, activeTemplateList, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps

  const pagedTemplates = useMemo(() => {
    const start = (page - 1) * pageSize;
    return activeTemplateList.slice(start, start + pageSize);
  }, [activeTemplateList, page, pageSize]);

  const pagedCustom = useMemo(() => pagedTemplates.filter((t) => t.isCustom), [pagedTemplates]);
  const pagedBuiltin = useMemo(() => pagedTemplates.filter((t) => !t.isCustom), [pagedTemplates]);

  const selectedMeta = useMemo(() => templates.find((t) => t.eventType === selected), [templates, selected]);
  const isCustomSelected = !!selectedMeta?.isCustom;
  const sendTokens = tokens.filter((t) => t.token !== "recipient_name");
  const filteredUsers = (usersQuery.data ?? []).filter((u) => {
    const q = recipientFilter.trim().toLowerCase();
    if (!q) return true;
    return (u.name ?? "").toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
  });

  const responsivePreviewHtml = useMemo(() => buildResponsivePreviewHtml(preview?.html), [preview?.html]);

  return (
    <div className="w-full max-w-[1720px] mx-auto p-4 sm:p-6 space-y-6">
      <header className="border-b border-border pb-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2" data-testid="text-page-title">
            <Mail className="h-6 w-6 text-indigo-600" />
            Email Templates
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Customize the notification emails the system sends and the manual emails you send to users.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)} data-testid="button-new-template" className="shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white">
          <Plus className="h-4 w-4 mr-1.5" /> New template
        </Button>
      </header>

      {crmEnabled && (
        <Link
          to="/app/publishing/queue?tab=email"
          data-testid="link-crm-email"
          className="flex items-center justify-between gap-3 rounded-lg border border-indigo-200 bg-indigo-50/60 dark:border-indigo-900 dark:bg-indigo-950/30 px-4 py-3 text-sm hover:bg-indigo-50"
        >
          <span className="flex items-start gap-2.5 min-w-0">
            <CloudUpload className="h-4 w-4 mt-0.5 text-indigo-600 shrink-0" />
            <span>
              <span className="font-medium">Looking for Salesforce / iPad email templates?</span>
              <span className="block text-xs text-muted-foreground">They are designed under Content Creation → Templates and published from Publishing → Publish Content → CRM · Approved Email.</span>
            </span>
          </span>
          <ArrowUpRight className="h-4 w-4 text-indigo-600 shrink-0" />
        </Link>
      )}

      <div
          className={`grid grid-cols-1 ${
            listCollapsed
              ? "lg:grid-cols-[48px_1fr] xl:grid-cols-[48px_minmax(420px,1fr)_minmax(420px,1fr)]"
              : "lg:grid-cols-[280px_1fr] xl:grid-cols-[minmax(240px,24%)_minmax(380px,38%)_minmax(380px,38%)]"
          } gap-5 items-start transition-all`}
        >
          {/* Column 1: Template List (Spans 2 rows on lg, 1 row on xl) */}
          {listCollapsed ? (
            /* Collapsed narrow strip */
            <div
              className="w-full lg:row-span-2 xl:row-span-1 rounded-lg border border-border bg-card p-2 shadow-xs flex flex-col items-center gap-3 py-3"
              data-testid="panel-template-list-collapsed"
            >
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setListCollapsed(false)}
                title="Expand template list"
                aria-label="Expand template list"
                data-testid="button-expand-template-list"
                className="h-8 w-8 text-muted-foreground hover:text-foreground"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </Button>
              <div className="w-5 h-[1px] bg-border my-0.5" />
              <div
                className="flex flex-col items-center gap-1 cursor-pointer py-1"
                onClick={() => setListCollapsed(false)}
                title={`${templates.length} templates available (Click to expand)`}
              >
                <Mail className="h-4 w-4 text-indigo-600" />
                <span className="text-[10px] font-mono font-semibold text-muted-foreground">
                  {templates.length}
                </span>
              </div>
            </div>
          ) : (
            /* Expanded Template List Panel */
            <div className="w-full lg:row-span-2 xl:row-span-1 min-w-0 space-y-2.5" data-testid="panel-template-list-expanded">
              {/* Header with Title, Count, and Collapse Button */}
              <div className="flex items-center justify-between px-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Templates
                  </span>
                  <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-normal">
                    {activeTemplateList.length}
                  </Badge>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setListCollapsed(true)}
                  title="Collapse template list"
                  aria-label="Collapse template list"
                  data-testid="button-collapse-template-list"
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                >
                  <PanelLeftClose className="h-4 w-4" />
                </Button>
              </div>

              {/* Category Filter Pills */}
              <div className="flex items-center gap-1 p-0.5 bg-muted/60 rounded-md text-xs">
                <button
                  type="button"
                  onClick={() => setCategoryFilter("all")}
                  className={`flex-1 py-1 px-1.5 rounded text-[11px] font-medium transition-colors text-center ${
                    categoryFilter === "all"
                      ? "bg-white dark:bg-card shadow-xs text-foreground font-semibold"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  All ({filteredCustom.length + filteredBuiltin.length})
                </button>
                <button
                  type="button"
                  onClick={() => setCategoryFilter("custom")}
                  className={`flex-1 py-1 px-1.5 rounded text-[11px] font-medium transition-colors text-center ${
                    categoryFilter === "custom"
                      ? "bg-white dark:bg-card shadow-xs text-foreground font-semibold"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Custom ({filteredCustom.length})
                </button>
                <button
                  type="button"
                  onClick={() => setCategoryFilter("system")}
                  className={`flex-1 py-1 px-1.5 rounded text-[11px] font-medium transition-colors text-center ${
                    categoryFilter === "system"
                      ? "bg-white dark:bg-card shadow-xs text-foreground font-semibold"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  System ({filteredBuiltin.length})
                </button>
              </div>

              {/* Search Filter */}
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  placeholder="Filter templates…"
                  value={templateSearch}
                  onChange={(e) => setTemplateSearch(e.target.value)}
                  className="pl-8 h-8 text-xs bg-background"
                />
              </div>

              {/* Template List Container */}
              <div className="rounded-lg border border-border bg-card p-2 sm:p-2.5 shadow-sm space-y-2.5">
                {list.isLoading && (
                  <div className="text-sm text-muted-foreground flex items-center gap-2 p-3">
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-600" /> Loading templates…
                  </div>
                )}
                {list.isError && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                    Failed to load templates.
                  </div>
                )}

                <div className="space-y-2 max-h-[calc(100vh-340px)] overflow-y-auto pr-0.5">
                  {pagedTemplates.length === 0 && !list.isLoading && (
                    <div className="text-xs text-muted-foreground italic px-2 py-4 text-center">
                      No templates match the current filter.
                    </div>
                  )}

                  {/* Custom Templates Section */}
                  {pagedCustom.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-1 pt-0.5 flex items-center justify-between">
                        <span>Custom Templates</span>
                        <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-normal">
                          {pagedCustom.length}
                        </Badge>
                      </div>
                      {pagedCustom.map((t) => (
                        <button
                          key={t.eventType}
                          onClick={() => handleSelect(t.eventType)}
                          data-testid={`button-select-${t.eventType}`}
                          className={`w-full text-left rounded-md border p-2.5 transition-all text-xs ${
                            selected === t.eventType
                              ? "border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 border-l-4 border-l-indigo-600 shadow-sm"
                              : "border-border/70 bg-card hover:bg-muted/50 hover:border-border"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="font-semibold truncate text-foreground">{t.label}</span>
                            <Badge className="bg-[#030460] text-white text-[10px] shrink-0 font-normal px-1.5 py-0">
                              Manual
                            </Badge>
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-1 truncate font-mono">
                            {t.eventType}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* System Notifications Section */}
                  {pagedBuiltin.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-1 pt-0.5 flex items-center justify-between">
                        <span>System Notifications</span>
                        <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-normal">
                          {pagedBuiltin.length}
                        </Badge>
                      </div>
                      {pagedBuiltin.map((t) => (
                        <button
                          key={t.eventType}
                          onClick={() => handleSelect(t.eventType)}
                          data-testid={`button-select-${t.eventType}`}
                          className={`w-full text-left rounded-md border p-2.5 transition-all text-xs ${
                            selected === t.eventType
                              ? "border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 border-l-4 border-l-indigo-600 shadow-sm"
                              : "border-border/70 bg-card hover:bg-muted/50 hover:border-border"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="font-semibold truncate text-foreground">{t.label}</span>
                            {t.overridden ? (
                              <Badge className="bg-indigo-600 text-white text-[10px] shrink-0 font-normal px-1.5 py-0">
                                {t.enabled ? "Custom" : "Custom (off)"}
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="text-[10px] shrink-0 font-normal text-muted-foreground px-1.5 py-0">
                                Default
                              </Badge>
                            )}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-1 line-clamp-2">
                            {t.triggerSummary}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Compact Pagination Bar */}
                <div className="pt-2 border-t border-border/60 flex items-center justify-between text-xs text-muted-foreground">
                  <div className="flex items-center gap-1">
                    <span className="text-[10px] font-medium text-muted-foreground">Show:</span>
                    {[5, 10, 20].map((size) => (
                      <button
                        key={size}
                        type="button"
                        onClick={() => setPageSize(size)}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors ${
                          pageSize === size
                            ? "bg-indigo-600 text-white font-semibold"
                            : "hover:bg-muted text-muted-foreground"
                        }`}
                      >
                        {size}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1">
                    <span className="text-[10px] font-mono mr-0.5">
                      {page}/{totalPages}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      disabled={page <= 1}
                      aria-label="Previous page"
                      className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      disabled={page >= totalPages}
                      aria-label="Next page"
                      className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Column 2 & 3: Editor & Live Preview */}
          {!selected ? (
            <div className="lg:col-span-1 xl:col-span-2 rounded-lg border border-dashed border-border flex items-center justify-center min-h-[420px] text-sm text-muted-foreground bg-muted/10">
              <div className="text-center space-y-2 p-6">
                <Pencil className="h-8 w-8 mx-auto opacity-40 text-muted-foreground" />
                <div className="font-medium text-foreground">No template selected</div>
                <div className="text-xs text-muted-foreground">Select a template from the list on the left to edit its content.</div>
              </div>
            </div>
          ) : detail.isLoading || !draft ? (
            <div className="lg:col-span-1 xl:col-span-2 rounded-lg border border-border flex items-center justify-center min-h-[420px] text-sm text-muted-foreground bg-muted/10">
              <div className="flex flex-col items-center gap-2">
                <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
                <span>Loading template details…</span>
              </div>
            </div>
          ) : (
            <>
              {/* Column 2: Template Editor */}
              <div className="w-full min-w-0 space-y-4 rounded-lg border border-border bg-card p-4 sm:p-5 shadow-sm">
                {/* Editor Header: Title Section with Send to CRM on Right, and Action Toolbar underneath */}
                <div className="space-y-3">
                  {/* Template Title & Metadata (with Send to CRM aligned on right) */}
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-base sm:text-lg font-semibold text-foreground truncate max-w-full">
                          {d?.label}
                        </h2>
                        {isCustomSelected ? (
                          <Badge className="bg-[#030460] text-white text-[10px] shrink-0 font-normal">Manual</Badge>
                        ) : d?.overridden ? (
                          <Badge className="bg-indigo-600 text-white text-[10px] shrink-0 font-normal">
                            {draft.enabled ? "Custom active" : "Custom (draft)"}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] shrink-0 font-normal text-muted-foreground">Default</Badge>
                        )}
                        {dirty && (
                          <Badge variant="outline" className="border-amber-500 text-amber-700 bg-amber-50 dark:bg-amber-950/40 text-[10px] shrink-0 font-medium">
                            Unsaved changes
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span className="font-mono bg-muted/70 px-1.5 py-0.5 rounded border border-border/60 text-[11px] truncate max-w-full">
                          {selected}
                        </span>
                        {d?.overridden && d.updatedAt && (
                          <span className="truncate">
                            Edited {new Date(d.updatedAt).toLocaleDateString()} {new Date(d.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            {d.updatedByName ? ` by ${d.updatedByName}` : ""}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Responsive Action Toolbar (Delete on left, Send and Save on right) */}
                  <div className="pt-2.5 border-t border-border/60 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      {isCustomSelected ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setRevertOpen(true)}
                          data-testid="button-delete-template"
                          className="text-destructive hover:bg-destructive/10 hover:border-destructive/30 h-8 text-xs gap-1"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Delete
                        </Button>
                      ) : d?.overridden ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setRevertOpen(true)}
                          data-testid="button-revert"
                          className="h-8 text-xs gap-1 text-muted-foreground hover:text-foreground"
                        >
                          <RotateCcw className="h-3.5 w-3.5" /> Revert to default
                        </Button>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 ml-auto">
                      {isCustomSelected && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={openSendDialog}
                          disabled={dirty || putMut.isPending}
                          title={dirty ? "Save your changes before sending" : undefined}
                          data-testid="button-open-send"
                          className="h-8 text-xs gap-1"
                        >
                          <Send className="h-3.5 w-3.5" /> Send…
                        </Button>
                      )}

                      <Button
                        size="sm"
                        onClick={save}
                        disabled={!dirty || putMut.isPending}
                        data-testid="button-save"
                        className="h-8 text-xs gap-1 bg-indigo-600 hover:bg-indigo-700 text-white min-w-[76px]"
                      >
                        {putMut.isPending ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Save className="h-3.5 w-3.5" />
                        )}
                        Save
                      </Button>
                    </div>
                  </div>
                </div>

                {selectedMeta && (
                  <div className="rounded-md bg-muted/40 p-3 text-xs space-y-1 border border-border/40">
                    <div><span className="font-medium text-foreground">Triggered when:</span> {selectedMeta.triggerSummary}</div>
                    <div><span className="font-medium text-foreground">Recipients:</span> {selectedMeta.recipientSummary}</div>
                  </div>
                )}

                {!isCustomSelected && (
                  <div className="flex items-center gap-2 pt-1">
                    <Switch checked={draft.enabled} onCheckedChange={(v) => update({ enabled: v })} data-testid="switch-enabled" />
                    <Label className="text-sm font-medium">Use custom template for sent emails</Label>
                  </div>
                )}
                {!isCustomSelected && !draft.enabled && (
                  <div className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-md p-2.5 flex items-start gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-600" />
                    <span>While off, sent emails use the built-in default; your custom text is kept as a draft.</span>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="subject" className="text-xs font-semibold">Subject</Label>
                  <Input
                    id="subject"
                    ref={subjectRef}
                    value={draft.subjectTemplate}
                    onFocus={() => (lastFocusedRef.current = "subject")}
                    onChange={(e) => update({ subjectTemplate: e.target.value })}
                    className="text-xs h-9"
                    data-testid="input-subject"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="headline" className="text-xs font-semibold">Headline (shown at the top of the email)</Label>
                  <Input
                    id="headline"
                    value={draft.headlineTemplate}
                    onChange={(e) => update({ headlineTemplate: e.target.value })}
                    placeholder="Defaults to the event name"
                    className="text-xs h-9"
                    data-testid="input-headline"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="body" className="text-xs font-semibold">Body (HTML allowed; placeholder values are inserted safely)</Label>
                  <Textarea
                    id="body"
                    ref={bodyRef}
                    rows={9}
                    className="font-mono text-xs leading-relaxed"
                    value={draft.bodyHtmlTemplate}
                    onFocus={() => (lastFocusedRef.current = "body")}
                    onChange={(e) => update({ bodyHtmlTemplate: e.target.value })}
                    data-testid="input-body"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="preheader" className="text-xs font-semibold">Preview text (inbox snippet)</Label>
                    <Input
                      id="preheader"
                      value={draft.preheaderTemplate}
                      onChange={(e) => update({ preheaderTemplate: e.target.value })}
                      placeholder="Defaults to the subject"
                      className="text-xs h-9"
                      data-testid="input-preheader"
                    />
                  </div>
                  {!isCustomSelected && (
                    <div className="space-y-1.5">
                      <Label htmlFor="cta" className="text-xs font-semibold">Button label</Label>
                      <Input
                        id="cta"
                        value={draft.ctaLabel}
                        onChange={(e) => update({ ctaLabel: e.target.value })}
                        placeholder="Leave empty for no button"
                        className="text-xs h-9"
                        data-testid="input-cta"
                      />
                    </div>
                  )}
                </div>

                <div className="space-y-1.5 pt-1">
                  <Label className="text-xs font-semibold">Placeholders (click to insert)</Label>
                  {isCustomSelected && (
                    <p className="text-[11px] text-muted-foreground">
                      You can type any {"{{placeholder}}"} in the text - you'll fill in its value when you send.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {tokens.map((t) => (
                      <button
                        key={t.token}
                        type="button"
                        onClick={() => insertToken(t.token)}
                        title={`${t.label} - e.g. ${t.example}`}
                        data-testid={`token-${t.token}`}
                        className="rounded border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/50 px-1.5 py-0.5 text-[11px] font-mono text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900 transition-colors"
                      >
                        {"{{"}{t.token}{"}}"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Column 3: Live Preview (lg:col-start-2 xl:col-start-auto) */}
              <div className="w-full min-w-0 lg:col-start-2 xl:col-start-auto space-y-3">
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-2">
                    <Label className="text-sm font-semibold text-foreground">Live preview</Label>
                    <span className="text-xs text-muted-foreground hidden sm:inline">(sample data)</span>
                  </div>
                  {previewMut.isPending ? (
                    <span className="text-xs text-muted-foreground flex items-center gap-1.5 bg-muted/60 px-2 py-0.5 rounded-full">
                      <Loader2 className="h-3 w-3 animate-spin text-indigo-600" /> Rendering…
                    </span>
                  ) : preview ? (
                    <span className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 rounded-full font-medium">
                      <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" /> Up to date
                    </span>
                  ) : null}
                </div>

                {preview?.warnings && preview.warnings.length > 0 && (
                  <div className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-md p-3 space-y-1">
                    {preview.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-600" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="rounded-lg border border-border bg-card shadow-sm overflow-hidden flex flex-col">
                  {/* Preview Subject Header Bar */}
                  <div className="border-b border-border bg-muted/40 px-3.5 py-2.5 flex items-start gap-2 text-xs">
                    <span className="font-semibold uppercase tracking-wider text-muted-foreground shrink-0 mt-0.5">
                      Subject:
                    </span>
                    <span
                      className="font-medium text-foreground break-words flex-1"
                      data-testid="text-preview-subject"
                    >
                      {preview?.subject || <span className="text-muted-foreground italic">No subject set</span>}
                    </span>
                  </div>

                  {/* Responsive Iframe Container */}
                  <div className="relative w-full bg-[#f8fafc] dark:bg-zinc-950 p-2 sm:p-4 overflow-hidden flex justify-center">
                    <iframe
                      title="Email preview"
                      sandbox=""
                      srcDoc={responsivePreviewHtml}
                      className="w-full h-[640px] sm:h-[680px] rounded border border-border/70 bg-white shadow-sm transition-all"
                      data-testid="iframe-preview"
                    />
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

      <AlertDialog open={revertOpen} onOpenChange={setRevertOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isCustomSelected ? "Delete this template?" : "Revert to default template?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {isCustomSelected
                ? "This template will be permanently deleted. Emails already sent with it are not affected."
                : "Your custom subject and body for this event will be permanently deleted, and sent emails will use the built-in template again."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={revert} data-testid="button-confirm-revert">
              {delMut.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : isCustomSelected ? (
                "Delete"
              ) : (
                "Revert"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* New custom template dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New email template</DialogTitle>
            <DialogDescription>
              Create your own template, then send it manually to selected users whenever you need.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="new-label">Name</Label>
              <Input
                id="new-label"
                value={newLabel}
                onChange={(e) => {
                  setNewLabel(e.target.value);
                  if (!keyTouched) setNewKey(slugify(e.target.value));
                }}
                placeholder="e.g. Quarterly compliance reminder"
                data-testid="input-new-label"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-key">Identifier</Label>
              <Input
                id="new-key"
                className="font-mono"
                value={newKey}
                onChange={(e) => {
                  setKeyTouched(true);
                  setNewKey(e.target.value);
                }}
                placeholder="quarterly_compliance_reminder"
                data-testid="input-new-key"
              />
              <p className="text-xs text-muted-foreground">
                Lowercase letters, numbers, and underscores. Used in the email log; can't be changed later.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              onClick={createTemplate}
              disabled={!newLabel.trim() || !newKey.trim() || createMut.isPending}
              data-testid="button-confirm-create"
            >
              {createMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send dialog */}
      <Dialog open={sendOpen} onOpenChange={setSendOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Send "{selectedMeta?.label}"</DialogTitle>
            <DialogDescription>
              Choose recipients and fill in the placeholder values. Recipients who are inactive or have email
              notifications turned off are skipped.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {sendTokens.length > 0 && (
              <div className="space-y-2">
                <Label>Placeholder values</Label>
                {sendTokens.map((t) => (
                  <div key={t.token} className="grid grid-cols-[140px_1fr] items-center gap-2">
                    <span className="text-xs font-mono text-muted-foreground truncate">{`{{${t.token}}}`}</span>
                    <Input
                      value={sendValues[t.token] ?? ""}
                      onChange={(e) => setSendValues((v) => ({ ...v, [t.token]: e.target.value }))}
                      data-testid={`input-token-${t.token}`}
                    />
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-2">
              <Label>Recipients ({sendRecipients.length} selected)</Label>
              <Input
                placeholder="Search users…"
                value={recipientFilter}
                onChange={(e) => setRecipientFilter(e.target.value)}
                data-testid="input-recipient-search"
              />
              <div className="max-h-48 overflow-y-auto rounded-md border border-border divide-y">
                {usersQuery.isLoading && (
                  <div className="p-3 text-sm text-muted-foreground flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" /> Loading users…
                  </div>
                )}
                {filteredUsers.map((u) => (
                  <label
                    key={u.id}
                    className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/40"
                  >
                    <Checkbox
                      checked={sendRecipients.includes(u.id)}
                      onCheckedChange={(v) =>
                        setSendRecipients((prev) =>
                          v ? [...prev, u.id] : prev.filter((id) => id !== u.id),
                        )
                      }
                      data-testid={`checkbox-recipient-${u.id}`}
                    />
                    <span className="truncate">{u.name || u.email}</span>
                    <span className="text-xs text-muted-foreground truncate ml-auto">{u.email}</span>
                  </label>
                ))}
                {!usersQuery.isLoading && filteredUsers.length === 0 && (
                  <div className="p-3 text-sm text-muted-foreground">No users match.</div>
                )}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSendOpen(false)}>Cancel</Button>
            <Button
              onClick={sendTemplate}
              disabled={sendRecipients.length === 0 || sendMut.isPending}
              data-testid="button-confirm-send"
            >
              {sendMut.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1" />
              ) : (
                <Send className="h-4 w-4 mr-1" />
              )}
              Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
