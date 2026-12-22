import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { AlertTriangle, Download, ExternalLink, Loader2, Palette } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { useCanvaStatus } from "./CanvaConnectionCard";

/**
 * Document &rsaquo; Canva — Roadmap #50.
 *
 * Two actions, and one honest explanation of what each can and cannot do:
 *
 *   Open in Canva  Creates a design in the user's own Canva account, seeded
 *                  from this document through a Canva Brand Template's autofill
 *                  fields. Canva's design-creation API accepts no text, so
 *                  without a Brand Template the design is genuinely empty and
 *                  this card says so rather than implying otherwise.
 *
 *   Save to CMS    Exports the design and attaches the file to this document
 *                  through the same upload path as any other file. Canva
 *                  publishes no "design finished" webhook, so this is a button
 *                  the user presses when they are done — the CMS cannot know on
 *                  its own, and pretending otherwise would be a lie about when
 *                  approved content was captured.
 */

interface BrandTemplate {
  id: string;
  title?: string;
  view_url?: string;
}

interface DesignRow {
  id: number;
  canva_design_id: string;
  brand_template_id: string | null;
  autofill_job_id: string | null;
  edit_url: string;
  view_url: string | null;
  title: string | null;
  status: "pending" | "ready" | "failed";
  error: string | null;
  last_saved_at: string | null;
  created_at: string;
}

interface FieldFill {
  key: string;
  type: string;
  source: string;
}

interface OpenResult {
  status: "pending" | "ready" | "failed";
  job_id?: string;
  design_id: string | null;
  edit_url: string | null;
  seeded: boolean;
  note?: string;
  filled: FieldFill[];
  unmatched: { key: string; type: string; reason: string }[];
}

const EXPORT_FORMATS = ["pdf", "png", "jpg", "pptx"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function DocumentCanvaCard({
  documentId,
  disabledReason,
}: {
  readonly documentId: number;
  /** e.g. a legal hold — mirrors how the other document actions are gated. */
  readonly disabledReason?: string | null;
}) {
  const qc = useQueryClient();
  const { data: status, isLoading: statusLoading } = useCanvaStatus();
  const connected = Boolean(status?.tenant.ready && status.connection.connected);

  const { data: designs } = useQuery<{ designs: DesignRow[] }>({
    queryKey: ["canva-designs", documentId],
    queryFn: () => apiFetch<{ designs: DesignRow[] }>(`/api/documents/${documentId}/canva/designs`),
    enabled: connected,
  });

  const { data: templates } = useQuery<{ items: BrandTemplate[] }>({
    queryKey: ["canva-brand-templates"],
    queryFn: () => apiFetch<{ items: BrandTemplate[] }>("/api/canva/brand-templates"),
    enabled: connected,
    // A user on a Canva plan without brand templates gets an empty list rather
    // than an error banner — an empty design is still a usable outcome.
    retry: false,
  });

  const [templateId, setTemplateId] = useState<string>("");
  const [format, setFormat] = useState<ExportFormat>("pdf");
  const [busy, setBusy] = useState<null | "open" | "save">(null);
  const [lastOpen, setLastOpen] = useState<OpenResult | null>(null);

  const ready = designs?.designs.find((d) => d.status === "ready") ?? null;

  async function openInCanva(): Promise<void> {
    setBusy("open");
    setLastOpen(null);
    try {
      let result = await apiPost<OpenResult>(`/api/documents/${documentId}/canva/open`, {
        ...(templateId ? { brand_template_id: templateId } : {}),
      });

      // Canva's autofill is an async job with no completion callback, so poll.
      const jobId = result.job_id;
      if (result.status === "pending" && jobId) {
        result = await pollUntilDone(
          () =>
            apiFetch<OpenResult>(
              `/api/documents/${documentId}/canva/open/${encodeURIComponent(jobId)}`,
            ),
          (r) => r.status !== "pending",
        );
      }

      setLastOpen(result);
      void qc.invalidateQueries({ queryKey: ["canva-designs", documentId] });

      if (result.status === "ready" && result.edit_url) {
        window.open(result.edit_url, "_blank", "noopener,noreferrer");
      } else if (result.status === "failed") {
        toast({
          title: "Canva could not build the design",
          description: "See the details on the document's Canva panel.",
          variant: "destructive",
        });
      }
    } catch (e) {
      reportCanvaError(e);
    } finally {
      setBusy(null);
    }
  }

  async function saveToCms(): Promise<void> {
    if (!ready) return;
    setBusy("save");
    try {
      const started = await apiPost<{ job_id: string }>(
        `/api/documents/${documentId}/canva/save`,
        { design_id: ready.canva_design_id, format },
      );
      const done = await pollUntilDone(
        () =>
          apiFetch<{ status: string; note?: string }>(
            `/api/documents/${documentId}/canva/save/${encodeURIComponent(started.job_id)}` +
              `?format=${format}&design_id=${encodeURIComponent(ready.canva_design_id)}`,
          ),
        (r) => r.status !== "in_progress",
      );
      toast({
        title: "Saved to CMS",
        description: done.note ?? "The Canva design was attached to this document.",
      });
      void qc.invalidateQueries({ queryKey: ["canva-designs", documentId] });
      void qc.invalidateQueries({ queryKey: ["document-assets", documentId] });
    } catch (e) {
      reportCanvaError(e);
    } finally {
      setBusy(null);
    }
  }

  if (statusLoading) return null;

  // Nothing to show when the organisation has no Canva app — the feature is
  // absent rather than broken.
  if (!status?.tenant.ready) return null;

  return (
    <Card className="space-y-4 p-5" data-testid="card-document-canva">
      <div className="flex items-start justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Palette className="h-4 w-4 text-primary" /> Canva
        </h2>
        {ready && (
          <Badge variant="secondary" data-testid="badge-canva-design-ready">
            Design linked
          </Badge>
        )}
      </div>

      {!status.connection.connected ? (
        <div className="space-y-2 text-sm">
          <p className="text-muted-foreground">
            Connect your Canva account to open this document in Canva.
          </p>
          <Button asChild size="sm" variant="outline" className="gap-1.5" data-testid="link-canva-connect-from-doc">
            <Link to="/app/profile">
              <ExternalLink className="h-3.5 w-3.5" /> Connect Canva
            </Link>
          </Button>
        </div>
      ) : (
        <>
          {templates && templates.items.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="canva-template">
                Brand template
              </label>
              <Select value={templateId} onValueChange={setTemplateId}>
                <SelectTrigger id="canva-template" data-testid="select-canva-template">
                  <SelectValue placeholder="Organisation default" />
                </SelectTrigger>
                <SelectContent>
                  {templates.items.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.title ?? t.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              data-testid="button-open-in-canva"
              disabled={busy !== null || Boolean(disabledReason)}
              title={disabledReason ?? undefined}
              onClick={() => void openInCanva()}
            >
              {busy === "open" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ExternalLink className="h-3.5 w-3.5" />
              )}
              Open in Canva
            </Button>

            {ready && (
              <>
                <Select value={format} onValueChange={(v) => setFormat(v as ExportFormat)}>
                  <SelectTrigger className="h-8 w-24" data-testid="select-canva-format">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EXPORT_FORMATS.map((f) => (
                      <SelectItem key={f} value={f}>
                        {f.toUpperCase()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-1.5"
                  data-testid="button-canva-save-to-cms"
                  disabled={busy !== null || Boolean(disabledReason)}
                  title={disabledReason ?? undefined}
                  onClick={() => void saveToCms()}
                >
                  {busy === "save" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  Save to CMS
                </Button>
                <Button asChild size="sm" variant="ghost" className="gap-1.5">
                  <a href={ready.edit_url} target="_blank" rel="noreferrer noopener">
                    Reopen design
                  </a>
                </Button>
              </>
            )}
          </div>

          {lastOpen && <SeedReport result={lastOpen} />}

          {ready?.last_saved_at && (
            <p className="text-xs text-muted-foreground">
              Last saved back to the CMS: {ready.last_saved_at}
            </p>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * What was actually carried into the design, and what was not.
 *
 * This is deliberately prominent. In an MLR context a designer must know which
 * template fields still hold placeholder copy, because everything in the final
 * artifact is what gets reviewed and approved.
 */
function SeedReport({ result }: { readonly result: OpenResult }) {
  return (
    <div className="space-y-2 rounded-md border p-3 text-xs" data-testid="canva-seed-report">
      {result.note && (
        <p className="flex gap-2 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{result.note}</span>
        </p>
      )}
      {result.filled.length > 0 && (
        <div>
          <p className="font-medium">Filled from this document</p>
          <ul className="mt-1 space-y-0.5 text-muted-foreground">
            {result.filled.map((f) => (
              <li key={f.key}>
                <code className="rounded bg-muted px-1">{f.key}</code> — {f.source}
              </li>
            ))}
          </ul>
        </div>
      )}
      {result.unmatched.length > 0 && (
        <div>
          <p className="font-medium">Left empty — fill these in Canva</p>
          <ul className="mt-1 space-y-0.5 text-muted-foreground">
            {result.unmatched.map((u) => (
              <li key={u.key}>
                <code className="rounded bg-muted px-1">{u.key}</code> — {u.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Poll a Canva async job. Bounded, with a widening interval: Canva rate-limits
 * job reads per user, and a tight loop would spend that budget on one document.
 */
async function pollUntilDone<T>(
  fetcher: () => Promise<T>,
  done: (r: T) => boolean,
  opts: { attempts?: number; startMs?: number; maxMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 30;
  let delay = opts.startMs ?? 800;
  const maxMs = opts.maxMs ?? 4000;

  let last = await fetcher();
  for (let i = 0; i < attempts && !done(last); i += 1) {
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(Math.round(delay * 1.4), maxMs);
    last = await fetcher();
  }
  return last;
}

function reportCanvaError(e: unknown): void {
  const err = e as Error & { code?: string; payload?: { canva_code?: string; detail?: string } };
  const canvaCode = err.payload?.canva_code;

  let description = err.message;
  if (err.code === "canva_not_connected") {
    description = "Connect your Canva account from your profile first.";
  } else if (err.code === "canva_not_configured") {
    description = "Canva is not configured for this organisation.";
  } else if (err.code === "one_asset_limit") {
    description =
      "This document already has a file attached. Remove it before saving a Canva design back — this CMS keeps one file per document.";
  } else if (canvaCode === "approval_required") {
    description = "Canva is holding this design for approval in Canva itself, so it cannot be exported yet.";
  } else if (canvaCode === "license_required") {
    description = "The design uses premium Canva elements that have not been licensed.";
  }

  toast({ title: "Canva", description, variant: "destructive" });
}
