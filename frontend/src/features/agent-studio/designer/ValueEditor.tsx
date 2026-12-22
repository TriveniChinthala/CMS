import { useEffect, useState } from "react";
import { Plus, Trash2, Wand2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { DesignerFeature } from "./designerApi";
import type { DesignerIssue, DesignerSpec, DesignerTool, JsonObject } from "./designerModel";
import { objectValue } from "./designerModel";
import {
  alternatives,
  describeType,
  featureOutputs,
  isReference,
  referenceCompatible,
  schemaKinds,
  referenceOptions,
  toolInputFields,
  type InputField,
  type Kind,
  type RefOption,
} from "./designerSchema";
import { selectStyle } from "./SchemaFields";
import { displayField } from "./toolLabels";

export const INPUT_TYPES = [
  "DocumentRef",
  "SectionTaxonomy",
  "list[str]",
  "string",
  "integer",
  "number",
  "boolean",
  "object",
  "array",
  "pdf",
  "NormalizedDocument",
  "list[Section]",
];

type Mode = "unset" | "reference" | "literal" | "fields";
const modeOf = (v: unknown, structured: boolean): Mode =>
  v === undefined
    ? "unset"
    : isReference(v)
      ? "reference"
      : structured && objectValue(v)
        ? "fields"
        : "literal";

/** Named sub-fields of an object schema (first object alternative), required first. */
function objectFields(schema: JsonObject | undefined, defs: JsonObject) {
  if (!schema) return [];
  const obj = alternatives(schema, defs).find((a) => objectValue(a.properties));
  if (!obj) return [];
  const required = new Set(Array.isArray(obj.required) ? (obj.required as string[]) : []);
  return Object.entries(obj.properties as JsonObject)
    .map(([name, prop]) => ({
      name,
      schema: (objectValue(prop) ? prop : {}) as JsonObject,
      title: objectValue(prop) && typeof prop.title === "string" ? prop.title : name,
      typeText: describeType(prop, defs),
      kinds: schemaKinds(prop, defs),
      required: required.has(name),
    }))
    .sort((a, b) => Number(b.required) - Number(a.required));
}

function groupOptions(options: RefOption[]) {
  const groups = new Map<string, RefOption[]>();
  for (const o of options) groups.set(o.group, [...(groups.get(o.group) ?? []), o]);
  return [...groups.entries()];
}

/** Reference dropdown: shows only schema-compatible sources (never silently selects incompatible outputs). */
export function ReferenceSelect({
  label,
  value,
  options,
  kinds,
  typeText,
  onChange,
}: {
  label: string;
  value: string;
  options: RefOption[];
  kinds: Set<Kind> | null;
  typeText?: string;
  onChange: (v: string) => void;
}) {
  const compatible = options.filter((o) => referenceCompatible(o, kinds, typeText));
  const current = options.find((o) => o.value === value);
  const currentIncompatible = Boolean(current && !referenceCompatible(current, kinds, typeText));
  const known = compatible.some((o) => o.value === value);
  return (
    <div className="grid gap-1">
      <select aria-label={label + " source"} className={selectStyle} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a source…</option>
        {!known && value && (
          <option value={value}>
            {current ? `${current.label} · ${current.typeText} · incompatible type` : `${value} · not available here`}
          </option>
        )}
        {groupOptions(compatible).map(([group, items]) => (
          <optgroup key={group} label={group}>
            {items.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label} · {o.typeText}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {currentIncompatible && (
        <p className="text-xs text-destructive">Selected source does not match expected type ({typeText ?? "compatible type"}).</p>
      )}
      {compatible.length === 0 && (
        <p className="text-xs text-muted-foreground">No compatible upstream output available for {typeText ?? "this input"}.</p>
      )}
    </div>
  );
}

function LiteralEditor({
  label,
  value,
  kinds,
  onChange,
}: {
  label: string;
  value: unknown;
  kinds: Set<Kind> | null;
  onChange: (v: unknown) => void;
}) {
  const only = kinds && kinds.size === 1 ? [...kinds][0] : null;
  const [text, setText] = useState(() => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2)));
  const [error, setError] = useState("");
  useEffect(() => {
    setText(typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
  }, [value]);
  if (only === "boolean")
    return (
      <select aria-label={label + " value"} className={selectStyle} value={String(value === true)} onChange={(e) => onChange(e.target.value === "true")}>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    );
  if (only === "number")
    return (
      <Input
        aria-label={label + " value"}
        type="number"
        value={typeof value === "number" ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? 0 : Number(e.target.value))}
      />
    );
  if (only === "string")
    return <Input aria-label={label + " value"} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)} />;
  return (
    <div className="grid gap-1">
      <Textarea
        aria-label={label + " value (JSON)"}
        rows={3}
        className="font-mono text-xs"
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          try {
            onChange(JSON.parse(text));
            setError("");
          } catch {
            setError("Enter a JSON value. References such as ${inputs.file} may appear inside strings.");
          }
        }}
      />
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** One mapping value: a reference, a fixed value, fields built one by one, or unset. */
export function ValueEditor({
  label,
  value,
  options,
  kinds,
  typeText,
  required,
  schema,
  defs = {},
  depth = 0,
  onChange,
}: {
  label: string;
  value: unknown;
  options: RefOption[];
  kinds: Set<Kind> | null;
  typeText?: string;
  required?: boolean;
  /** The receiving schema; an object schema with properties can be built field by field. */
  schema?: JsonObject;
  defs?: JsonObject;
  depth?: number;
  onChange: (v: unknown) => void;
}) {
  const subFields = depth < 3 ? objectFields(schema, defs) : [];
  const structured = subFields.length > 0;
  const mode = modeOf(value, structured);
  const setMode = (next: Mode) => {
    if (next === mode) return;
    if (next === "unset") onChange(undefined);
    else if (next === "reference") {
      // Auto-select only when a single compatible source exists (unambiguous).
      const matches = options.filter((o) => referenceCompatible(o, kinds, typeText));
      onChange(matches.length === 1 ? matches[0]!.value : "");
    }
    else if (next === "fields") onChange({});
    else {
      const only = kinds && kinds.size === 1 ? [...kinds][0] : null;
      onChange(only === "number" ? 0 : only === "boolean" ? false : only === "array" ? [] : only === "object" ? {} : "");
    }
  };
  const modes: Array<[Mode, string]> = [
    ["reference", "Connect"],
    ...(structured ? ([["fields", "Build from fields"]] as Array<[Mode, string]>) : []),
    ["literal", structured ? "Fixed value (JSON)" : "Fixed value"],
    ["unset", required ? "Not set" : "Tool default"],
  ];
  const obj: JsonObject = objectValue(value) ? value : {};
  return (
    <div className="grid gap-1.5">
      <div role="radiogroup" aria-label={label + " source type"} className="flex flex-wrap gap-1">
        {modes.map(([m, text]) => (
          <Button
            key={m}
            type="button"
            size="sm"
            role="radio"
            aria-checked={mode === m}
            variant={mode === m ? "secondary" : "ghost"}
            className="h-7 px-2 text-xs"
            onClick={() => setMode(m)}
          >
            {text}
          </Button>
        ))}
      </div>
      {mode === "reference" && (
        <ReferenceSelect label={label} value={typeof value === "string" ? value : ""} options={options} kinds={kinds} typeText={typeText} onChange={onChange} />
      )}
      {mode === "literal" && <LiteralEditor label={label} value={value} kinds={kinds} onChange={onChange} />}
      {mode === "fields" && (
        <div className="grid gap-2 border-l-2 pl-3">
          {subFields.map((f) => (
            <div key={f.name} className="grid gap-1">
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs font-medium">
                <span>{f.title}</span>
                {f.required && <span className="text-destructive">required</span>}
                <span className="font-normal text-muted-foreground">{f.typeText}</span>
              </div>
              <ValueEditor
                label={label + " › " + f.title}
                value={obj[f.name]}
                options={options}
                kinds={f.kinds}
                typeText={f.typeText}
                required={f.required}
                schema={f.schema}
                defs={defs}
                depth={depth + 1}
                onChange={(v) => {
                  const next = { ...obj };
                  if (v === undefined) delete next[f.name];
                  else next[f.name] = v;
                  onChange(next);
                }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function fieldErrors(issues: DesignerIssue[], prefix: string) {
  return issues.filter((i) => i.field === prefix || i.field?.startsWith(prefix + ".") || i.field?.startsWith(prefix + "["));
}

/** Input mapping of a step, generated from the tool's input schema. */
export function StepInputMapping({
  spec,
  index,
  tool,
  tools,
  issues,
  onChange,
}: {
  spec: DesignerSpec;
  index: number;
  tool: DesignerTool | undefined;
  tools: DesignerTool[];
  issues: DesignerIssue[];
  onChange: (input: unknown) => void;
}) {
  const step = spec.steps[index]!;
  const options = referenceOptions(spec, index, tools);
  const whole = typeof step.input === "string";
  const mapping: JsonObject = objectValue(step.input) ? step.input : {};
  const fields: InputField[] = toolInputFields(tool);
  const extra = Object.keys(mapping).filter((k) => !fields.some((f) => f.name === k));
  const [extraName, setExtraName] = useState("");
  const set = (name: string, v: unknown) => {
    const next = { ...mapping };
    if (v === undefined) delete next[name];
    else next[name] = v;
    onChange(next);
  };
  const wholeOptions = options.filter((o) => o.whole && o.group !== "Workflow inputs");
  // Purely metadata-driven: required inputs stay visible; optional inputs stay
  // collapsed under Advanced unless already configured (no hardcoded field names).
  const advanced = fields.filter(
    (field) => !field.required && mapping[field.name] === undefined,
  );
  const canAdd = tool && tool.input_schema?.additionalProperties !== false;
  const renderField = (f: InputField) => {
            const errs = fieldErrors(issues, "input." + f.name);
            return (
              <div key={f.name} className="grid gap-1 rounded-md border p-2" data-field={"input." + f.name}>
                <div className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
                  <span>{f.title}</span>
                  {f.required && <span className="text-xs text-destructive">required</span>}
                  <span className="text-xs font-normal text-muted-foreground">{f.typeText}</span>
                </div>
                {f.description && <p className="text-xs text-muted-foreground">{f.description}</p>}
                <ValueEditor
                  label={f.title}
                  value={mapping[f.name]}
                  options={options}
                  kinds={f.kinds}
                  typeText={f.typeText}
                  required={f.required}
                  schema={f.schema}
                  defs={f.defs}
                  onChange={(v) => set(f.name, v)}
                />
                {errs.map((e) => (
                  <p key={e.message} role="alert" className="text-xs text-destructive">
                    {e.message}
                  </p>
                ))}
              </div>
            );
  };
  return (
    <div className="grid gap-3">
      {whole ? (
        <ReferenceSelect label="Step input" value={step.input as string} options={wholeOptions}
          kinds={new Set<Kind>(["object"])} onChange={onChange} />
      ) : (
        <>
          {!tool && <p className="text-xs text-muted-foreground">Select a registered tool version to see its inputs.</p>}
          {fields.filter((field) => !advanced.includes(field)).map(renderField)}
        </>
      )}
      {(whole || wholeOptions.length > 0 || advanced.length > 0 || extra.length > 0 || canAdd) && (
        <details className="rounded-md border p-2">
          <summary className="cursor-pointer text-sm font-medium">Advanced input settings</summary>
          <div className="mt-2 grid gap-2">
            {(whole || wholeOptions.length > 0) && <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" checked={whole}
                onChange={(e) => onChange(e.target.checked ? wholeOptions.at(-1)?.value ?? "" : {})} />
              Pass an earlier step's entire output as this step's input
            </label>}
            {!whole && advanced.map(renderField)}
            {!whole && <>
          {extra.map((name) => (
            <div key={name} className="grid gap-1 rounded-md border border-dashed p-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <code>{name}</code>
                <span className="text-xs font-normal text-muted-foreground">not declared by the tool</span>
                <Button type="button" size="icon" variant="ghost" className="ml-auto size-6" aria-label={"Remove input " + name} onClick={() => set(name, undefined)}>
                  <Trash2 aria-hidden />
                </Button>
              </div>
              <ValueEditor label={name} value={mapping[name]} options={options} kinds={null} onChange={(v) => set(name, v)} />
              {fieldErrors(issues, "input." + name).map((e) => (
                <p key={e.message} role="alert" className="text-xs text-destructive">{e.message}</p>
              ))}
            </div>
          ))}
          {canAdd && (
            <div className="flex gap-1.5">
              <Input aria-label="Additional input name" placeholder="Additional input name" value={extraName} onChange={(e) => setExtraName(e.target.value)} />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!/^[a-zA-Z_]\w*$/.test(extraName) || Object.hasOwn(mapping, extraName) || fields.some((f) => f.name === extraName)}
                onClick={() => {
                  set(extraName, null);
                  setExtraName("");
                }}
              >
                <Plus aria-hidden /> Add
              </Button>
            </div>
          )}
            </>}
          </div>
        </details>
      )}
      {fieldErrors(issues, "input")
        .filter((e) => e.field === "input")
        .map((e) => (
          <p key={e.message} role="alert" className="text-xs text-destructive">{e.message}</p>
        ))}
    </div>
  );
}

/** Workflow inputs: name and canonical type per row. */
export function WorkflowInputsEditor({
  spec,
  feature,
  onChange,
}: {
  spec: DesignerSpec;
  feature?: DesignerFeature;
  onChange: (inputs: Record<string, string>) => void;
}) {
  const [name, setName] = useState("");
  const [type, setType] = useState("DocumentRef");
  const entries = Object.entries(spec.inputs);
  const nameOk = /^[a-z][a-z0-9_]*$/.test(name) && !Object.hasOwn(spec.inputs, name);
  const matches =
    feature &&
    Object.keys(spec.inputs).length === Object.keys(feature.required_inputs).length &&
    Object.entries(feature.required_inputs).every(([k, t]) => spec.inputs[k] === t);
  return (
    <div className="grid gap-2">
      {entries.map(([key, t]) => feature && Object.hasOwn(feature.required_inputs, key) && t === feature.required_inputs[key] ? (
        <div key={key} className="flex items-center justify-between gap-2 text-sm">
          <span>{displayField(key)}</span>
          <span className="text-xs text-muted-foreground">Provided by {feature.label}</span>
        </div>
      ) : (
        <div key={key} className="flex items-center gap-1.5">
          <code className="min-w-0 flex-1 break-all text-sm">{key}</code>
          <select
            aria-label={"Type of input " + key}
            className={selectStyle + " max-w-[11rem]"}
            value={t}
            onChange={(e) => onChange({ ...spec.inputs, [key]: e.target.value })}
          >
            {[...new Set([t, ...INPUT_TYPES])].map((x) => (
              <option key={x} value={x}>{x}</option>
            ))}
          </select>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-8"
            aria-label={"Remove input " + key}
            onClick={() => {
              const next = { ...spec.inputs };
              delete next[key];
              onChange(next);
            }}
          >
            <Trash2 aria-hidden />
          </Button>
        </div>
      ))}
      {!entries.length && <p className="text-xs text-muted-foreground">No inputs defined.</p>}
      {!feature && <div className="flex flex-wrap gap-1.5">
        <Input aria-label="New input name" placeholder="input_name" className="min-w-0 flex-1" value={name} onChange={(e) => setName(e.target.value)} />
        <select aria-label="New input type" className={selectStyle + " max-w-[11rem]"} value={type} onChange={(e) => setType(e.target.value)}>
          {INPUT_TYPES.map((x) => (
            <option key={x} value={x}>{x}</option>
          ))}
        </select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!nameOk}
          onClick={() => {
            onChange({ ...spec.inputs, [name]: type });
            setName("");
          }}
        >
          <Plus aria-hidden /> Add input
        </Button>
      </div>}
      {name && !nameOk && <p className="text-xs text-destructive">Use a new snake_case name.</p>}
      {feature && !matches && (
        <Button type="button" size="sm" variant="secondary" className="justify-self-start" onClick={() => onChange({ ...feature.required_inputs })}>
          <Wand2 aria-hidden /> Replace with required business inputs
        </Button>
      )}
      {feature && matches && <p className="text-xs text-emerald-700">Inputs match what {feature.label} provides.</p>}
    </div>
  );
}

/** Workflow outputs: named values, or one step's entire output. */
export function WorkflowOutputsEditor({
  spec,
  tools,
  issues,
  feature,
  onChange,
}: {
  spec: DesignerSpec;
  tools: DesignerTool[];
  issues: DesignerIssue[];
  feature?: DesignerFeature;
  onChange: (outputs: unknown) => void;
}) {
  const options = referenceOptions(spec, spec.steps.length, tools);
  const whole = typeof spec.outputs === "string";
  const map: JsonObject = objectValue(spec.outputs) ? spec.outputs : {};
  const [name, setName] = useState("");
  const layout = feature ? featureOutputs(feature.feature_key, spec) : null;
  const set = (key: string, v: unknown) => {
    const next = { ...map };
    if (v === undefined) delete next[key];
    else next[key] = v;
    onChange(next);
  };
  const outputIssues = issues.filter((i) => i.field?.startsWith("outputs"));
  return (
    <div className="grid gap-2">
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={whole} onChange={(e) => onChange(e.target.checked ? options.filter((o) => o.whole && o.group !== "Workflow inputs").at(-1)?.value ?? "" : {})} />
        Return one step's entire output as the workflow result
      </label>
      {whole ? (
        <ReferenceSelect label="Workflow result" value={spec.outputs as string} options={options.filter((o) => o.whole)} kinds={null} onChange={onChange} />
      ) : (
        <>
          {Object.keys(map).map((key) => (
            <div key={key} className="grid gap-1 rounded-md border p-2" data-field={"outputs." + key}>
              <div className="flex items-center gap-2">
                <code className="text-sm font-medium">{key}</code>
                <Button type="button" size="icon" variant="ghost" className="ml-auto size-6" aria-label={"Remove output " + key} onClick={() => set(key, undefined)}>
                  <Trash2 aria-hidden />
                </Button>
              </div>
              <ValueEditor label={"Output " + key} value={map[key]} options={options} kinds={null} required onChange={(v) => set(key, v)} />
            </div>
          ))}
          {!Object.keys(map).length && <p className="text-xs text-muted-foreground">No outputs defined.</p>}
          <div className="flex gap-1.5">
            <Input aria-label="New output name" placeholder="output_name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!/^[a-zA-Z_]\w*$/.test(name) || Object.hasOwn(map, name)}
              onClick={() => {
                set(name, options.at(-1)?.value ?? "");
                setName("");
              }}
            >
              <Plus aria-hidden /> Add output
            </Button>
          </div>
        </>
      )}
      {feature && (
        <div className="grid gap-1">
          <Button type="button" size="sm" variant="secondary" className="justify-self-start" disabled={!layout} onClick={() => layout && onChange(layout)}>
            <Wand2 aria-hidden /> Use the {feature.label} result layout
          </Button>
          {!layout && (
            <p className="text-xs text-muted-foreground">
              {feature.feature_key === "harvest_claims"
                ? "Add a harvest_review_drafts step first."
                : "Add pdf_extract and pi_section_extract steps first."}
            </p>
          )}
        </div>
      )}
      {outputIssues.map((e) => (
        <p key={e.message} role="alert" className="text-xs text-destructive">{e.message}</p>
      ))}
    </div>
  );
}
