import { useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, Code2, FileInput, FileOutput, ListChecks, Sparkles, Workflow, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { designerApi, designerError } from "./designerApi";
import type { DesignerApi, DesignerContext } from "./designerApi";
import { addCollectStep, addForEachGroup, addStep, draftFrom, editableSpec, emptySpec, moveStep, workflowIssues } from "./designerModel";
import type { DesignerDraft, DesignerIssue, DesignerSpec, DesignerStep, DesignerTool, DesignerValidation } from "./designerModel";
import { Field, panelStyle, StepInspector, StepOrder, ToolShelf, WorkflowIdentity } from "./DesignerFields";
import { WorkflowGraph } from "./WorkflowGraph";
import { WorkflowInputsEditor, WorkflowOutputsEditor } from "./ValueEditor";
import { businessWorkflowGuide, prepareBusinessInputs, prepareBusinessWorkflow, unavailableGuideSteps } from "./businessWorkflow";
import { displayField, toolTitle } from "./toolLabels";
import { explainDesignerIssue } from "./designerIssues";

export interface DesignerPanelProps {
  /** The saved version being edited. */
  initialDraft?: DesignerDraft;
  /** Unsaved starting point for a new draft (blank, copy of a version, or a template). */
  startingDraft?: DesignerDraft;
  /** Slug of the agent the version belongs to; it cannot be changed in the editor. */
  draftAgent?: string;
  readOnly?: boolean;
  allowValidation?: boolean;
  allowGeneration?: boolean;
  api?: DesignerApi;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveDraft?: (draft: DesignerDraft & { spec_sha256: string }) => Promise<void>;
  /** `name@version` to add as a step once the tool library loads ("Use in a workflow"). */
  addToolPin?: string;
  /** Reports whether the last validation blocks publishing (unresolved model or prompt). */
  onValidation?: (validation: DesignerValidation | undefined) => void;
}

type Generation = DesignerValidation & { yaml_spec: string; audit_id?: string | null };
type Selection = { kind: "step"; index: number } | { kind: "inputs" } | { kind: "outputs" };
const emptyContext: DesignerContext = { models: [], prompts: [], features: [], roles: [] };
const noTemplates: NonNullable<DesignerContext["templates"]> = [];

export function DesignerPanel({
  initialDraft,
  startingDraft,
  draftAgent = "",
  readOnly = false,
  allowValidation = true,
  allowGeneration = true,
  api = designerApi,
  onDirtyChange,
  onSaveDraft,
  onValidation,
  addToolPin,
}: DesignerPanelProps) {
  const promptId = useId();
  const resultsId = useId();
  const withAgent = (spec: DesignerSpec): DesignerSpec => (draftAgent ? { ...spec, agent: draftAgent } : spec);
  const [savedDraft, setSavedDraft] = useState(() => initialDraft ?? draftFrom(withAgent({
    ...emptySpec,
    trigger: { ...emptySpec.trigger, feature: draftAgent ? "test_" + draftAgent.replaceAll("-", "_").slice(0, 123) : "" },
  })));
  const [draft, setDraft] = useState(() =>
    startingDraft && !initialDraft ? draftFrom(withAgent(startingDraft.spec_json)) : savedDraft,
  );
  const [hasSavedDraft, setHasSavedDraft] = useState(Boolean(initialDraft));
  const [sourceBuffer, setSourceBuffer] = useState<string | null>(null);
  const [mode, setMode] = useState<"visual" | "yaml">("visual");
  const [selection, setSelection] = useState<Selection>(() =>
    (initialDraft ?? startingDraft)?.spec_json.steps.length ? { kind: "step", index: 0 } : { kind: "inputs" },
  );
  const [catalog, setCatalog] = useState<DesignerTool[]>();
  const [catalogError, setCatalogError] = useState("");
  const [catalogRun, setCatalogRun] = useState(0);
  const [context, setContext] = useState<DesignerContext>(emptyContext);
  const [contextRun, setContextRun] = useState(0);
  const [prompt, setPrompt] = useState("");
  const [generation, setGeneration] = useState<Generation>();
  const [generationError, setGenerationError] = useState("");
  const [generating, setGenerating] = useState(false);
  const [validation, setValidation] = useState<DesignerValidation>();
  const [validationError, setValidationError] = useState("");
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const pinApplied = useRef(false);
  const validationRequest = useRef<AbortController | null>(null);
  const generationRequest = useRef<AbortController | null>(null);

  const spec = draft.spec_json;
  const isDirty = sourceBuffer !== null || draft.yaml_spec !== savedDraft.yaml_spec || (!hasSavedDraft && !!startingDraft);
  const tools = catalog ?? [];
  const localIssues = workflowIssues(spec, catalog);
  const serverIssues: DesignerIssue[] = validation?.issues ?? [];
  const visualLocked = readOnly || saving || sourceBuffer !== null;
  const feature = context.features.find((f) => f.feature_key === spec.trigger.feature);
  const templates = context.templates ?? noTemplates;
  const guide = businessWorkflowGuide(spec, templates);
  const suggested = guide?.available ? prepareBusinessWorkflow(spec, spec, templates) : spec;
  const extraInputs = feature ? Object.keys(spec.inputs).filter((name) => !Object.hasOwn(feature.required_inputs, name)) : [];
  const selectedIndex = selection.kind === "step" ? selection.index : -1;
  const readyToSave = !visualLocked && isDirty && validation?.valid && !!validation.spec_sha256 && localIssues.length === 0;

  useEffect(() => {
    const request = new AbortController();
    api.catalog(request.signal).then(
      (list) => {
        if (!request.signal.aborted) setCatalog(list);
      },
      (error: unknown) => {
        if (!request.signal.aborted) setCatalogError(designerError(error, "The tool library"));
      },
    );
    return () => request.abort();
  }, [api, catalogRun]);

  useEffect(() => {
    if (!addToolPin || !catalog || pinApplied.current || readOnly || (api.context && context === emptyContext)) return;
    pinApplied.current = true;
    const tool = catalog.find((t) => t.name + "@" + t.version === addToolPin);
    if (tool) {
      appendTool(tool);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addToolPin, catalog, context, readOnly, api]);

  useEffect(() => {
    if (!api.context) return;
    const request = new AbortController();
    api.context(request.signal).then(
      (c) => !request.signal.aborted && setContext(c),
      (error: unknown) => !request.signal.aborted && setContext({ ...emptyContext, contractError: designerError(error, "Business feature contracts") }),
    );
    return () => request.abort();
  }, [api, contextRun]);

  useEffect(() => {
    if (visualLocked || !feature) return;
    const next = prepareBusinessInputs(spec, feature);
    if (next !== spec) update(prepareBusinessWorkflow(spec, next, templates));
    // Restore missing declarations when the contract arrives, including for existing drafts.
    // Manual edits to the input list still go through normal validation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feature, templates, visualLocked]);

  useEffect(
    () => () => {
      validationRequest.current?.abort();
      generationRequest.current?.abort();
    },
    [],
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
    if (!isDirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty, onDirtyChange]);

  useEffect(() => onValidation?.(validation), [validation, onValidation]);

  // Server validation follows visual edits, so field errors appear where they belong.
  useEffect(() => {
    if (!allowValidation || readOnly || sourceBuffer !== null) return;
    if (!draft.spec_json.steps.length) return;
    const timer = window.setTimeout(() => void validate(true), 700);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.yaml_spec, allowValidation, readOnly, sourceBuffer]);

  function clearValidation() {
    validationRequest.current?.abort();
    setValidation(undefined);
    setValidationError("");
    setValidating(false);
    setSaveError("");
  }

  function update(next: DesignerSpec) {
    if (visualLocked) return;
    clearValidation();
    const fixed = withAgent(next);
    setDraft(JSON.stringify(fixed) === JSON.stringify(savedDraft.spec_json) ? savedDraft : draftFrom(fixed));
  }

  function updateStep(index: number, step: DesignerStep) {
    update({ ...spec, steps: spec.steps.map((item, i) => (i === index ? step : item)) });
  }

  function appendTool(tool: DesignerTool) {
    const prepared = prepareBusinessInputs(spec, feature);
    const next = addStep(prepared, tool, tools);
    if (next === prepared) return;
    update(prepareBusinessWorkflow(prepared, next, templates, spec.steps.length));
    setSelection({ kind: "step", index: spec.steps.length });
  }

  function changeWorkflowIdentity(next: DesignerSpec) {
    if (next.trigger.feature === spec.trigger.feature) { update(next); return; }
    const contract = context.features.find((f) => f.feature_key === next.trigger.feature);
    const prepared = prepareBusinessInputs(next, contract);
    update(prepareBusinessWorkflow(spec, prepared, templates));
  }

  function editSource(text: string) {
    clearValidation();
    setSourceBuffer(text === draft.yaml_spec ? null : text);
  }

  async function validate(quiet = false) {
    if (!allowValidation) return;
    if (!quiet) clearValidation();
    else validationRequest.current?.abort();
    const yaml = sourceBuffer ?? draft.yaml_spec;
    if (!yaml.trim() || yaml.length > 100000) {
      if (!quiet) setValidationError("Enter workflow YAML between 1 and 100,000 characters.");
      return;
    }
    const request = new AbortController();
    validationRequest.current = request;
    setValidating(true);
    try {
      const result = await api.validate(yaml, request.signal);
      if (request.signal.aborted) return;
      setValidation(result);
      setValidationError("");
      if (sourceBuffer !== null && result.structural_errors.length === 0 && editableSpec(result.spec_json)) {
        setDraft({ yaml_spec: yaml, spec_json: withAgent(result.spec_json) });
        setSourceBuffer(null);
        setSelection(result.spec_json.steps.length ? { kind: "step", index: 0 } : { kind: "inputs" });
      }
    } catch (error) {
      if (!request.signal.aborted) setValidationError(designerError(error, "Workflow validation"));
    } finally {
      if (!request.signal.aborted) setValidating(false);
    }
  }

  async function generate() {
    const text = prompt.trim();
    if (!text || generating || readOnly || !allowGeneration) return;
    generationRequest.current?.abort();
    const request = new AbortController();
    generationRequest.current = request;
    setGenerating(true);
    setGeneration(undefined);
    setGenerationError("");
    try {
      const result = await api.generate(text, spec.trigger.feature || undefined, request.signal);
      if (!request.signal.aborted) setGeneration(result);
    } catch (error) {
      if (!request.signal.aborted) setGenerationError(designerError(error, "AI drafting"));
    } finally {
      if (!request.signal.aborted) setGenerating(false);
    }
  }

  function applyGeneration() {
    if (!generation || visualLocked || !editableSpec(generation.spec_json)) return;
    const generated = generation.spec_json;
    const contract = context.features.find((f) => f.feature_key === generated.trigger.feature);
    update(prepareBusinessInputs(generated, contract));
    setSelection(generation.spec_json.steps.length ? { kind: "step", index: 0 } : { kind: "inputs" });
    setMode("visual");
    setGeneration(undefined);
  }

  function reviewGeneration() {
    if (!generation || visualLocked) return;
    clearValidation();
    setSourceBuffer(generation.yaml_spec === draft.yaml_spec ? null : generation.yaml_spec);
    setMode("yaml");
    setGeneration(undefined);
  }

  async function saveDraft() {
    if (!onSaveDraft || !readyToSave || !validation?.spec_sha256) return;
    setSaving(true);
    setSaveError("");
    try {
      await onSaveDraft({ ...draft, spec_sha256: validation.spec_sha256 });
      setSavedDraft(draft);
      setHasSavedDraft(true);
    } catch (error) {
      setSaveError(designerError(error, "Draft save"));
    } finally {
      setSaving(false);
    }
  }

  const removeStep = (index: number) => {
    update({ ...spec, steps: spec.steps.filter((_, i) => i !== index) });
    const remaining = spec.steps.length - 1;
    setSelection(remaining > 0 ? { kind: "step", index: Math.max(0, Math.min(remaining - 1, selectedIndex > index ? selectedIndex - 1 : selectedIndex)) } : { kind: "inputs" });
  };
  const errorsTotal = serverIssues.filter((i) => i.severity === "error").length;
  const resultMode = validation?.feature_compatibility?.result_mode;
  // `issues` carries every structural, semantic and contract message with its location.
  const generalServerMessages =
    validation && !validation.issues ? [...validation.structural_errors, ...validation.semantic_errors] : [];

  if (readOnly) return (
    <section className="grid gap-4" aria-label="Published workflow">
      <WorkflowGraph spec={spec} tools={tools} issues={[]} selectedIndex={selectedIndex}
        onSelect={(index) => setSelection({ kind: "step", index })}
        onSelectInputs={() => setSelection({ kind: "inputs" })}
        onSelectOutputs={() => setSelection({ kind: "outputs" })}
        onChange={update} readOnly />
      <ol className="flex flex-wrap gap-2" aria-label="Execution order">
        {spec.steps.map((step, index) => <li key={step.id}>
          <Badge variant="outline">{index + 1}. {toolTitle(step.type)} · v{step.tool_version}</Badge>
        </li>)}
      </ol>
      <details className={cn(panelStyle, "p-3")}>
        <summary className="cursor-pointer text-sm font-medium">Advanced · Workflow YAML</summary>
        <pre className="mt-3 max-h-96 overflow-auto rounded bg-muted p-3 text-xs">{draft.yaml_spec}</pre>
      </details>
    </section>
  );

  return (
    <section className="mx-auto grid w-full max-w-[110rem] gap-4 text-foreground" aria-label="Task Designer">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div className="flex items-start gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <Workflow aria-hidden className="size-5" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Task Designer</h1>
            <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
              <Badge variant={isDirty ? "outline" : "secondary"}>{readOnly ? "Read only" : "Draft"}</Badge>
              <span>{isDirty ? "Unsaved changes" : hasSavedDraft ? "Saved draft" : "New draft"}</span>
              {validating && <span>· Checking…</span>}
              {!validating && validation && (validation.valid ? <span className="text-emerald-700">· Valid</span> : <span className="text-destructive">· {errorsTotal || "Has"} issue{errorsTotal === 1 ? "" : "s"}</span>)}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {allowValidation && (
            <Button type="button" variant={onSaveDraft ? "outline" : "default"} disabled={validating || saving} onClick={() => void validate()}>
              <ListChecks aria-hidden />
              {validating ? "Validating…" : sourceBuffer !== null ? "Validate & apply YAML" : "Validate workflow"}
            </Button>
          )}
          {(validation || validationError) && (
            <Button asChild variant="link" size="sm">
              <a href={"#" + resultsId}>View validation results</a>
            </Button>
          )}
          {onSaveDraft && !readOnly && (
            <Button type="button" disabled={!readyToSave || saving} onClick={() => void saveDraft()}>
              {saving ? "Saving…" : "Save draft"}
            </Button>
          )}
        </div>
      </header>

      {!readOnly && allowGeneration && (
        <section aria-label="AI Designer" className={cn(panelStyle, "border-primary/15 bg-primary/[0.035] p-3.5 sm:p-4")}>
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Sparkles aria-hidden className="size-4" />
            </span>
            <div className="grid min-w-0 flex-1 gap-2">
              <label className="text-sm font-semibold" htmlFor={promptId}>
                Describe a workflow (AI Designer)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                <Textarea
                  id={promptId}
                  value={prompt}
                  maxLength={12000}
                  rows={1}
                  onChange={(event) => setPrompt(event.target.value)}
                  placeholder="Extract prescribing information sections from a PDF…"
                  className="min-h-9 bg-card py-2"
                />
                <Button type="button" variant="outline" className="bg-card" disabled={!prompt.trim() || generating || saving} onClick={() => void generate()}>
                  <Sparkles aria-hidden />
                  {generating ? "Generating…" : "Generate draft"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">The generated draft is never saved or published automatically. Each request is recorded in the AI audit trail.</p>
              {generationError && (
                <p role="alert" className="text-sm text-destructive">{generationError}</p>
              )}
              {generation && (
                <div className="grid gap-2 rounded-lg border bg-card p-3">
                  <p role="status" className="text-sm font-medium">
                    {generation.valid ? "Generated draft ready for review." : "Generated draft needs fixes before it can be saved."}
                  </p>
                  {(generation.issues?.map((issue) => {
                    const step = issue.step_index === null ? undefined : generation.spec_json && editableSpec(generation.spec_json)
                      ? generation.spec_json.steps[issue.step_index] : undefined;
                    const location = step ? toolTitle(step.type) + " · " : issue.field?.startsWith("outputs") ? "Workflow result · " : "";
                    return location + explainDesignerIssue(issue);
                  }) ?? [...generation.structural_errors, ...generation.semantic_errors]).map((message, index) => (
                    <p className="break-words text-xs text-destructive" key={index}>{message}</p>
                  ))}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" disabled={visualLocked || !editableSpec(generation.spec_json)} onClick={applyGeneration}>
                      Apply to visual designer
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={visualLocked} onClick={reviewGeneration}>
                      Review draft in YAML
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setGeneration(undefined)}>
                      Dismiss draft
                    </Button>
                  </div>
                  {!editableSpec(generation.spec_json) && (
                    <p className="text-xs text-muted-foreground">This draft has structural errors; review it in YAML.</p>
                  )}
                  {sourceBuffer !== null && (
                    <p className="text-xs text-muted-foreground">Apply or discard your YAML edits before using a generated draft.</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div role="group" aria-label="Editor view" className="inline-flex rounded-lg border bg-muted p-0.5">
          <Button type="button" size="sm" variant="ghost" aria-pressed={mode === "visual"} className={cn(mode === "visual" && "bg-card shadow-xs")} onClick={() => setMode("visual")}>
            <Workflow aria-hidden />
            Visual editor
          </Button>
          <Button type="button" size="sm" variant="ghost" aria-pressed={mode === "yaml"} className={cn(mode === "yaml" && "bg-card shadow-xs")} onClick={() => setMode("yaml")}>
            <Code2 aria-hidden />
            YAML source
          </Button>
        </div>
        {sourceBuffer !== null && (
          <p role="status" className="text-xs text-muted-foreground">Apply or discard YAML edits to continue in the visual editor.</p>
        )}
      </div>

      {mode === "visual" ? (
        <fieldset disabled={visualLocked} className="grid min-w-0 gap-4">
          <legend className="sr-only">Visual workflow editor</legend>
          <WorkflowIdentity spec={spec} context={context} agentLocked={!!draftAgent}
            onChange={changeWorkflowIdentity} />
          {(context.contractError || context.templateError) && <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
            <span>{context.contractError ?? "Standard workflow guidance could not be loaded."}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => setContextRun((run) => run + 1)}>Retry setup guidance</Button>
          </div>}
          {feature && <section className={cn(panelStyle, "space-y-2 p-4 text-sm")} aria-label="Business workflow setup">
            <p><strong>Business inputs</strong> {Object.keys(feature.required_inputs).map(displayField).join(", ")}</p>
            {extraInputs.length > 0 && <p className="text-amber-700">Remove extra inputs in Workflow inputs before mapping {feature.label}. This feature cannot supply {extraInputs.map(displayField).join(", ")}.</p>}
            {guide && <p><strong>Standard step order</strong> {guide.spec_json.steps.map((step) => toolTitle(step.type)).join(" → ")}</p>}
            {!guide && !context.templateError && <p>These tool versions or this step order differ from the standard setup. Check each connection and the workflow result before mapping.</p>}
            {guide && !guide.available && catalog && <p className="text-amber-700">This environment cannot author the standard workflow with {unavailableGuideSteps(guide, catalog).map((step) => toolTitle(step.type) + " " + step.tool_version).join(", ") || "the selected tool versions"}.</p>}
            {feature.feature_key === "pi_extraction" && <p>PDF Reader and PI Section Extractor produce review-only results. PI Result Validator is required for eligible import.
              {catalog && !catalog.some((tool) => tool.name === "pi_result_validator" && tool.is_active && tool.designer_available !== false) && " The validator is unavailable in this environment."}</p>}
            {JSON.stringify(suggested) !== JSON.stringify(spec) && <Button type="button" size="sm" variant="outline" onClick={() => update(suggested)}>Fill missing connections and result</Button>}
          </section>}
          {resultMode && <p role="status" className="text-sm">
            {resultMode === "review_only" ? "Review only · Extracted PI sections can be reviewed." : "Import-capable · Eligible results require review and confirmation before import."}
          </p>}
          <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(13rem,1fr)_minmax(0,2.4fr)] 2xl:grid-cols-[minmax(13rem,1fr)_minmax(0,2.4fr)_minmax(20rem,1.5fr)]">
            <ToolShelf
              tools={tools}
              loading={!catalog && !catalogError}
              error={catalogError}
              onRetry={() => {
                setCatalog(undefined);
                setCatalogError("");
                setCatalogRun(catalogRun + 1);
              }}
              onAdd={appendTool}
              onAddForEach={() => {
                const next = addForEachGroup(spec);
                update(next);
                setSelection({ kind: "step", index: next.steps.length - 1 });
              }}
              onAddCollect={() => {
                const next = addCollectStep(spec);
                update(next);
                setSelection({ kind: "step", index: next.steps.length - 1 });
              }}
            />
            <section className={cn(panelStyle, "grid gap-3 p-3.5")} aria-label="Workflow">
              <div className="flex items-center gap-2">
                <Workflow aria-hidden className="size-4 text-primary" />
                <h2 className="font-semibold">Workflow</h2>
                <span className="ml-auto text-xs text-muted-foreground">
                  {spec.steps.length} {spec.steps.length === 1 ? "step" : "steps"}
                </span>
              </div>
              <WorkflowGraph
                spec={spec}
                tools={tools}
                issues={serverIssues}
                selectedIndex={selectedIndex}
                onSelect={(index) => index >= 0 && setSelection({ kind: "step", index })}
                onSelectInputs={() => setSelection({ kind: "inputs" })}
                onSelectOutputs={() => setSelection({ kind: "outputs" })}
                onChange={update}
                readOnly={visualLocked}
              />
              <div className="flex flex-wrap gap-1.5">
                <Button type="button" size="sm" variant={selection.kind === "inputs" ? "secondary" : "outline"} onClick={() => setSelection({ kind: "inputs" })}>
                  <FileInput aria-hidden /> Workflow inputs ({Object.keys(spec.inputs).length})
                </Button>
                <Button type="button" size="sm" variant={selection.kind === "outputs" ? "secondary" : "outline"} onClick={() => setSelection({ kind: "outputs" })}>
                  <FileOutput aria-hidden /> Workflow result
                </Button>
              </div>
              <div>
                <h3 className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold">
                  <Wrench aria-hidden className="size-3.5" /> Steps (run in this order)
                </h3>
                <StepOrder
                  spec={spec}
                  issues={serverIssues}
                  selectedIndex={selectedIndex}
                  onSelect={(index) => setSelection({ kind: "step", index })}
                  onMove={(from, to) => {
                    if (from === to || from < 0 || to < 0) return;
                    const steps = [...spec.steps];
                    const [moved] = steps.splice(from, 1);
                    steps.splice(to, 0, moved!);
                    update(Math.abs(from - to) === 1 ? moveStep(spec, from, to) : { ...spec, steps });
                    if (selectedIndex === from) setSelection({ kind: "step", index: to });
                  }}
                  onRemove={removeStep}
                />
              </div>
            </section>
            <div className="lg:col-span-2 2xl:col-span-1">
              {selection.kind === "step" ? (
                <StepInspector
                  spec={spec}
                  index={selection.index}
                  tools={tools}
                  context={context}
                  issues={serverIssues}
                  onChange={(step) => updateStep(selection.index, step)}
                />
              ) : selection.kind === "inputs" ? (
                <section className={cn(panelStyle, "grid gap-3 p-4")} aria-label="Workflow inputs">
                  <h2 className="flex items-center gap-2 font-semibold">
                    <FileInput aria-hidden className="size-4 text-primary" /> Workflow inputs
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Values supplied when the workflow runs. A business feature supplies exactly the inputs it requires.
                  </p>
                  <WorkflowInputsEditor spec={spec} feature={feature} onChange={(inputs) => update({ ...spec, inputs })} />
                </section>
              ) : (
                <section className={cn(panelStyle, "grid gap-3 p-4")} aria-label="Workflow result">
                  <h2 className="flex items-center gap-2 font-semibold">
                    <FileOutput aria-hidden className="size-4 text-primary" /> Workflow result
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    What the job returns. A business feature imports only the result layout it understands.
                  </p>
                  <WorkflowOutputsEditor spec={spec} tools={tools} issues={serverIssues} feature={feature} onChange={(outputs) => update({ ...spec, outputs })} />
                </section>
              )}
            </div>
          </div>
        </fieldset>
      ) : (
        <section className={cn(panelStyle, "space-y-3 p-4")} aria-label="Workflow source">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">Workflow YAML</h2>
            {sourceBuffer !== null && (
              <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => editSource(draft.yaml_spec)}>
                Discard YAML edits
              </Button>
            )}
          </div>
          <Field label="Canonical workflow source">
            <Textarea
              className="min-h-80 resize-y font-mono text-sm"
              rows={19}
              spellCheck={false}
              value={sourceBuffer ?? draft.yaml_spec}
              readOnly={readOnly || saving}
              onChange={(event) => editSource(event.target.value)}
            />
          </Field>
          <p className="text-xs text-muted-foreground">
            The YAML always reflects the visual editor. Source edits are validated by the CMS before they are applied.
          </p>
        </section>
      )}

      <section id={resultsId} aria-label="Validation results" className={cn(panelStyle, "space-y-2 p-4")}>
        <h2 className="flex items-center gap-2 font-semibold">
          <ListChecks aria-hidden className="size-4 text-primary" />
          Validation results
        </h2>
        {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
        {validationError && <p role="alert" className="text-sm text-destructive">{validationError}</p>}
        {validation?.valid && (
          <p role="status" className="flex items-center gap-2 text-sm">
            <CheckCircle2 aria-hidden className="size-4 text-emerald-600" />
            CMS validation passed.
            {validation.publish_blocking && <span className="text-amber-700"> It can be saved, but publishing is blocked until the issues below are fixed.</span>}
          </p>
        )}
        {validation && !validation.valid && (
          <p role="alert" className="flex items-center gap-2 text-sm font-medium text-destructive">
            <CircleAlert aria-hidden className="size-4" />
            CMS validation found issues.
          </p>
        )}
        {(serverIssues.length > 0 || generalServerMessages.length > 0) && (
          <ul className="ml-1 grid gap-1 text-sm" aria-label="Workflow issues">
            {generalServerMessages.map((m, i) => (
              <li key={"g" + i} className="text-destructive">{m}</li>
            ))}
            {serverIssues.map((issue, i) => (
              <li key={i} className={issue.severity === "error" ? "text-destructive" : "text-amber-700"}>
                {issue.step_index !== null ? (
                  <button type="button" className="mr-1 font-medium underline" onClick={() => { setMode("visual"); setSelection({ kind: "step", index: issue.step_index! }); }}>
                    Step {issue.step_index + 1}{spec.steps[issue.step_index] ? " · " + toolTitle(spec.steps[issue.step_index]!.type) : ""}
                  </button>
                ) : issue.field?.startsWith("outputs") ? (
                  <button type="button" className="mr-1 font-medium underline" onClick={() => { setMode("visual"); setSelection({ kind: "outputs" }); }}>
                    Workflow result
                  </button>
                ) : issue.field?.startsWith("inputs") ? (
                  <button type="button" className="mr-1 font-medium underline" onClick={() => { setMode("visual"); setSelection({ kind: "inputs" }); }}>
                    Workflow inputs
                  </button>
                ) : null}
                {explainDesignerIssue(issue)}
                {issue.severity === "warning" && <span className="ml-1 text-xs">(warning)</span>}
              </li>
            ))}
          </ul>
        )}
        {localIssues.length > 0 && (
          <div className="space-y-1 text-sm">
            <p className="text-xs font-medium text-muted-foreground">Editor checks</p>
            <ul className="ml-5 list-disc break-words text-muted-foreground">
              {localIssues.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        )}
        {!validation && !validationError && localIssues.length === 0 && (
          <p className="text-sm text-muted-foreground">Validate this draft against the CMS tool contracts.</p>
        )}
      </section>
    </section>
  );
}
