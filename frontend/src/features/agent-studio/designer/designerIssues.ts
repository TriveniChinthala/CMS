import type { DesignerIssue } from "./designerModel";
import { displayField } from "./toolLabels";

export function explainDesignerIssue(issue: DesignerIssue): string {
  const path = issue.field?.split(".").slice(1).filter(Boolean);
  const field = path?.length ? path.map(displayField).join(" → ") : undefined;
  const target = field ?? (issue.field?.startsWith("outputs") ? "the workflow result" : "the step input");
  switch (issue.code) {
    case "missing_required_input":
      return `Fill ${target}. Connect a workflow input or an earlier step's output, or enter a value.`;
    case "unknown_input":
      return `Remove ${target}. This tool version doesn't accept that field.`;
    case "unknown_output_field":
      return `Choose an available output for ${target}. The selected source does not provide that field.`;
    case "incompatible_type":
      return `Choose a compatible value for ${target}. The current value or connection has the wrong type.`;
    case "invalid_literal":
      return `Check the allowed values and limits for ${target}. ${issue.message.replace(/^.*?: must /, "The value must ")}`;
    case "invalid_workflow": {
      const missingInput = /unknown workflow input '([^']+)'/.exec(issue.message)?.[1];
      if (missingInput) return `Add ${displayField(missingInput)} in Workflow inputs, or reconnect ${target} to an available input.`;
      if (issue.message.includes("invalid reference syntax")) return `Reconnect ${target} using the visual reference picker. Choose a workflow input or an earlier step's output.`;
      const forward = /^step '([^']+)' is referenced before it is defined(?:\. Affected input paths: (.+))?$/.exec(issue.message);
      if (forward) {
        const fields = forward[2]?.split(", ").map((path) => path.replace(/^input\./, "")).join(", ");
        return `Move source step “${forward[1]}” before this step or choose an earlier output for ${fields ?? target}.`;
      }
      return issue.message;
    }
    default:
      return issue.message;
  }
}
