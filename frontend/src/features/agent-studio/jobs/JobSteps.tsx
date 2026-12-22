import { Badge } from "@/components/ui/badge";
import { JsonPreview } from "../PanelState";
import { formatTime, type Step } from "../types";
export function JobSteps({ steps }: { steps: Step[] }) {
  return steps.length ? (
    <ol className="space-y-3">
      {[...steps]
        .sort((a, b) => a.step_index - b.step_index || a.attempt - b.attempt)
        .map((s) => (
          <li key={s.id} className="rounded border p-3">
            <div className="flex flex-wrap gap-2">
              <strong>
                {s.step_index + 1}. {s.step_id}
              </strong>
              <Badge variant="secondary">{s.status}</Badge>
            </div>
            <p className="text-sm">
              {s.tool_name}@{s.tool_version} | Attempt {s.attempt}
            </p>
            <p className="text-xs text-muted-foreground">
              {formatTime(s.started_at)} - {formatTime(s.completed_at)}
            </p>
            {s.error_payload != null && (
              <div role="alert">
                <JsonPreview value={s.error_payload} />
              </div>
            )}
          </li>
        ))}
    </ol>
  ) : (
    <p>No execution steps reported.</p>
  );
}
