import { Card } from "@/components/ui/card";
import { EDGE_STYLE, type ActionType } from "@/lib/document-stage";
import { cn } from "@/lib/utils";
import type { TransitionConfirmInput } from "./TransitionConfirmDialog";

/**
 * One review action, as GET /api/documents/:id/available-transitions returns it (and, in the same
 * shape, GET /api/admin/crm-email-templates/:id/workflow/actions for an email template's workflow).
 */
export interface AvailableTransitionRow {
  transition: {
    id: number; action_label: string; action_type: ActionType;
    from_stage_id: number; to_stage_id: number;
    require_comment: number; require_esignature: number;
  };
  toStageName: string;
  esignatureRequired: boolean;
  commentRequired: boolean;
  esignatureMeaningOptions: { meaning: string; label: string; statementText: string }[];
  intentLabels: Partial<Record<"approve" | "reject" | "acknowledge", string>>;
  /** Who receives it next (CRM email workflow): the target stage's role holders, or the creator. */
  toUsers?: string[];
  /** Set when the action cannot be taken yet, with the reason shown under it. */
  disabledReason?: string | null;
}

/** The review flags of the target stage, which pick the fallback e-signature meanings. */
/** The confirm dialog's input for one available action: shared by the rail and by pages that open a step directly. */
export function transitionPickInput(row: AvailableTransitionRow, toStage: StageFlags | undefined): TransitionConfirmInput {
  const t = row.transition;
  return {
    transitionId: t.id,
    actionLabel: t.action_label,
    actionType: t.action_type,
    toStageId: t.to_stage_id,
    toStageName: row.toStageName,
    requireComment: row.commentRequired,
    requireEsignature: row.esignatureRequired,
    toStageIsMedicalReview:    !!toStage?.is_medical_review,
    toStageIsLegalReview:      !!toStage?.is_legal_review,
    toStageIsRegulatoryReview: !!toStage?.is_regulatory_review,
    meaningOptions: row.esignatureMeaningOptions ?? [],
    intentLabels: row.intentLabels ?? {},
  };
}

export interface StageFlags {
  id: number;
  is_medical_review?: number | boolean | null;
  is_legal_review?: number | boolean | null;
  is_regulatory_review?: number | boolean | null;
}

/** The "Available actions" card: one button per action the signed-in user may take now. */
export function AvailableTransitionsRail({
  transitions, allStages, onPick, legalHold,
}: {
  transitions: AvailableTransitionRow[];
  allStages: StageFlags[];
  onPick: (input: TransitionConfirmInput) => void;
  legalHold?: unknown;
}) {
  const stagesById = new Map(allStages.map((s) => [s.id, s]));
  const held = !!legalHold;
  return (
    <aside className="space-y-3">
      <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Available actions</h3>
      <Card className="p-3 space-y-2">
      {held && (
        <p className="text-xs text-red-600" data-testid="text-actions-legal-hold">
          Action blocked — document is under legal hold.
        </p>
      )}
      {transitions.length === 0 && !held && (
        <p className="text-xs text-muted-foreground">
          No actions available for your role at this stage.
        </p>
      )}
      <div className="space-y-2">
        {transitions.map((row) => {
          const t = row.transition;
          const style = EDGE_STYLE[t.action_type] ?? EDGE_STYLE.forward;
          const toStage = stagesById.get(t.to_stage_id);
          const blocked = held || !!row.disabledReason;
          return (
            <button
              key={t.id}
              type="button"
              disabled={blocked}
              title={held ? "Action blocked — document is under legal hold." : row.disabledReason ?? undefined}
              onClick={() => onPick(transitionPickInput(row, toStage))}
              className={cn(
                // min-h-11: these are THE review actions (approve, send back,
                // reject) and the first thing a reviewer taps on a phone.
                "w-full min-h-11 flex items-center justify-between gap-2 px-3 py-2.5 rounded-md border bg-card text-sm text-left transition-colors",
                blocked ? "opacity-50 cursor-not-allowed" : "hover:bg-accent active:bg-accent",
              )}
              style={{ borderLeft: `3px solid ${style.color}` }}
              data-testid={`action-${t.action_type}-${t.id}`}
            >
              <div>
                <div className="font-medium">{t.action_label}</div>
                <div className="text-xs text-muted-foreground">
                  → {row.toStageName}
                  {row.commentRequired && <span className="ml-1.5 text-[10px] uppercase tracking-wide">· comment</span>}
                  {row.esignatureRequired && <span className="ml-1.5 text-[10px] uppercase tracking-wide">· eSign</span>}
                </div>
                {row.toUsers && row.toUsers.length > 0 && (
                  <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`action-to-users-${t.id}`}>
                    To: {row.toUsers.join(", ")}
                  </div>
                )}
                {row.disabledReason && (
                  <div className="text-[11px] text-amber-700 mt-0.5">{row.disabledReason}</div>
                )}
              </div>
              <span
                className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide font-medium"
                style={{ backgroundColor: style.color + "20", color: style.color }}
              >{style.label}</span>
            </button>
          );
        })}
      </div>
      </Card>
    </aside>
  );
}
