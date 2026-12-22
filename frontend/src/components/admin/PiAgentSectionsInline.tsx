import { AlertTriangle, Loader2, RefreshCw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PiTableEditor } from "@/components/admin/PiTableEditor";
import {
  initialRows,
  object,
  type Proposal,
  type ReviewRow,
} from "@/features/agent-studio/review/importModel";
import {
  buildOrderedPiBlocks,
  type PiContentBlock,
  type PiStructuredTable,
} from "@/features/agent-studio/review/piTables";

export interface InlinePiExtractionState {
  phase: "idle" | "starting" | "running" | "ready" | "error";
  jobId: string | null;
  statusLabel: string | null;
  error: string | null;
  proposal: Proposal | null;
  resultSha256: string | null;
  rows: InlinePiRow[];
  fileName: string | null;
}

export interface InlinePiRow extends ReviewRow {
  alreadyExists: boolean;
  expanded: boolean;
  pageStart: number | null;
  pageEnd: number | null;
  charCount: number;
  warnings: string[];
  blockIds: string[];
  blocks: PiContentBlock[];
  originalTitle: string;
  originalCode: string;
  originalText: string;
  originalBlocksJson: string;
  edited: boolean;
}

export const IDLE_INLINE_PI_STATE: InlinePiExtractionState = {
  phase: "idle",
  jobId: null,
  statusLabel: null,
  error: null,
  proposal: null,
  resultSha256: null,
  rows: [],
  fileName: null,
};

function friendlyReason(reason: string): string {
  switch (reason) {
    case "human_review_required":
      return "Review extracted sections carefully before saving.";
    case "structural_validation_failed":
      return "Some sections had structural warnings; verify boundaries and text.";
    case "extraction_warnings":
      return "The PDF reader reported extraction warnings.";
    case "unassigned_source_blocks":
      return "Some PDF blocks were not assigned to a section.";
    case "truncated_document":
      return "The document was truncated during extraction.";
    default:
      return reason.replaceAll("_", " ");
  }
}

export function buildInlinePiRows(
  proposal: Proposal,
  existingSectionNames: Set<string>,
): InlinePiRow[] {
  const baseRows = initialRows(proposal);
  const sources = Array.isArray(proposal.value.sections)
    ? (proposal.value.sections as unknown[])
    : [];
  const sectionReview = object(proposal.value.pi_validation).section_review;
  const reviewReasonsByIndex = new Map<number, string[]>();
  if (Array.isArray(sectionReview)) {
    for (const item of sectionReview) {
      const r = object(item);
      if (typeof r.source_index === "number" && Array.isArray(r.reasons)) {
        reviewReasonsByIndex.set(r.source_index, r.reasons.map(String));
      }
    }
  }
  return baseRows.map((row) => {
    const src = object(sources[row.index]);
    const normalizedTitle = row.title.trim().toLowerCase();
    const alreadyExists = existingSectionNames.has(normalizedTitle);
    const srcReasons = Array.isArray(src.review_reasons)
      ? src.review_reasons.map(String)
      : [];
    const valReasons = reviewReasonsByIndex.get(row.index) ?? [];
    const warnings = Array.from(
      new Set([...srcReasons, ...valReasons].map(friendlyReason)),
    );
    const blockIds = Array.isArray(src.source_block_ids)
      ? src.source_block_ids.filter((id): id is string => typeof id === "string")
      : [];
    const blocks = buildOrderedPiBlocks(proposal.value.source, blockIds);
    const fallbackBlocks: PiContentBlock[] =
      blocks.length > 0 ? blocks : row.text ? [{ kind: "text", content: row.text }] : [];
    return {
      ...row,
      alreadyExists,
      // Clean new sections start ticked; existing or flagged sections start unticked.
      selected: !alreadyExists && warnings.length === 0,
      expanded: false,
      pageStart: typeof src.page_start === "number" ? src.page_start : null,
      pageEnd: typeof src.page_end === "number" ? src.page_end : null,
      charCount: row.text.length,
      warnings,
      blockIds,
      blocks: fallbackBlocks,
      originalTitle: row.title,
      originalCode: row.code,
      originalText: row.text,
      originalBlocksJson: JSON.stringify(fallbackBlocks),
      edited: false,
    };
  });
}

function blocksToPlainText(blocks: PiContentBlock[]): string {
  return blocks
    .map((b) =>
      b.kind === "text"
        ? b.content
        : (() => {
            const rows: string[][] = Array.from({ length: b.table.row_count }, () =>
              Array(b.table.column_count).fill(""),
            );
            for (const c of b.table.cells) {
              if (rows[c.row] && c.column < b.table.column_count) {
                rows[c.row]![c.column] = c.text;
              }
            }
            return rows.map((r) => r.join("\t")).join("\n");
          })(),
    )
    .filter(Boolean)
    .join("\n\n");
}

function isRowEdited(r: InlinePiRow): boolean {
  return (
    r.title !== r.originalTitle ||
    r.code !== r.originalCode ||
    r.text !== r.originalText ||
    JSON.stringify(r.blocks) !== r.originalBlocksJson
  );
}

export function PiAgentSectionsInline({
  state,
  onChangeRows,
  onCancel,
  onRetry,
  onDismiss,
}: Readonly<{
  state: InlinePiExtractionState;
  onChangeRows: (updater: (prev: InlinePiRow[]) => InlinePiRow[]) => void;
  onCancel: () => void;
  onRetry?: () => void;
  onDismiss: () => void;
}>) {
  if (state.phase === "idle") return null;

  const patch = (index: number, partial: Partial<InlinePiRow>) =>
    onChangeRows((prev) =>
      prev.map((r) => {
        if (r.index !== index) return r;
        const next = { ...r, ...partial };
        next.edited = isRowEdited(next);
        next.charCount = next.text.length;
        return next;
      }),
    );

  const patchBlock = (
    rowIndex: number,
    blockIdx: number,
    nextBlock: PiContentBlock,
  ) =>
    onChangeRows((prev) =>
      prev.map((r) => {
        if (r.index !== rowIndex) return r;
        const blocks = r.blocks.map((b, i) => (i === blockIdx ? nextBlock : b));
        const hasTable = blocks.some((b) => b.kind === "table");
        const nextText = hasTable ? blocksToPlainText(blocks) : blocks.map((b) => (b.kind === "text" ? b.content : "")).join("\n\n");
        const next = { ...r, blocks, text: nextText };
        next.edited = isRowEdited(next);
        next.charCount = next.text.length;
        return next;
      }),
    );

  const removeTableBlock = (rowIndex: number, blockIdx: number) =>
    onChangeRows((prev) =>
      prev.map((r) => {
        if (r.index !== rowIndex) return r;
        const blocks = r.blocks.filter((_, i) => i !== blockIdx);
        const nextText = blocksToPlainText(blocks);
        const next = { ...r, blocks, text: nextText };
        next.edited = isRowEdited(next);
        next.charCount = next.text.length;
        return next;
      }),
    );

  const selectedCount = state.rows.filter((r) => r.selected && !r.alreadyExists).length;
  const pageCount = (() => {
    const src = object(state.proposal?.value.source);
    if (typeof src.total_pages === "number") return src.total_pages;
    if (typeof src.extracted_pages === "number") return src.extracted_pages;
    return null;
  })();
  const notes = (() => {
    const val = object(state.proposal?.value.pi_validation);
    const raw = Array.isArray(val.review_reasons) ? val.review_reasons.map(String) : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of raw) {
      if (r === "human_review_required") continue;
      const label = friendlyReason(r);
      if (!seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    }
    return out;
  })();

  if (state.phase === "starting" || state.phase === "running") {
    return (
      <div
        className="mb-3 flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground"
        data-testid="pi-inline-loading"
      >
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>
            {state.phase === "starting"
              ? "Starting PDF extraction…"
              : `Extracting sections from PDF…${state.statusLabel ? ` (${state.statusLabel})` : ""} — you can close this dialog and come back anytime.`}
          </span>
        </div>
        <Button type="button" size="sm" variant="ghost" className="h-7 shrink-0 text-xs" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  }

  if (state.phase === "error") {
    return (
      <div
        className="mb-3 flex items-start justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive"
        data-testid="pi-inline-error"
        role="alert"
      >
        <span className="flex-1">{state.error || "Could not extract sections from the PDF."}</span>
        <div className="flex shrink-0 items-center gap-1">
          {onRetry && (
            <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs text-foreground" onClick={onRetry}>
              <RefreshCw className="mr-1 h-3 w-3" /> Retry
            </Button>
          )}
          <Button type="button" size="icon" variant="ghost" className="h-6 w-6 shrink-0" onClick={onDismiss} aria-label="Dismiss extraction error">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="mb-4 min-w-0 space-y-3 overflow-hidden rounded-md border border-border bg-muted/20 p-3"
      data-testid="pi-inline-review"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span data-testid="pi-inline-summary">
          {state.rows.length} section{state.rows.length === 1 ? "" : "s"} extracted from PDF
          {pageCount != null ? ` · ${pageCount} pages` : ""}
          {state.fileName ? ` · ${state.fileName}` : ""}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          onClick={onDismiss}
        >
          Hide preview
        </Button>
      </div>

      {notes.length > 0 && (
        <div
          className="space-y-1 rounded-md border border-amber-300/60 bg-amber-50 p-2.5 text-xs text-amber-900"
          data-testid="pi-inline-notes"
        >
          {notes.map((n) => (
            <div key={n} className="flex gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{n}</span>
            </div>
          ))}
        </div>
      )}

      {state.rows.length === 0 ? (
        <p className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">
          No sections were extracted from this PDF.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7"
              data-testid="pi-inline-select-all"
              onClick={() =>
                onChangeRows((prev) =>
                  prev.map((r) => ({ ...r, selected: !r.alreadyExists })),
                )
              }
            >
              Select all
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7"
              data-testid="pi-inline-clear-all"
              onClick={() =>
                onChangeRows((prev) => prev.map((r) => ({ ...r, selected: false })))
              }
            >
              Clear
            </Button>
            <span className="text-muted-foreground" data-testid="pi-inline-selected-count">
              {selectedCount} selected — click Save below to add selected sections.
            </span>
          </div>

          <div className="space-y-2" data-testid="pi-inline-list">
            {state.rows.map((r) => {
              const tableCount = r.blocks.filter((b) => b.kind === "table").length;
              return (
                <div
                  key={`${r.index}-${r.originalTitle}`}
                  className={`min-w-0 space-y-2 overflow-hidden rounded-md border bg-background p-3 ${r.alreadyExists ? "opacity-60" : ""}`}
                  data-testid={`pi-inline-row-${r.index}`}
                >
                  <div className="flex items-center gap-2">
                    <Checkbox
                      checked={r.selected && !r.alreadyExists}
                      disabled={r.alreadyExists}
                      onCheckedChange={(v) => patch(r.index, { selected: !!v })}
                      data-testid={`pi-inline-select-${r.index}`}
                      aria-label={`Select section ${r.title}`}
                    />
                    <Input
                      className="h-7 w-16 shrink-0 px-2 font-mono text-xs"
                      value={r.code}
                      placeholder="Code"
                      disabled={r.alreadyExists}
                      aria-label={`Section code ${r.index + 1}`}
                      onChange={(e) => patch(r.index, { code: e.target.value })}
                    />
                    <Input
                      className="h-7 flex-1 text-sm font-medium"
                      value={r.title}
                      placeholder="Section title"
                      disabled={r.alreadyExists}
                      aria-label={`Section title ${r.index + 1}`}
                      onChange={(e) => patch(r.index, { title: e.target.value })}
                    />
                    {r.edited && (
                      <Badge variant="outline" className="shrink-0 border-blue-300 bg-blue-50 text-[10px] text-blue-800">
                        Edited
                      </Badge>
                    )}
                    {r.pageStart != null && r.pageEnd != null && (
                      <Badge variant="outline" className="shrink-0 text-[10px]">
                        {r.pageStart === r.pageEnd ? `p.${r.pageStart}` : `p.${r.pageStart}–${r.pageEnd}`}
                      </Badge>
                    )}
                    <span className="w-14 shrink-0 text-right text-[11px] text-muted-foreground">
                      {r.charCount.toLocaleString("en-US")} ch
                    </span>
                  </div>

                  {r.alreadyExists && (
                    <div className="text-xs text-muted-foreground" data-testid={`pi-inline-exists-${r.index}`}>
                      Already in this PI. It will not be changed.
                    </div>
                  )}

                  {r.warnings.map((w) => (
                    <div key={w} className="flex gap-1.5 text-xs text-amber-700">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}

                  {!r.alreadyExists && (
                    r.expanded ? (
                      <div className="space-y-2.5">
                        {r.blocks.map((block, blockIdx) =>
                          block.kind === "table" ? (
                            <PiTableEditor
                              key={`tbl-${blockIdx}`}
                              table={block.table}
                              onChange={(nextTable: PiStructuredTable) =>
                                patchBlock(r.index, blockIdx, { kind: "table", table: nextTable })
                              }
                              onRemoveTable={() => removeTableBlock(r.index, blockIdx)}
                            />
                          ) : (
                            <Textarea
                              key={`txt-${blockIdx}`}
                              className="min-h-[84px] resize-y text-sm"
                              aria-label={`Section ${r.index + 1} text block ${blockIdx + 1}`}
                              value={block.content}
                              onChange={(e) =>
                                patchBlock(r.index, blockIdx, { kind: "text", content: e.target.value })
                              }
                            />
                          ),
                        )}
                        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                          <button
                            type="button"
                            className="text-xs text-primary hover:underline"
                            onClick={() => patch(r.index, { expanded: false })}
                          >
                            Hide text
                          </button>
                          <span>
                            {r.edited
                              ? "Reviewer edits will be saved and audited alongside the original extraction."
                              : "Edit headings, text, or tables above before saving."}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1.5 text-xs text-muted-foreground">
                        {tableCount > 0 && (
                          <Badge variant="outline" className="text-[10px]">
                            {tableCount} extracted table{tableCount === 1 ? "" : "s"}
                          </Badge>
                        )}
                        <p className="line-clamp-2">{r.text || "(no text)"}</p>
                        <button
                          type="button"
                          className="mt-0.5 text-primary hover:underline"
                          onClick={() => patch(r.index, { expanded: true })}
                        >
                          Show and edit{tableCount > 0 ? " text & tables" : " text"}
                        </button>
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
