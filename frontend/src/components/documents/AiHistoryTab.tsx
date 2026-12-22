import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Loader2, Sparkles } from "lucide-react";
import { Card } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiFetch } from "@/lib/api";

/**
 * Document detail > AI History — F13/F14.
 *
 * Every AI interaction touching this document: the generation that produced it
 * (if any), plus every pre-check, review summary and chat turn run against it
 * since. Metadata only — the prompts themselves live behind the tenant-admin AI
 * Audit Log, because a system prompt here carries approved claim and PI text.
 */

interface AiHistoryEntry {
  id: number;
  surface: string;
  user_name: string | null;
  model_used: string;
  model_version: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  response_time_ms: number | null;
  status: string;
  resulting_document_id: number | null;
  created_at: string;
}

const SURFACE_LABELS: Record<string, string> = {
  brief_generation: "Generated from brief",
  brief_variants: "Generated as a brief variant",
  content_generation: "AI content generation",
  localization: "AI localization",
  repurposing: "AI repurposing",
  taxonomy_classification: "Metadata classification",
  meeting_minutes: "Meeting minutes",
  precheck: "AI pre-check",
  review_summary: "AI review summary",
  document_chat: "Document chat",
  asset_autotag: "Asset auto-tag",
  claim_suggestion: "Claim suggestion",
};

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function AiHistoryTab({ documentId }: { documentId: number }) {
  const q = useQuery({
    queryKey: ["document-ai-audit", documentId],
    queryFn: () => apiFetch<{
      entries: AiHistoryEntry[];
      ai_generated: boolean;
      ai_generation_surface: string | null;
    }>(`/api/documents/${documentId}/ai-audit`),
  });

  if (q.isLoading) {
    return (
      <Card className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading AI history…
      </Card>
    );
  }
  if (q.error) {
    return (
      <Card className="p-4 text-sm text-destructive">
        Could not load AI history: {(q.error as Error).message}
      </Card>
    );
  }

  const entries = q.data?.entries ?? [];

  return (
    <div className="space-y-3">
      {q.data?.ai_generated && (
        <Card className="flex items-start gap-2 border-violet-200 bg-violet-50/60 p-3">
          <Sparkles className="mt-0.5 h-4 w-4 text-violet-600" />
          <div className="text-sm">
            <p className="font-medium text-violet-900">This document was AI-generated.</p>
            <p className="text-xs text-violet-800">
              Drafted via{" "}
              {SURFACE_LABELS[q.data.ai_generation_surface ?? ""] ?? q.data.ai_generation_surface ?? "an AI surface"}.
              Every approval signed on it records that its content was AI-generated, on the approval's
              own tamper-evident audit row.
            </p>
          </div>
        </Card>
      )}

      <Card className="overflow-hidden p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-44">When</TableHead>
              <TableHead>Interaction</TableHead>
              <TableHead className="w-32">By</TableHead>
              <TableHead className="w-52">Model</TableHead>
              <TableHead className="w-28">Tokens</TableHead>
              <TableHead className="w-24">Time</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                  No AI has been run against this document.
                </TableCell>
              </TableRow>
            )}
            {entries.map((e) => (
              <TableRow key={e.id} data-testid={`ai-history-row-${e.id}`}>
                <TableCell className="whitespace-nowrap text-xs">{fmtTime(e.created_at)}</TableCell>
                <TableCell className="text-xs">
                  {SURFACE_LABELS[e.surface] ?? e.surface}
                  {e.status !== "completed" && (
                    <span className="ml-1.5 inline-flex items-center rounded border border-rose-200 bg-rose-50 px-1 py-0.5 text-[10px] text-rose-700">
                      {e.status.replace(/_/g, " ")}
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-xs">{e.user_name ?? "system"}</TableCell>
                <TableCell className="font-mono text-[11px]">{e.model_used}</TableCell>
                <TableCell className="text-xs">
                  {e.input_tokens != null || e.output_tokens != null
                    ? `${e.input_tokens ?? "?"} / ${e.output_tokens ?? "?"}`
                    : "—"}
                </TableCell>
                <TableCell className="text-xs">
                  {e.response_time_ms != null ? `${e.response_time_ms} ms` : "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      <p className="text-xs text-muted-foreground">
        Prompts and full responses are held in the{" "}
        <Link to="/app/admin/ai-audit-log" className="underline">AI Audit Log</Link>, which is
        restricted to tenant administrators because a system prompt contains the approved claim and
        prescribing-information text the generation was grounded in.
      </p>
    </div>
  );
}
