import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { DesignerContext } from "./designerApi";
import { effectiveModels } from "./effectiveModels";
import type { DesignerIssue, JsonObject } from "./designerModel";
import { explainDesignerIssue } from "./designerIssues";
import { alternatives, describeType, nullable, resolve } from "./designerSchema";

const isObj = (v: unknown): v is JsonObject =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const selectStyle =
  "min-h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

interface Props {
  schema: JsonObject | null | undefined;
  value: JsonObject;
  onChange: (next: JsonObject) => void;
  context: DesignerContext;
  issues: DesignerIssue[];
  /** Dotted path prefix used for issue lookup, e.g. `config`. */
  path?: string;
  /** True when the step calls a model (uses_llm or an enabled use_llm switch). */
  usesModel?: boolean;
}

function FieldShell({
  label,
  name,
  required,
  typeText,
  description,
  defaultValue,
  errors,
  children,
}: {
  label: string;
  name: string;
  required: boolean;
  typeText: string;
  description?: string;
  defaultValue?: unknown;
  errors: string[];
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-1" data-field={name}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
        <span>{label}</span>
        {required && (
          <span className="text-xs text-destructive" aria-label="required">
            required
          </span>
        )}
        <span className="text-xs font-normal text-muted-foreground">{typeText}</span>
      </div>
      {children}
      {(description || defaultValue !== undefined) && (
        <p className="text-xs text-muted-foreground">
          {description}
          {description && defaultValue !== undefined ? " " : ""}
          {defaultValue !== undefined && defaultValue !== null && (
            <>Default: <code>{JSON.stringify(defaultValue)}</code></>
          )}
        </p>
      )}
      {errors.map((e) => (
        <p key={e} role="alert" className="text-xs text-destructive">
          {e}
        </p>
      ))}
    </div>
  );
}

function ListEditor({
  label,
  value,
  numeric,
  onChange,
}: {
  label: string;
  value: unknown[];
  numeric: boolean;
  onChange: (next: unknown[] | undefined) => void;
}) {
  const [text, setText] = useState("");
  const add = () => {
    const t = text.trim();
    if (!t) return;
    const v = numeric ? Number(t) : t;
    if (numeric && !Number.isFinite(v)) return;
    onChange([...value, v]);
    setText("");
  };
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap gap-1">
        {value.map((item, i) => (
          <Badge key={i} variant="secondary" className="gap-1">
            {String(item)}
            <button
              type="button"
              aria-label={`Remove ${String(item)} from ${label}`}
              onClick={() => {
                const next = value.filter((_, j) => j !== i);
                onChange(next.length ? next : undefined);
              }}
            >
              <X className="size-3" aria-hidden />
            </button>
          </Badge>
        ))}
        {!value.length && <span className="text-xs text-muted-foreground">No values (tool default).</span>}
      </div>
      <div className="flex gap-1.5">
        <Input
          aria-label={`Add value to ${label}`}
          value={text}
          type={numeric ? "number" : "text"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button type="button" size="sm" variant="outline" onClick={add}>
          <Plus aria-hidden /> Add
        </Button>
      </div>
    </div>
  );
}

function MapEditor({
  label,
  value,
  onChange,
}: {
  label: string;
  value: JsonObject;
  onChange: (next: JsonObject | undefined) => void;
}) {
  const [key, setKey] = useState("");
  const [val, setVal] = useState("");
  return (
    <div className="grid gap-1.5">
      {Object.entries(value).map(([k, v]) => (
        <div key={k} className="flex items-center gap-1.5 text-xs">
          <code className="min-w-0 flex-1 break-all">{k}</code>
          <code className="min-w-0 flex-1 break-all">{typeof v === "string" ? v : JSON.stringify(v)}</code>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={`Remove ${k} from ${label}`}
            onClick={() => {
              const next = { ...value };
              delete next[k];
              onChange(Object.keys(next).length ? next : undefined);
            }}
          >
            <X aria-hidden />
          </Button>
        </div>
      ))}
      <div className="flex gap-1.5">
        <Input aria-label={`${label} name`} placeholder="Name" value={key} onChange={(e) => setKey(e.target.value)} />
        <Input aria-label={`${label} value`} placeholder="Value" value={val} onChange={(e) => setVal(e.target.value)} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            if (!key.trim()) return;
            onChange({ ...value, [key.trim()]: val });
            setKey("");
            setVal("");
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}

function AdvancedValue({
  label,
  value,
  onChange,
}: {
  label: string;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const [text, setText] = useState(value === undefined ? "" : JSON.stringify(value, null, 2));
  const [error, setError] = useState("");
  return (
    <div className="grid gap-1">
      <Textarea
        aria-label={`${label} (JSON)`}
        rows={3}
        className="font-mono text-xs"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!text.trim()) {
            setError("");
            onChange(undefined);
            return;
          }
          try {
            onChange(JSON.parse(text));
            setError("");
          } catch {
            setError("Enter valid JSON, or leave empty for the tool default.");
          }
        }}
      />
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/**
 * Settings form generated from a tool's registered `config_schema`. Unset fields
 * use the tool default and are omitted from the saved workflow.
 */
export function SchemaFields({ schema, value, onChange, context, issues, path = "config", usesModel = true }: Props) {
  const defs = isObj(schema?.$defs) ? (schema!.$defs as JsonObject) : {};
  return <ObjectFields schema={schema ?? {}} defs={defs} value={value} onChange={onChange} context={context} issues={issues} path={path} usesModel={usesModel} />;
}

function ObjectFields({
  schema,
  defs,
  value,
  onChange,
  context,
  issues,
  path,
  usesModel,
}: {
  schema: JsonObject;
  defs: JsonObject;
  value: JsonObject;
  onChange: (next: JsonObject) => void;
  context: DesignerContext;
  issues: DesignerIssue[];
  path: string;
  usesModel: boolean;
}) {
  const s = resolve(schema, defs) ?? {};
  const props = isObj(s.properties) ? (s.properties as JsonObject) : {};
  const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
  if (!Object.keys(props).length)
    return <p className="text-xs text-muted-foreground">This tool has no settings.</p>;
  const set = (name: string, next: unknown) => {
    const out = { ...value };
    if (next === undefined) delete out[name];
    else out[name] = next;
    onChange(out);
  };
  return (
    <div className="grid gap-3">
      {Object.entries(props).map(([name, prop]) => (
        <PropertyField
          key={name}
          name={name}
          schema={prop}
          defs={defs}
          required={required.has(name)}
          value={value[name]}
          onChange={(next) => set(name, next)}
          context={context}
          issues={issues}
          path={path + "." + name}
          usesModel={usesModel}
        />
      ))}
    </div>
  );
}

function PropertyField({
  name,
  schema,
  defs,
  required,
  value,
  onChange,
  context,
  issues,
  path,
  usesModel,
}: {
  name: string;
  schema: unknown;
  defs: JsonObject;
  required: boolean;
  value: unknown;
  onChange: (next: unknown) => void;
  context: DesignerContext;
  issues: DesignerIssue[];
  path: string;
  usesModel: boolean;
}) {
  const declared = resolve(schema, defs) ?? {};
  const alts = alternatives(schema, defs);
  const main = alts[0] ?? declared;
  const label = typeof declared.title === "string" ? declared.title : typeof main.title === "string" ? main.title : name;
  const description = typeof declared.description === "string" ? declared.description : typeof main.description === "string" ? main.description : undefined;
  const defaultValue = (declared as JsonObject).default ?? main.default;
  const typeText = describeType(schema, defs);
  const errors = issues.filter((i) => i.field === path || i.field?.startsWith(path + ".")).map(explainDesignerIssue);
  const shell = (children: React.ReactNode, extra?: Partial<{ description: string }>) => (
    <FieldShell
      label={label}
      name={path}
      required={required}
      typeText={typeText}
      description={extra?.description ?? description}
      defaultValue={defaultValue}
      errors={errors}
    >
      {children}
    </FieldShell>
  );

  // Model alias: configured aliases from LLM Providers.
  if (name === "model_alias") {
    const defaultAlias = typeof defaultValue === "string" ? defaultValue : "";
    const effective = typeof value === "string" && value ? value : defaultAlias;
    const configured = context.models.some((m) => m.alias === effective);
    const aliases = effectiveModels(context.models);
    return shell(
      <>
        <select aria-label={label} className={selectStyle} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">
            Tool default ({defaultAlias || "none"}){context.models.some((m) => m.alias === defaultAlias) ? "" : " · not configured"}
          </option>
          {aliases.map((m) => (
            <option key={m.alias} value={m.alias}>
              {m.alias} · v{m.version} · {m.provider}/{m.model_id}
              {m.tenant_id === null ? " · global" : ""}
            </option>
          ))}
          {typeof value === "string" && value && !aliases.some((m) => m.alias === value) && (
            <option value={value}>{value} · not configured</option>
          )}
        </select>
        {usesModel && !configured && (
          <p role="alert" className="text-xs text-destructive">
            Configure "{effective}" in Models or choose a configured alias before publishing.
          </p>
        )}
        {!usesModel && (
          <p className="text-xs text-muted-foreground">Not used while the tool's AI option is off.</p>
        )}
      </>,
      { description: "The newest active revision of this alias is pinned when a job starts." },
    );
  }
  // Prompt: prompt keys from Prompts. Revisions are pinned at job submission.
  if (name === "prompt_ref" || name === "prompt_key") {
    const keys = [...new Map(context.prompts.map((p) => [p.prompt_key, p])).values()];
    const missing = typeof value === "string" && value && !keys.some((p) => p.prompt_key === value);
    return shell(
      <>
        <select aria-label={label} className={selectStyle} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">No prompt (use the system prompt setting)</option>
          {keys.map((p) => (
            <option key={p.prompt_key} value={p.prompt_key}>
              {p.prompt_key} · latest v{p.version} · {p.prompt_sha256.slice(0, 8)}
            </option>
          ))}
          {missing && <option value={value as string}>{value as string} · does not exist</option>}
        </select>
        {missing && (
          <p role="alert" className="text-xs text-destructive">
            Prompt "{value as string}" does not exist. Create it under Prompts or choose another.
          </p>
        )}
      </>,
      {
        description:
          "Prompts are referenced by key. The newest active version is pinned exactly when a job starts; a specific older version cannot be selected.",
      },
    );
  }
  // Human Approval eligible roles: CMS roles.
  if (name === "eligible_roles") {
    const selected = Array.isArray(value) ? (value as string[]) : [];
    return shell(
      <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2">
        {context.roles.map((r) => (
          <label key={r.slug} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={selected.includes(r.slug)}
              onChange={(e) => {
                const next = e.target.checked ? [...selected, r.slug] : selected.filter((x) => x !== r.slug);
                onChange(next.length ? next : undefined);
              }}
            />
            {r.name} <code className="text-xs text-muted-foreground">{r.slug}</code>
          </label>
        ))}
        {selected
          .filter((slug) => !context.roles.some((r) => r.slug === slug))
          .map((slug) => (
            <span key={slug} className="text-xs text-destructive">
              Role "{slug}" does not exist in this tenant.
            </span>
          ))}
        {!context.roles.length && <span className="text-xs text-muted-foreground">Roles could not be loaded.</span>}
      </div>,
    );
  }
  const types = new Set(alts.map((a) => a.type).filter((t) => typeof t === "string") as string[]);
  // Enumeration.
  const enumValues = alts.flatMap((a) => (Array.isArray(a.enum) ? a.enum : []));
  if (enumValues.length) {
    return shell(
      <select aria-label={label} className={selectStyle} value={value === undefined || value === null ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : enumValues.find((v) => String(v) === e.target.value))}>
        <option value="">Use tool default{defaultValue !== undefined ? ` (${String(defaultValue)})` : ""}</option>
        {enumValues.map((v) => (
          <option key={String(v)} value={String(v)}>
            {String(v)}
          </option>
        ))}
      </select>,
    );
  }
  if (types.has("boolean") && types.size === 1) {
    return shell(
      <select aria-label={label} className={selectStyle} value={value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value === "true")}>
        <option value="">Use tool default{defaultValue !== undefined ? ` (${defaultValue ? "yes" : "no"})` : ""}</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>,
    );
  }
  if ((types.has("integer") || types.has("number")) && [...types].every((t) => t === "integer" || t === "number")) {
    const min = typeof main.minimum === "number" ? main.minimum : typeof main.exclusiveMinimum === "number" ? main.exclusiveMinimum : undefined;
    const max = typeof main.maximum === "number" ? main.maximum : undefined;
    const n = typeof value === "number" ? value : undefined;
    const outOfRange = n !== undefined && ((min !== undefined && n < min) || (max !== undefined && n > max));
    return shell(
      <>
        <Input
          aria-label={label}
          type="number"
          step={types.has("integer") ? 1 : "any"}
          min={min}
          max={max}
          placeholder={defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : "Tool default"}
          value={n ?? ""}
          onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))}
        />
        {outOfRange && (
          <p role="alert" className="text-xs text-destructive">
            Enter a value{min !== undefined ? ` from ${min}` : ""}{max !== undefined ? ` up to ${max}` : ""}.
          </p>
        )}
      </>,
    );
  }
  if (types.has("string") && types.size === 1) {
    const long = typeof main.maxLength === "number" ? main.maxLength > 300 : /prompt|text|instructions/i.test(name);
    return shell(
      long ? (
        <Textarea aria-label={label} rows={3} value={typeof value === "string" ? value : ""} placeholder={nullable(schema, defs) ? "Not set" : "Tool default"} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)} />
      ) : (
        <Input aria-label={label} value={typeof value === "string" ? value : ""} placeholder={typeof defaultValue === "string" ? defaultValue : "Tool default"} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)} />
      ),
    );
  }
  if (types.has("array") && types.size === 1) {
    const items = resolve(main.items, defs) ?? {};
    const itemType = items.type;
    if (Array.isArray(items.enum)) {
      const selected = Array.isArray(value) ? value : [];
      return shell(
        <div className="flex flex-wrap gap-2 rounded-md border p-2">
          {items.enum.map((v) => (
            <label key={String(v)} className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={selected.includes(v)}
                onChange={(e) => {
                  const next = e.target.checked ? [...selected, v] : selected.filter((x) => x !== v);
                  onChange(next.length ? next : undefined);
                }}
              />
              {String(v)}
            </label>
          ))}
        </div>,
      );
    }
    if (itemType === "string" || itemType === "integer" || itemType === "number") {
      return shell(
        <ListEditor label={label} value={Array.isArray(value) ? value : []} numeric={itemType !== "string"} onChange={onChange} />,
      );
    }
  }
  const objectAlt = alts.find((a) => isObj(a.properties));
  if (objectAlt) {
    return (
      <fieldset className="grid gap-2 rounded-lg border p-3" data-field={path}>
        <legend className="px-1 text-sm font-medium">
          {label} <span className="text-xs font-normal text-muted-foreground">{typeText}</span>
        </legend>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
        <ObjectFields
          schema={objectAlt}
          defs={defs}
          value={isObj(value) ? value : {}}
          onChange={(next) => onChange(Object.keys(next).length ? next : undefined)}
          context={context}
          issues={issues}
          path={path}
          usesModel={usesModel}
        />
        {errors.map((e) => (
          <p key={e} role="alert" className="text-xs text-destructive">{e}</p>
        ))}
      </fieldset>
    );
  }
  const mapAlt = alts.find((a) => a.type === "object" && (isObj(a.additionalProperties) || a.additionalProperties === true));
  if (mapAlt) {
    return shell(<MapEditor label={label} value={isObj(value) ? value : {}} onChange={onChange} />);
  }
  return shell(<AdvancedValue label={label} value={value} onChange={onChange} />, {
    description: (description ? description + " " : "") + "Advanced value (JSON); leave empty for the tool default.",
  });
}
