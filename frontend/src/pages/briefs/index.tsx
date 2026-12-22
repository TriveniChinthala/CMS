import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { FileText, Plus, Sparkles, Wand2 } from "lucide-react";

// ---------------------------------------------------------------------------
// Smart Brief Wizard — the resume list (Roadmap #58).
//
// WHY THIS IS A NEW PAGE RATHER THAN A REWRITE OF GenerateFromBrief.tsx
// ---------------------------------------------------------------------
// The existing one-shot screen and this wizard are different jobs, and folding
// the first into the second would have degraded it:
//
//   * The one-shot screen is "I know exactly what I want — generate it." It is
//     a single form and a single POST. Making it step 1 of a seven-step wizard
//     would have put six screens in front of a flow that needs none of them.
//
//   * A wizard brief is PERSISTED. Routing the quick path through it would
//     mean every casual generation first creates a `briefs` row, changing the
//     semantics of a shipped feature and filling this list with rows nobody
//     meant to keep.
//
//   * Roadmap #61 (Auto-Template Selection) is Done and ships behind that
//     screen's endpoint. Leaving the screen alone is the surest way not to
//     disturb it.
//
// They are NOT duplicated where it matters. The claims step is literally the
// same component (components/briefs/ApprovedClaimsPicker.tsx, extracted from
// the one-shot screen so both render it), and "Submit & generate" calls the
// same server-side generateFromBrief() the one-shot POST does — same template
// selection, same AI draft, same claims and safety pairing.
// ---------------------------------------------------------------------------

interface BriefListItem {
  id: number;
  status: "draft" | "submitted";
  country_code: string | null;
  claim_ids: number[];
  key_messages: { primary?: string | null };
  resulting_document_id: number | null;
  updated_at: string;
  submitted_at: string | null;
  brand_name: string | null;
  document_type_label: string | null;
  document_number: string | null;
}

export default function BriefsPage() {
  const navigate = useNavigate();
  const briefsQ = useQuery({
    queryKey: ["briefs"],
    queryFn: () => apiFetch<{ briefs: BriefListItem[] }>("/api/briefs"),
  });

  const createMut = useMutation({
    mutationFn: () => apiPost<{ brief: { id: number } }>("/api/briefs", {}),
    onSuccess: (data) => navigate(`/app/briefs/${data.brief.id}`),
  });

  const briefs = briefsQ.data?.briefs ?? [];
  const drafts = briefs.filter((b) => b.status === "draft");
  const submitted = briefs.filter((b) => b.status === "submitted");

  return (
    <div className="p-8 space-y-8 max-w-4xl">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2"><Wand2 className="h-5 w-5" /> Briefs</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Guided, savable briefs that adapt to the content type you are producing. Finish one and either generate
            a first draft or hand it to an agency or designer.
          </p>
        </div>
        <Button onClick={() => createMut.mutate()} disabled={createMut.isPending}>
          <Plus className="h-4 w-4 mr-1" /> {createMut.isPending ? "Creating…" : "New brief"}
        </Button>
      </div>

      {createMut.isError && <p className="text-sm text-destructive">{(createMut.error as Error).message}</p>}

      <Card className="p-3 flex items-start gap-2 bg-muted/40 text-sm">
        <Sparkles className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
        <span>
          Know exactly what you want already? The one-page{" "}
          <Link to="/app/generate-from-brief" className="underline">Generate from Brief</Link>{" "}
          screen takes a single line and produces a draft immediately.
        </span>
      </Card>

      <BriefGroup title="Drafts" empty="No briefs in progress." items={drafts} />
      <BriefGroup title="Submitted" empty="Nothing submitted yet." items={submitted} />

      {briefsQ.isError && <p className="text-sm text-destructive">{(briefsQ.error as Error).message}</p>}
    </div>
  );
}

function BriefGroup({ title, empty, items }: { title: string; empty: string; items: BriefListItem[] }) {
  return (
    <div className="mt-3 space-y-2">
      <h2 className="text-sm font-medium text-muted-foreground uppercase tracking-wide">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <div className="border rounded-md divide-y">
          {items.map((b) => (
            <Link
              key={b.id}
              to={`/app/briefs/${b.id}`}
              className="flex items-start gap-3 px-3 py-2.5 hover:bg-muted/50 text-sm"
            >
              <FileText className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
              <div className="flex-1 min-w-0">
                <p className="truncate">
                  {b.key_messages.primary?.trim() || <span className="text-muted-foreground">Untitled brief</span>}
                </p>
                <p className="text-xs text-muted-foreground">
                  {[b.brand_name, b.document_type_label, b.country_code].filter(Boolean).join(" · ") || "Not yet scoped"}
                  {b.claim_ids.length > 0 && ` · ${b.claim_ids.length} claim${b.claim_ids.length === 1 ? "" : "s"}`}
                </p>
              </div>
              {b.document_number
                ? <Badge variant="outline" className="shrink-0">{b.document_number}</Badge>
                : b.status === "submitted"
                  ? <Badge variant="secondary" className="shrink-0">For agency</Badge>
                  : null}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
