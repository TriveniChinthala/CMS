import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel,
  SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";

/**
 * Editor for `transitions.conditions_json` / `lifecycles.applies_to_conditions_json`.
 *
 * The field list and the operator list are fetched from
 * GET /api/admin/lifecycles/condition-vocabulary, which serves the SAME
 * constants the server-side evaluator switches on. A hardcoded copy here would
 * drift, and a condition naming a field the evaluator does not know evaluates
 * to "does not apply" — i.e. it would silently hide a route, which is exactly
 * the failure mode this editor exists to prevent.
 */

export interface Condition {
  field: string;
  operator: string;
  value?: unknown;
}

interface Vocabulary {
  groups: Record<string, string[]>;
  fields: string[];
  operators: string[];
}

/** Operators that take no value — the value box is hidden for these. */
const VALUELESS = new Set(["is_true", "is_false", "is_set", "is_not_set"]);
/** Operators whose value is a list; entered comma-separated. */
const LIST_OPERATORS = new Set(["in", "not_in"]);

const OPERATOR_LABELS: Record<string, string> = {
  equals: "is",
  not_equals: "is not",
  in: "is one of",
  not_in: "is not one of",
  gt: "is greater than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
  is_true: "is true",
  is_false: "is false",
  is_set: "has a value",
  is_not_set: "has no value",
};

const GROUP_LABELS: Record<string, string> = {
  metadata: "Metadata",
  claims: "Claims",
  risk: "Risk",
  amendment: "Amendment",
  ai: "AI provenance",
};

/** Parse whatever came back from the API into a workable array. */
export function toConditionArray(raw: unknown): Condition[] {
  if (raw == null) return [];
  let value: unknown = raw;
  if (typeof value === "string") {
    const t = value.trim();
    if (!t || t === "null") return [];
    try { value = JSON.parse(t); } catch { return []; }
  }
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter(
    (c): c is Condition =>
      typeof c === "object" && c !== null && typeof (c as Condition).field === "string",
  );
}

function displayValue(c: Condition): string {
  if (c.value == null) return "";
  if (Array.isArray(c.value)) return c.value.join(", ");
  return String(c.value);
}

function parseValue(operator: string, text: string): unknown {
  if (VALUELESS.has(operator)) return undefined;
  if (LIST_OPERATORS.has(operator)) {
    return text.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return text;
}

export default function ConditionsEditor({
  value, onChange, description,
}: {
  value: Condition[];
  onChange: (next: Condition[]) => void;
  description?: string;
}) {
  const vocabQ = useQuery({
    queryKey: ["condition-vocabulary"],
    queryFn: () => apiFetch<Vocabulary>("/api/admin/lifecycles/condition-vocabulary"),
    staleTime: Infinity,
  });
  const vocab = vocabQ.data;

  const update = (i: number, patch: Partial<Condition>) => {
    const next = value.map((c, idx) => (idx === i ? { ...c, ...patch } : c));
    onChange(next);
  };

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {description
          ?? "When set, this transition is only offered — and only permitted — for documents that match EVERY condition. Leave empty to apply to all documents."}
      </p>

      {value.length === 0 && (
        <p className="text-xs italic text-muted-foreground">
          No conditions — applies to all documents.
        </p>
      )}

      {value.map((c, i) => (
        <div key={i} className="flex items-start gap-1.5" data-testid={`condition-row-${i}`}>
          <Select value={c.field} onValueChange={(v) => update(i, { field: v })}>
            <SelectTrigger className="h-8 flex-1 text-xs">
              <SelectValue placeholder="Field" />
            </SelectTrigger>
            <SelectContent>
              {/* SelectGroup/SelectLabel rather than a bare <div>: Radix's Select
                  relies on its own group primitives for typeahead and keyboard
                  navigation, and an arbitrary wrapper element breaks both. */}
              {vocab
                ? Object.entries(vocab.groups).map(([group, fields]) => (
                    <SelectGroup key={group}>
                      <SelectLabel className="text-[10px] uppercase">
                        {GROUP_LABELS[group] ?? group}
                      </SelectLabel>
                      {fields.map((f) => (
                        <SelectItem key={f} value={f} className="text-xs">{f}</SelectItem>
                      ))}
                    </SelectGroup>
                  ))
                : <SelectItem value={c.field || "loading"} className="text-xs">{c.field || "Loading…"}</SelectItem>}
            </SelectContent>
          </Select>

          <Select
            value={c.operator}
            onValueChange={(v) => update(i, { operator: v, value: parseValue(v, displayValue(c)) })}
          >
            <SelectTrigger className="h-8 w-36 text-xs">
              <SelectValue placeholder="Operator" />
            </SelectTrigger>
            <SelectContent>
              {(vocab?.operators ?? []).map((op) => (
                <SelectItem key={op} value={op} className="text-xs">
                  {OPERATOR_LABELS[op] ?? op}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {VALUELESS.has(c.operator) ? (
            <div className="h-8 flex-1" />
          ) : (
            <Input
              className="h-8 flex-1 text-xs"
              value={displayValue(c)}
              onChange={(e) => update(i, { value: parseValue(c.operator, e.target.value) })}
              placeholder={LIST_OPERATORS.has(c.operator) ? "a, b, c" : "value"}
              data-testid={`condition-value-${i}`}
            />
          )}

          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0 text-destructive hover:text-destructive"
            aria-label="Remove condition"
            onClick={() => onChange(value.filter((_, idx) => idx !== i))}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}

      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1.5"
        onClick={() => onChange([...value, { field: "content_type", operator: "equals", value: "" }])}
        data-testid="button-add-condition"
      >
        <Plus className="h-3.5 w-3.5" /> Add Condition
      </Button>
    </div>
  );
}
