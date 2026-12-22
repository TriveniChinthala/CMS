import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import type { DamSearchResponse } from "@/pages/dam/types";
import { agentKeys, type AgentSessionScope } from "..";
import { PanelState } from "../PanelState";
import { useAgentVersions } from "./AgentVersions";
import { piReviewInputs, runProfile } from "./runModel";
import { studioApi, type AgentVersion } from "./studioApi";
import { useStudioRoutes } from "./studioRoutes";

interface PiSource {
  id: number;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  file_name: string | null;
}

export function RunWorkflow({ scope }: { scope: AgentSessionScope }) {
  const { agentId = "", versionId = "" } = useParams();
  const versions = useAgentVersions(scope, agentId);
  const version = versions.data?.versions.find(({ id }) => id === versionId);
  if (versions.error || versions.isPending) {
    return <PanelState error={versions.error} loading={versions.isPending} />;
  }
  const profile =
    version?.status === "published" ? runProfile(version.spec_json) : undefined;
  if (!profile || !version) {
    return (
      <p role="alert">
        This version is unavailable for PDF Reader v2 or PI Extraction v2 runs.
      </p>
    );
  }
  return (
    <RunForm
      key={version.id}
      scope={scope}
      version={version}
      profile={profile}
      agentId={agentId}
    />
  );
}

function RunForm({
  scope,
  version,
  profile,
  agentId,
}: {
  scope: AgentSessionScope;
  version: AgentVersion;
  profile: "pdf" | "pi";
  agentId: string;
}) {
  const navigate = useNavigate();
  const routes = useStudioRoutes();
  const client = useQueryClient();
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [source, setSource] = useState<{ id: number; label: string }>();
  const [taxonomy, setTaxonomy] = useState("");
  const [codes, setCodes] = useState("");
  const [error, setError] = useState<Error | null>(null);
  const intent = useRef<{ serialized: string; key: string } | null>(null);
  const inFlight = useRef(false);
  const query = useQuery({
    queryKey: [...agentKeys.scope(scope), "run-sources", profile, search, page],
    queryFn: async ({ signal }) => {
      if (profile === "pdf") {
        const params = new URLSearchParams({
          q: search,
          format: "pdf",
          page: String(page),
        });
        const data = await apiFetch<DamSearchResponse>(
          `/api/dam/assets?${params}`,
          { signal },
        );
        return {
          sources: data.assets
            .filter((asset) => asset.mime_type === "application/pdf")
            .map((asset) => ({ id: asset.id, label: asset.file_name })),
          totalPages: Math.ceil(data.total / data.page_size),
        };
      }
      const params = new URLSearchParams({
        search,
        page: String(page),
        per_page: "25",
      });
      const data = await apiFetch<
        | PiSource[]
        | { pi_documents: PiSource[]; total: number; per_page: number }
      >(`/api/admin/reference/pi-documents?${params}`, { signal });
      return {
        sources: (Array.isArray(data) ? data : data.pi_documents).flatMap(
          (pi) =>
            pi.file_name
              ? [
                  {
                    id: pi.id,
                    label: [
                      pi.brand_name,
                      pi.country_code,
                      pi.version,
                      pi.file_name,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  },
                ]
              : [],
        ),
        totalPages: Array.isArray(data)
          ? 1
          : Math.ceil(data.total / data.per_page),
      };
    },
    retry: false,
  });
  const run = useMutation({
    mutationFn: studioApi.run,
    onSuccess: ({ job }) => {
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
      navigate(routes.job(job.id));
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !source || query.error) return;
    setError(null);
    try {
      const inputs =
        profile === "pdf"
          ? { file: { asset_id: source.id } }
          : {
              file: { pi_document_id: source.id },
              ...piReviewInputs(taxonomy, codes),
            };
      const serialized = JSON.stringify(inputs);
      if (intent.current?.serialized !== serialized) {
        intent.current = { serialized, key: crypto.randomUUID() };
      }
      inFlight.current = true;
      run.mutate({
        agent_version_id: version.id,
        inputs,
        idempotency_key: intent.current.key,
      });
    } catch (error) {
      setError(error as Error);
    }
  }
  return (
    <section className="grid gap-4">
      <Link
        className="text-sm underline"
        to={routes.agent(agentId)}
      >
        Back to versions
      </Link>
      <h2 className="text-lg font-semibold">
        Run {profile === "pdf" ? "PDF Reader v2" : "PI Extraction v2"} · Version{" "}
        {version.version}
      </h2>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSource(undefined);
          setPage(1);
          setSearch(searchText.trim());
        }}
      >
        <label className="grid gap-1 text-sm">
          {profile === "pdf" ? "Search PDF assets" : "Search PI attachments"}
          <Input
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </label>
        <Button variant="outline">Search</Button>
      </form>
      <PanelState
        error={query.error}
        loading={query.isPending}
        retry={() => void query.refetch()}
      />
      {!query.error && query.data && (
        <>
          <fieldset
            className="space-y-2 rounded-lg border p-3"
            disabled={run.isPending}
          >
            <legend className="px-1 text-sm">Choose a CMS source</legend>
            {query.data.sources.length === 0 && (
              <p className="text-sm">No eligible files on this page.</p>
            )}
            {query.data.sources.map((item) => (
              <label
                key={item.id}
                className="flex items-center gap-2 break-all text-sm"
              >
                <input
                  type="radio"
                  name="agent-source"
                  checked={source?.id === item.id}
                  onChange={() => setSource(item)}
                />
                {item.label}
              </label>
            ))}
          </fieldset>
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={page <= 1 || run.isPending}
              onClick={() => {
                setSource(undefined);
                setPage(page - 1);
              }}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              disabled={page >= query.data.totalPages || run.isPending}
              onClick={() => {
                setSource(undefined);
                setPage(page + 1);
              }}
            >
              Next
            </Button>
          </div>
        </>
      )}
      <form className="grid gap-3" onSubmit={submit}>
        {profile === "pi" && (
          <>
            <label className="grid gap-1 text-sm">
              Approved PI taxonomy JSON
              <Textarea
                required
                className="font-mono"
                rows={6}
                value={taxonomy}
                disabled={run.isPending}
                onChange={(event) => setTaxonomy(event.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Required section codes, separated by commas
              <Input
                value={codes}
                disabled={run.isPending}
                onChange={(event) => setCodes(event.target.value)}
              />
            </label>
          </>
        )}
        <Button
          className="justify-self-start"
          disabled={!source || !!query.error || run.isPending}
        >
          {run.isPending ? "Submitting…" : "Submit run"}
        </Button>
        <PanelState error={error || run.error} />
      </form>
    </section>
  );
}
