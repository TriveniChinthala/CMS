/**
 * The visual builder embedded in the CRM template editor, for templates made from a library layout
 * (migration 170). Draft mode: the layout's locks are enforced and not editable, its colours and font are
 * read-only, and there is no Publish here — the template goes out through Submit for approval as usual.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { EmailBuilder, type BuilderIO } from "@/components/email-builder/EmailBuilder";
import { SALESFORCE_INSERT_TOKENS, type DesignIssue, type EmailDesign } from "@/components/email-builder/design-types";

/** While a version is in review the design is a standing target: show it, change nothing. */
function ReadOnlyDesignView({ eventKey }: { eventKey: string }) {
  const preview = useQuery({
    queryKey: ["crm-draft-design-readonly", eventKey],
    // Without a design in the body, the server compiles the stored draft; reviewers read the
    // doctor's text, with each rep field as its chosen or default value rather than a widget.
    queryFn: () => apiPost<{ html: string }>(`/api/admin/crm-email-templates/templates/${encodeURIComponent(eventKey)}/design-preview`, { mode: "doctor" }),
  });
  return (
    <div className="rounded-lg border overflow-hidden">
      <div className="flex items-center gap-2 border-b bg-amber-50 dark:bg-amber-950/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
        <Lock className="h-3.5 w-3.5" />
        In review — the design is locked until a reviewer decides.
      </div>
      <iframe
        title="Email design (read-only)"
        sandbox=""
        srcDoc={preview.data?.html ?? ""}
        className="block w-full bg-white h-[64vh] min-h-[480px]"
      />
    </div>
  );
}

export interface DraftBuilderField {
  key: string;
  type: string;
  label?: string;
  /** picklist only */
  options?: { value: string; label: string }[];
}

type CreateField = (kind: "text" | "picklist", done: (key: string) => void) => void;

/** "Picklist — the rep picks: A, B, C" with the option list cut off before it floods the menu. */
function fieldHint(f: DraftBuilderField): string {
  if (f.type !== "picklist") return "Text the rep types on the iPad";
  const values = (f.options ?? []).map((o) => o.label || o.value).filter(Boolean);
  if (values.length === 0) return "Picklist — the rep picks one of its options";
  let shown = "";
  let n = 0;
  for (const v of values) {
    if (shown && (shown + ", " + v).length > 60) break;
    shown = shown ? `${shown}, ${v}` : v;
    n++;
  }
  return `Picklist — the rep picks: ${shown}${n < values.length ? `, … (${values.length} options)` : ""}`;
}

export function CrmDraftBuilder({ eventKey, readOnly = false, fields = [], onCreateField }: { eventKey: string; readOnly?: boolean; fields?: DraftBuilderField[]; onCreateField?: CreateField }) {
  if (readOnly) return <ReadOnlyDesignView eventKey={eventKey} />;
  return <EditableDraftBuilder eventKey={eventKey} fields={fields} onCreateField={onCreateField} />;
}

function EditableDraftBuilder({ eventKey, fields, onCreateField }: { eventKey: string; fields: DraftBuilderField[]; onCreateField?: CreateField }) {
  const io = useMemo<BuilderIO>(() => {
    const base = `/api/admin/crm-email-templates/templates/${encodeURIComponent(eventKey)}`;
    return {
      key: `crm-draft-${eventKey}`,
      mode: "draft",
      title: "Email design",
      backTo: null,
      heightClass: "h-[72vh] min-h-[560px] rounded-lg border overflow-hidden",
      load: async () => {
        const d = await apiFetch<{ design: EmailDesign | null; revision: number; issues: DesignIssue[] }>(`${base}/design`);
        if (!d.design) throw new Error("This template has no design yet.");
        return { design: d.design, revision: d.revision, issues: d.issues, status: null };
      },
      save: async (design: EmailDesign, revision: number) => {
        const res = await apiPut<{ revision: number; issues: DesignIssue[] }>(`${base}/design`, { design, revision });
        return { revision: res.revision, issues: res.issues };
      },
      preview: async (design: EmailDesign, opts?: { mode?: "rep" | "doctor"; choices?: Record<string, string> }) =>
        // The current field DEFINITIONS ride along: the checks know a rep field created a moment
        // ago (not yet saved with the draft), and the preview can render each picklist as its
        // dropdown of options (rep view) or the chosen value (doctor view). Preview only — the
        // compiled design that is frozen and published keeps the raw {{tokens}} for the iPad.
        apiPost<{ html: string; issues: DesignIssue[] }>(`${base}/design-preview`, {
          design,
          fields,
          mode: opts?.mode ?? "rep",
          choices: opts?.choices ?? {},
        }),
      // The insert menu: every Salesforce placeholder plus this template's own rep fields
      // (created on the Details & fields tab), picklists included.
      insertTokens: [
        ...SALESFORCE_INSERT_TOKENS,
        ...fields
          .filter((f) => f.key.trim())
          .map((f) => ({
            token: f.key,
            label: f.label || f.key,
            group: "Rep fields",
            hint: fieldHint(f),
          })),
      ],
      onCreateField,
    };
  }, [eventKey, fields, onCreateField]);
  return <EmailBuilder io={io} />;
}
