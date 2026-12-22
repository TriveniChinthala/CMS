import { ArrowRight, Check, Circle, XCircle } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { STAGE_FLAG_DEFS } from "@/lib/document-stage";
import { cn } from "@/lib/utils";

export interface StepperStage {
  id: number;
  name: string;
  order_index: number;
  color: string | null;
  [k: string]: unknown;
}

// CMS-80: shared Draft->Approved transition rail, highlighting the current
// stage. Originally inlined in pages/documents/detail.tsx; extracted so the
// asset full-screen viewer (AssetPageView.tsx) can show the same rail instead
// of just a single stage badge.
export function StageStepperWithRejection({ stages, currentStageId, visitedStageIds, rejectedStageIds }: {
  stages: StepperStage[]; currentStageId: number; visitedStageIds: Set<number>; rejectedStageIds: Set<number>;
}) {
  const sorted = [...stages].sort((a, b) => a.order_index - b.order_index);
  return (
    <div className="rounded-md border border-border bg-card/60 px-2 overflow-x-auto scroll-smooth [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div className="flex items-center gap-1 py-2 w-max min-w-full">
      {sorted.map((s, i) => {
        const isCurrent = s.id === currentStageId;
        // Visited derives ONLY from the server-provided visited set
        // (positional fallback removed - would mis-classify send-back flows).
        const isRejected = !isCurrent && rejectedStageIds.has(s.id);
        const isVisited = !isCurrent && !isRejected && visitedStageIds.has(s.id);
        const isFuture = !isCurrent && !isVisited && !isRejected;
        const activeFlags = STAGE_FLAG_DEFS.filter((f) => (s as unknown as Record<string, number>)[f.key]);
        return (
          <div key={s.id} className="flex items-center gap-1">
            <div
              className={cn(
                "px-3 py-1.5 rounded-md border text-xs flex items-center gap-2 min-w-max",
                isCurrent && "bg-primary text-primary-foreground border-primary font-medium",
                isVisited && !isCurrent && "bg-emerald-50 text-emerald-700 border-emerald-300",
                isRejected && "bg-amber-50 text-amber-800 border-amber-300",
                isFuture && "bg-muted/40 text-muted-foreground border-muted",
              )}
              title={isRejected ? "Sent back from this stage - content was rejected here and returned to an earlier stage." : undefined}
              data-testid={isRejected ? `stage-rejected-${s.id}` : undefined}
            >
              {isRejected
                ? <XCircle className="h-3 w-3" />
                : isVisited && !isCurrent
                  ? <Check className="h-3 w-3" />
                  : <Circle className="h-3 w-3" />}
              <span>{s.name}</span>
              {activeFlags.length > 0 && (
                <span className="flex items-center gap-0.5 ml-1">
                  {activeFlags.map((f) => (
                    <Tooltip key={f.key}>
                      <TooltipTrigger asChild>
                        <span className={cn("inline-flex h-4 w-4 items-center justify-center rounded",
                          isCurrent ? "bg-primary-foreground/20" : "bg-current/10")}>
                          <f.Icon className="h-2.5 w-2.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{f.label}</TooltipContent>
                    </Tooltip>
                  ))}
                </span>
              )}
            </div>
            {i < sorted.length - 1 && <ArrowRight className="h-3 w-3 text-muted-foreground flex-shrink-0" />}
          </div>
        );
      })}
      </div>
    </div>
  );
}
