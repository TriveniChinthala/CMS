import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowDown, ArrowUp, Code2, Info, Loader2, Plus, Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiFetch, apiPut } from "@/lib/api";
import { useDebounced } from "@/hooks/use-debounced";
import { ModulePickerDialog, MODULE_TYPE_LABELS } from "./ModulePickerDialog";

// ---------------------------------------------------------------------------
// CRM Email Builder — Roadmap #96.
//
// SCOPE, STATED PLAINLY. This is an ORDERED LIST OF BLOCKS with add / remove /
// reorder and a live preview, not a free-form pixel-positioned WYSIWYG canvas,
// and reordering uses explicit move-up / move-down controls rather than HTML5
// drag-and-drop.
//
// The reduction from the roadmap's "drag-drop" is deliberate and is a
// consequence of the medium rather than of effort. An email IS a vertical stack
// of blocks: mail clients (Outlook renders with Microsoft Word's engine)
// discard absolute positioning, so a canvas would let an author express layouts
// that no recipient can see, and the builder's real job would become silently
// discarding what they did. The existing Fabric.js Template Editor is exactly
// that canvas and is right for print; see services/emailBuilder.ts's header for
// why extending it for email would be a different renderer wearing the same
// JSON.
//
// The move controls carry the same ordering semantics drag-and-drop would, are
// keyboard-accessible without extra work, and the ordering is stored the same
// way either way — a drag handle is a later increment over this, not a
// different feature.
//
// EVERY BLOCK IS AN APPROVED MODULE. Nothing is authored here: the picker only
// offers approved modules, and the server refuses to assemble anything else.
// This screen chooses and orders, it does not write copy.
// ---------------------------------------------------------------------------

interface DocumentModule {
  id: number;
  text_asset_id: number;
  order_index: number;
  name: string;
  asset_type: string;
  content: string;
  module_payload: Record<string, unknown>;
  module_status: string;
  withdrawn_reason: string | null;
  needs_attention: boolean;
}

/**
 * Assembly validation (services/modularContentValidator.ts), returned WITH the
 * composition rather than behind a second request — the panel below reports on
 * the very list this component is rendering, so fetching them separately would
 * leave a window in which the two disagree.
 *
 * ERRORS BLOCK, WARNINGS INFORM. The split is the server's and is deliberate;
 * this component must not re-grade a finding, or the builder would tell an
 * author something different from what the transition gate will.
 */
interface AssemblyFinding {
  rule: string;
  message: string;
  order_index?: number;
  text_asset_id?: number;
}

interface AssemblyValidation {
  valid: boolean;
  errors: AssemblyFinding[];
  warnings: AssemblyFinding[];
}

interface EmailPreview {
  subject: string;
  html: string;
  text: string;
  blockCount: number;
  driftedModules: Array<{ text_asset_id: number; name: string; module_status: string }>;
}

export function EmailBuilderTab({
  documentId,
  canEdit,
  targetCountry = null,
}: {
  documentId: number;
  canEdit: boolean;
  /**
   * The document's market (migration 095), passed straight through to the
   * picker. Supplied by the caller from the document detail it has already
   * loaded, rather than fetched here: this component holds no document row of
   * its own, and adding a fetch for one field would make opening the Email
   * Builder wait on a request whose answer the page above already has.
   */
  targetCountry?: string | null;
}) {
  const qc = useQueryClient();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showHtml, setShowHtml] = useState(false);
  const [subject, setSubject] = useState("");

  const modulesQ = useQuery({
    queryKey: ["document-modules", documentId],
    queryFn: () =>
      apiFetch<{ modules: DocumentModule[]; validation: AssemblyValidation }>(
        `/api/documents/${documentId}/modules`,
      ),
  });
  const modules = useMemo(() => modulesQ.data?.modules ?? [], [modulesQ.data]);
  const validation = modulesQ.data?.validation;

  // The Subject input stays bound to `subject` so typing feels instant; only
  // the query key uses the debounced value, so a full-speed typist gets one
  // preview request 300ms after they stop, not one per keystroke.
  const debouncedSubject = useDebounced(subject, 300);

  const previewQ = useQuery({
    queryKey: [
      "email-preview", documentId, debouncedSubject,
      modules.map((m) => m.text_asset_id).join(","),
    ],
    queryFn: () => {
      const params = new URLSearchParams();
      if (debouncedSubject.trim()) params.set("subject", debouncedSubject.trim());
      const qs = params.toString();
      return apiFetch<EmailPreview>(
        `/api/documents/${documentId}/email-preview${qs ? `?${qs}` : ""}`,
      );
    },
  });

  // Every edit goes through the SAME whole-list PUT. Add, remove and reorder are
  // the same operation with a different array, which is why the server's API is
  // "here is the list now" rather than a set of per-position verbs that the
  // client and server could disagree about the indices of.
  const saveOrder = useMutation({
    mutationFn: (moduleIds: number[]) =>
      apiPut(`/api/documents/${documentId}/modules`, { module_ids: moduleIds }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["document-modules", documentId] });
      void qc.invalidateQueries({ queryKey: ["email-preview", documentId] });
    },
  });

  const ids = modules.map((m) => m.text_asset_id);

  function move(from: number, to: number) {
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [m] = next.splice(from, 1);
    next.splice(to, 0, m);
    saveOrder.mutate(next);
  }

  function removeAt(index: number) {
    saveOrder.mutate(ids.filter((_, i) => i !== index));
  }

  const busy = saveOrder.isPending;

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="email-builder">
      {/* ------------------------------------------------------------------ */}
      {/* Blocks                                                             */}
      {/* ------------------------------------------------------------------ */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm">Email blocks</CardTitle>
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={!canEdit || busy}
              onClick={() => setPickerOpen(true)}
              data-testid="btn-add-email-block"
            >
              <Plus className="h-3.5 w-3.5 mr-1" />
              Add block
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {/* The validation panel REPLACES the ad-hoc drift banner that used to
              sit here. The server's `module_not_approved` error already covers
              the withdrawn-after-assembly case, with wording that distinguishes
              it from a module that was never approved — keeping both would have
              reported the same fact twice and made the finding count
              meaningless, which is exactly what the validator's own header
              warns against. The block is still not removed: 089's rule (flag,
              never silently rewrite reviewed material) is unchanged. */}
          <AssemblyValidationPanel validation={validation} />

          {modulesQ.isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : modules.length === 0 ? (
            <p
              className="text-sm text-muted-foreground italic p-6 text-center"
              data-testid="email-builder-empty"
            >
              This email has no blocks yet. Add approved modules to build it.
            </p>
          ) : (
            modules.map((m, index) => (
              <div
                key={m.id}
                className={`rounded-md border p-3 flex items-start gap-3 ${
                  m.needs_attention ? "border-amber-300 bg-amber-50/50" : "border-border bg-card"
                }`}
                data-testid={`email-block-${index}`}
              >
                <div className="flex flex-col gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    disabled={!canEdit || busy || index === 0}
                    onClick={() => move(index, index - 1)}
                    aria-label={`Move ${m.name} up`}
                    data-testid={`btn-move-up-${index}`}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    disabled={!canEdit || busy || index === modules.length - 1}
                    onClick={() => move(index, index + 1)}
                    aria-label={`Move ${m.name} down`}
                    data-testid={`btn-move-down-${index}`}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span className="text-xs text-muted-foreground tabular-nums">{index + 1}.</span>
                    <span className="text-sm font-medium">{m.name}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {MODULE_TYPE_LABELS[m.asset_type] ?? m.asset_type}
                    </Badge>
                    {m.needs_attention && (
                      <Badge variant="destructive" className="text-[10px]">
                        {m.module_status}
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground whitespace-pre-wrap line-clamp-3">
                    {m.content}
                  </div>
                  {m.withdrawn_reason && (
                    <div className="text-[11px] text-amber-800 mt-1">
                      Withdrawn: {m.withdrawn_reason}
                    </div>
                  )}
                </div>

                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0"
                  disabled={!canEdit || busy}
                  onClick={() => removeAt(index)}
                  aria-label={`Remove ${m.name}`}
                  data-testid={`btn-remove-block-${index}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))
          )}

          {saveOrder.isError && (
            <p className="text-xs text-destructive" data-testid="email-builder-error">
              {(saveOrder.error as Error & { payload?: { message?: string } })?.payload?.message
                ?? (saveOrder.error as Error).message}
            </p>
          )}
        </CardContent>
      </Card>

      {/* ------------------------------------------------------------------ */}
      {/* Preview                                                            */}
      {/* ------------------------------------------------------------------ */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm">Preview</CardTitle>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              onClick={() => setShowHtml((v) => !v)}
              data-testid="btn-toggle-email-html"
            >
              <Code2 className="h-3.5 w-3.5 mr-1" />
              {showHtml ? "Rendered" : "HTML"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex items-center gap-2">
            <label className="text-xs text-muted-foreground shrink-0" htmlFor="email-subject">
              Subject
            </label>
            <Input
              id="email-subject"
              className="h-8 text-xs"
              placeholder={previewQ.data?.subject ?? "Uses the document title"}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              data-testid="input-email-subject"
            />
          </div>

          {previewQ.isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : showHtml ? (
            <pre
              className="max-h-[32rem] overflow-auto rounded-md border border-border bg-muted p-3 text-[11px] leading-relaxed whitespace-pre-wrap break-all"
              data-testid="email-preview-html"
            >
              {previewQ.data?.html ?? ""}
            </pre>
          ) : (
            // A sandboxed iframe, not dangerouslySetInnerHTML: the preview is
            // rendered markup, and it must not be able to reach this
            // application's DOM, cookies or storage. `srcDoc` with an empty
            // `sandbox` gives it a unique opaque origin and no script
            // execution, which is what a mail client would do anyway.
            <iframe
              title="Email preview"
              srcDoc={previewQ.data?.html ?? ""}
              sandbox=""
              className="w-full h-[32rem] rounded-md border border-border bg-white"
              data-testid="email-preview-frame"
            />
          )}

          <p className="text-[11px] text-muted-foreground">
            {previewQ.data?.blockCount ?? 0} block
            {(previewQ.data?.blockCount ?? 0) === 1 ? "" : "s"}. All styling is inline,
            because several mail clients strip stylesheets.
          </p>
        </CardContent>
      </Card>

      <ModulePickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        targetCountry={targetCountry}
        onPick={(moduleId) => {
          setPickerOpen(false);
          saveOrder.mutate([...ids, moduleId]);
        }}
      />
    </div>
  );
}

/**
 * Assembly validation findings, live against the composition above.
 *
 * ERRORS AND WARNINGS ARE VISUALLY DIFFERENT AND SAY DIFFERENT THINGS. An
 * error is something that is wrong and would be a compliance defect if it
 * shipped — unapproved copy, a missing paired safety claim, another brand's
 * module. A warning is something merely unusual that may be entirely correct:
 * an older module version is often exactly what a reviewed document should
 * carry. Rendering them identically would make authors treat both as noise,
 * and the errors are the ones that matter.
 *
 * The panel does NOT disable anything. The server is the gate: assembly
 * refuses unapproved modules outright, and Fair Balance blocks the document's
 * own stage transition. A second, browser-side block would be a rule that
 * could drift out of step with the one actually enforced.
 */
function AssemblyValidationPanel({ validation }: { validation?: AssemblyValidation }) {
  if (!validation) return null;
  const { errors, warnings } = validation;
  if (errors.length === 0 && warnings.length === 0) return null;

  return (
    <div className="space-y-2" data-testid="assembly-validation-panel">
      {errors.length > 0 && (
        <div
          className="rounded-md border border-red-300 bg-red-50 p-2.5 text-xs text-red-900"
          data-testid="assembly-validation-errors"
        >
          <div className="flex items-center gap-1.5 font-medium mb-1">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {errors.length} problem{errors.length === 1 ? "" : "s"} must be resolved
          </div>
          <ul className="space-y-1 pl-5 list-disc">
            {errors.map((e, i) => (
              <li key={`${e.rule}-${i}`} data-testid={`assembly-error-${e.rule}`}>
                {e.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {warnings.length > 0 && (
        <div
          className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900"
          data-testid="assembly-validation-warnings"
        >
          <div className="flex items-center gap-1.5 font-medium mb-1">
            <Info className="h-4 w-4 shrink-0" />
            {warnings.length} thing{warnings.length === 1 ? "" : "s"} to check
          </div>
          <ul className="space-y-1 pl-5 list-disc">
            {warnings.map((w, i) => (
              <li key={`${w.rule}-${i}`} data-testid={`assembly-warning-${w.rule}`}>
                {w.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
