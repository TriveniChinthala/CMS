import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { PanelState, JsonPreview } from "../PanelState";
import { pollInterval, terminalStatuses, type Job, type AgentCapabilities } from "../types";
import { ReviewImportPanel } from "../review/ReviewImportPanel";
import { object } from "../review/importModel";
import { piSourceTables } from "../review/piTables";
export function JobResults({
  allowImport = true,
  job,
  capabilities,
  scope,
  readable = false,
}: {
  allowImport?: boolean;
  job: Job;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  readable?: boolean;
}) {
  const q = useQuery({
    queryKey: agentKeys.resource(scope, job.id, "result"),
    queryFn: ({ signal }) => agentApi.result(job.id, signal),
    refetchInterval: pollInterval(job.status),
    retry: false,
  });
  const [downloadError, setDownloadError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setTimeout(
      () => {
        setUrl(null);
        setExpired(true);
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const result = q.error ? undefined : q.data?.result;
  const payload = object(result?.result_payload);
  const sections = Array.isArray(payload.sections) ? payload.sections.map(object) : [];
  const piPreview = typeof payload.taxonomy_id === "string" &&
    typeof payload.taxonomy_version === "string" && Array.isArray(payload.sections);
  const tables = piPreview ? piSourceTables(payload.source) : undefined;
  const extracted = Array.isArray(payload.pages) ? payload : object(payload.document ?? payload.extracted);
  const pages = readable && Array.isArray(extracted.pages) ? extracted.pages.map(object) : null;
  const drafts = readable && Array.isArray(payload.drafts) ? payload.drafts.map(object) : null;
  return (
    <div className="space-y-4">
      <PanelState
        loading={q.isLoading}
        error={q.error}
        retry={() => void q.refetch()}
      />
      {q.data && !result && <p>{terminalStatuses.has(job.status) ? "This run has no saved result." : "Results will appear when processing finishes."}</p>}
      {result && (
        <>
          {!readable && <p className="text-sm">
            Outcome: {result.outcome} | Import: {result.import_status}
          </p>}
          {piPreview ? (
            <div className="space-y-3" aria-label="PI section review">
              <p className="text-sm">Taxonomy {String(payload.taxonomy_id)} · version {String(payload.taxonomy_version)}</p>
              {sections.length === 0 && <p className="text-sm">No sections were extracted.</p>}
              {sections.map((section, index) => (
                <details className="rounded border p-3" key={index}>
                  <summary className="cursor-pointer font-medium">
                    {[section.taxonomy_code, section.title].filter((part) => typeof part === "string" && part).join(" · ") || `Section ${index + 1}`}
                  </summary>
                  <div className="mt-2 space-y-2 text-sm">
                    {typeof section.page_start === "number" && typeof section.page_end === "number" && (
                      <p>Source pages {section.page_start}–{section.page_end}</p>
                    )}
                    {section.review_required === true && <p>Reviewer attention required.</p>}
                    {typeof section.content === "string" && <p className="whitespace-pre-wrap break-words">{section.content}</p>}
                    {Array.isArray(section.source_block_ids) && Array.from(new Set(section.source_block_ids)).map((id) => {
                      const table = typeof id === "string" ? tables?.get(id) : undefined;
                      return table && (
                        <div className="max-h-64 overflow-auto rounded border" key={id}>
                          <table className="w-full border-collapse text-left text-xs">
                            <caption className="p-2 text-left">Source table on page {table.page} · {id}</caption>
                            <tbody>
                              {table.rows.map((row, rowIndex) => (
                                <tr key={rowIndex}>
                                  {row.map((cell, columnIndex) => (
                                    <td className="min-w-24 whitespace-pre-wrap break-words border p-2" key={columnIndex}>{cell}</td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    })}
                  </div>
                </details>
              ))}
              <details className="space-y-2 rounded border p-3">
                <summary className="cursor-pointer font-medium">Source and extraction diagnostics</summary>
                <JsonPreview value={{
                  source: payload.source,
                  review_policy: payload.review_policy,
                  warnings: payload.warnings,
                  validation: payload.pi_validation,
                  unassigned_block_ids: payload.unassigned_block_ids,
                }} />
              </details>
              <details className="space-y-2">
                <summary className="cursor-pointer text-sm">Raw result</summary>
                <JsonPreview value={result.result_payload} />
              </details>
            </div>
          ) : pages ? (
            <section className="space-y-2" aria-label="Extracted document">
              <h3 className="font-semibold">Extracted document</h3>
              <p className="text-sm">{pages.length} extracted {pages.length === 1 ? "page" : "pages"}{payload.truncated === true && " · Extraction was truncated"}</p>
              {Array.isArray(extracted.warnings) && extracted.warnings.map((warning, index) => {
                const item = object(warning);
                return typeof item.message === "string" && <p key={index} className="text-sm">{item.message}</p>;
              })}
              {pages.map((page, index) => (
                <details className="rounded border p-3" key={index} open={index === 0}>
                  <summary className="cursor-pointer font-medium">Page {String(page.page_number ?? index + 1)}</summary>
                  <div className="mt-2 grid gap-2 text-sm">
                    {Array.isArray(page.blocks) && page.blocks.map(object).map((block, blockIndex) =>
                      typeof block.text === "string" && block.text &&
                      <p className="whitespace-pre-wrap break-words" key={blockIndex}>{block.text}</p>)}
                  </div>
                </details>
              ))}
            </section>
          ) : drafts ? (
            <section className="space-y-2" aria-label="Proposed claim drafts">
              <h3 className="font-semibold">Proposed claim drafts</h3>
              {!drafts.length && <p className="text-sm">No claim drafts were proposed.</p>}
              {drafts.map((item, index) => {
                const draft = object(item.draft);
                return <div key={index} className="rounded border p-3 text-sm">
                  <p>{String(draft.claimText ?? draft.claim_text ?? draft.text ?? `Claim ${index + 1}`)}</p>
                  <p className="mt-1 text-muted-foreground">{String(item.import_eligibility ?? "")}</p>
                  {[item.blocking_reasons, item.pending_reasons].flatMap((reasons) => Array.isArray(reasons) ? reasons : [])
                    .filter((reason): reason is string => typeof reason === "string")
                    .map((reason, reasonIndex) => <p key={reasonIndex} className="text-muted-foreground">{reason}</p>)}
                </div>;
              })}
            </section>
          ) : result.result_payload ? (
            <JsonPreview value={result.result_payload} />
          ) : job.status === "FAILED" || job.status === "REJECTED" || job.status === "CANCELLED" ? (
            <div className="space-y-1 text-sm" role="alert">
              <p>No output was produced because the job ended with status {job.status}.</p>
              {(job.error_message || job.error_code) && (
                <p className="text-muted-foreground">{job.error_message || job.error_code}</p>
              )}
            </div>
          ) : (
            <p>
              Inline preview unavailable. Artifact-only business import requires
              a joint materialization contract.
            </p>
          )}
          {(pages || drafts) && <details className="space-y-2">
            <summary className="cursor-pointer text-sm">Raw result</summary>
            <JsonPreview value={result.result_payload} />
          </details>}
          {result.result_artifact_key && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setDownloadError(null);
                setUrl(null);
                setExpiresAt(null);
                setExpired(false);
                try {
                  const d = await agentApi.download(job.id);
                  const u = new URL(d.url, location.origin);
                  if (!["https:", "http:"].includes(u.protocol))
                    throw new Error("Unsupported download URL.");
                  if (
                    !Number.isFinite(d.expires_in) ||
                    d.expires_in <= 0 ||
                    d.expires_in > 86400
                  )
                    throw new Error("Invalid artifact expiry.");
                  setExpiresAt(Date.now() + d.expires_in * 1000);
                  setUrl(u.href);
                } catch (e) {
                  setDownloadError(e as Error);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Authorize artifact download
            </Button>
          )}
          {url && (
            <a
              className="block underline"
              target="_blank"
              rel="noopener noreferrer"
              href={url}
            >
              Download authorized artifact (link expires in 5 minutes)
            </a>
          )}
          {expired && (
            <p role="status">
              Artifact link expired. Authorize a new download.
            </p>
          )}
          <PanelState error={downloadError} />
          {(!readable || !pages) && <ReviewImportPanel
            readOnly={!allowImport}
            scope={scope}
            key={result.id}
            job={job}
            result={result}
            capabilities={capabilities}
          />}
        </>
      )}
    </div>
  );
}
