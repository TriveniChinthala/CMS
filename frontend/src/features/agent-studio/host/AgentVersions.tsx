import { useCallback, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { agentKeys, type AgentCapabilities, type AgentSessionScope } from "..";
import { DesignerPanel } from "../designer";
import { draftFrom, editableSpec, type DesignerDraft, type DesignerValidation } from "../designer/designerModel";
import { templatesApi } from "../designer/designerApi";
import { PanelState } from "../PanelState";
import { runProfile } from "./runModel";
import { studioApi, type Agent, type AgentVersion } from "./studioApi";
import { useStudioRoutes } from "./studioRoutes";
const agentsKey = (scope: AgentSessionScope) =>
  [...agentKeys.scope(scope), "agents"] as const;
const agentKey = (scope: AgentSessionScope, id: string) =>
  [...agentsKey(scope), id] as const;
const versionsKey = (scope: AgentSessionScope, id: string) =>
  [...agentKey(scope, id), "versions"] as const;

export function useAgentVersions(scope: AgentSessionScope, id: string) {
  return useQuery({
    queryKey: versionsKey(scope, id),
    queryFn: ({ signal }) => studioApi.versions(id, signal),
    enabled: Boolean(id),
    retry: false,
  });
}

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

function useFeatureMap(scope: AgentSessionScope) {
  const q = useQuery({
    queryKey: [...agentKeys.scope(scope), "features"],
    queryFn: ({ signal }) => studioApi.features(signal),
    retry: false,
  });
  return q.data?.features ?? [];
}

export function AgentList({
  scope,
  manage,
}: {
  scope: AgentSessionScope;
  manage: boolean;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const routes = useStudioRoutes();
  const [params] = useSearchParams();
  const addPin = params.get("add") ?? "";
  const [offset, setOffset] = useState(0);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [template, setTemplate] = useState("");
  const templates = useQuery({
    queryKey: ["agent-studio", "templates"],
    queryFn: ({ signal }) => templatesApi.list(signal),
    enabled: creating && !addPin,
    retry: false,
  });
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState("");
  const features = useFeatureMap(scope);
  const query = useQuery({
    queryKey: [...agentsKey(scope), { offset, search: applied }],
    queryFn: ({ signal }) => studioApi.agents(offset, signal, applied),
    retry: false,
  });
  const create = useMutation({
    mutationFn: () =>
      studioApi.createAgent({ name: name.trim(), description: description.trim() || undefined }),
    onSuccess: ({ agent }) => {
      void client.invalidateQueries({ queryKey: agentsKey(scope) });
      const suffix = addPin ? "?add=" + encodeURIComponent(addPin) :
        template ? "?template=" + encodeURIComponent(template) : "";
      navigate(routes.version(agent.id, "new") + suffix);
    },
  });
  return (
    <section className="grid gap-4">
      <h2 className="text-lg font-semibold">Agents</h2>
      {addPin && (
        <p role="status" className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
          Choose or create an agent to start a new draft with the selected tool.
        </p>
      )}
      <form
        role="search"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setOffset(0);
          setApplied(search.trim());
        }}
      >
        <label className="grid gap-1 text-sm">
          Search agents
          <Input
            type="search"
            maxLength={120}
            placeholder="Agent name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <Button type="submit" variant="outline">
          Search
        </Button>
      </form>
      {manage && <Button className="justify-self-start" onClick={() => { create.reset(); setCreating(true); }}>New agent</Button>}
      {manage && <Dialog open={creating} onOpenChange={(open) => !create.isPending && setCreating(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create agent</DialogTitle>
            <DialogDescription>Choose a starting point for the first workflow draft.</DialogDescription>
          </DialogHeader>
        <form
          aria-label="Create agent"
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!create.isPending && name.trim())
              create.mutate();
          }}
        >
          <label className="grid gap-1 text-sm">
            Agent name
            <Input
              required
              maxLength={200}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            Description (optional)
            <Textarea maxLength={2000} value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
          {!addPin && <label className="grid gap-1 text-sm">
            Starting workflow
            <select className="min-h-9 rounded-md border bg-background px-2" value={template} onChange={(event) => setTemplate(event.target.value)}>
              <option value="">Blank workflow</option>
              {templates.data?.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.label}{!item.available ? " (restricted)" : ""}</option>)}
            </select>
          </label>}
          <PanelState error={create.error || templates.error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={create.isPending} onClick={() => setCreating(false)}>Cancel</Button>
            <Button disabled={create.isPending || !name.trim()}>Create agent</Button>
          </DialogFooter>
        </form>
        </DialogContent>
      </Dialog>}
      <PanelState
        loading={query.isPending}
        error={query.error}
        retry={() => void query.refetch()}
      />
      {!query.error && query.data && (
        <>
          {query.data.agents.length === 0 && <p>No agents on this page.</p>}
          {query.data.agents.length > 0 && (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm" aria-label="Agents">
                <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="p-2.5 font-medium">Agent</th>
                    <th className="p-2.5 font-medium">Status</th>
                    <th className="p-2.5 font-medium">Versions</th>
                    <th className="p-2.5 font-medium">Mapped to</th>
                    <th className="p-2.5 font-medium">Last run</th>
                    <th className="p-2.5 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {query.data.agents.map((agent) => {
                    const mapped = features.filter((f) => f.binding?.agent_id === agent.id);
                    return (
                      <tr key={agent.id}>
                        <td className="p-2.5">
                          <Link className="font-medium underline" to={routes.agent(agent.id) + (addPin ? "?add=" + encodeURIComponent(addPin) : "")}>
                            {agent.name}
                          </Link>
                          {agent.description && <div className="line-clamp-1 text-xs text-muted-foreground">{agent.description}</div>}
                        </td>
                        <td className="p-2.5">{agent.status}</td>
                        <td className="p-2.5 text-xs">
                          {agent.latest_version ? "latest v" + agent.latest_version : "none"}
                          {agent.published_version ? " · published v" + agent.published_version : " · not published"}
                        </td>
                        <td className="p-2.5 text-xs">
                          {mapped.length ? mapped.map((f) => f.label + " (v" + f.binding!.agent_version + ")").join(", ") : "—"}
                        </td>
                        <td className="p-2.5 text-xs">
                          {agent.last_job_at ? (
                            <>
                              {fmt(agent.last_job_at)}
                              <div className="text-muted-foreground">
                                {agent.last_job_status}
                                {agent.last_job_trigger === "test" ? " · test run" : agent.last_job_trigger ? " · " + agent.last_job_trigger : ""}
                              </div>
                            </>
                          ) : (
                            "Never run"
                          )}
                        </td>
                        <td className="p-2.5 text-right">
                          <Button asChild size="sm" variant="outline">
                            <Link to={routes.agent(agent.id) + (addPin ? "?add=" + encodeURIComponent(addPin) : "")}>Open</Link>
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={offset === 0}
              onClick={() => setOffset(offset - 50)}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              disabled={query.data.agents.length < 50}
              onClick={() => setOffset(offset + 50)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </section>
  );
}


/** Choose how a new draft starts: blank, a copy of an existing version, or a template. */
function NewDraftChooser({
  agent,
  versions,
  addPin,
  onClose,
}: {
  agent: Agent;
  versions: AgentVersion[];
  addPin: string;
  onClose: () => void;
}) {
  const routes = useStudioRoutes();
  const navigate = useNavigate();
  const [source, setSource] = useState<"blank" | "copy" | "template">("blank");
  const templates = useQuery({
    queryKey: ["agent-studio", "templates"],
    queryFn: ({ signal }) => templatesApi.list(signal),
    enabled: source === "template",
    retry: false,
  });
  const [from, setFrom] = useState(versions[0]?.id ?? "");
  const [template, setTemplate] = useState("");
  const chosen = templates.data?.find((t) => t.id === template);
  const base = routes.version(agent.id, "new");
  const target =
    source === "copy"
      ? base + "?from=" + encodeURIComponent(from)
      : source === "template"
        ? base + "?template=" + encodeURIComponent(template)
        : base + (addPin ? "?add=" + encodeURIComponent(addPin) : "");
  const ready = source === "blank" || (source === "copy" && !!from) || (source === "template" && !!chosen?.available);
  return (
    <section aria-label="New draft" className="grid gap-3 rounded-lg border p-4">
      <h3 className="font-semibold">Start a new draft</h3>
      <div role="radiogroup" aria-label="Draft source" className="grid gap-2 sm:grid-cols-3">
        {(
          [
            ["blank", "Blank workflow", "Start with no steps and build it visually."],
            ["copy", "Copy of an existing version", versions.length ? "Edit a copy; the original stays unchanged." : "No saved versions yet."],
            ["template", "Canonical template", "Start from a reviewed workflow for a CMS feature."],
          ] as const
        ).map(([value, label, hint]) => (
          <label key={value} className={"grid cursor-pointer gap-1 rounded-md border p-3 text-sm " + (source === value ? "border-primary ring-1 ring-primary/30" : "")}>
            <span className="flex items-center gap-2 font-medium">
              <input
                type="radio"
                name="draft-source"
                value={value}
                checked={source === value}
                disabled={value === "copy" && !versions.length}
                onChange={() => setSource(value)}
              />
              {label}
            </span>
            <span className="text-xs text-muted-foreground">{hint}</span>
          </label>
        ))}
      </div>
      {source === "copy" && (
        <label className="grid gap-1 text-sm">
          Version to copy
          <select className="min-h-9 rounded-md border bg-background px-2" value={from} onChange={(e) => setFrom(e.target.value)}>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                Version {v.version} · {v.status}
              </option>
            ))}
          </select>
        </label>
      )}
      {source === "template" && (
        <div className="grid gap-2">
          <PanelState loading={templates.isPending} error={templates.error} />
          {templates.data?.map((t) => (
            <label key={t.id} className={"grid gap-1 rounded-md border p-3 text-sm " + (t.available ? "cursor-pointer" : "opacity-75")}>
              <span className="flex items-center gap-2 font-medium">
                <input type="radio" name="draft-template" value={t.id} checked={template === t.id} disabled={!t.available} onChange={() => setTemplate(t.id)} />
                {t.label}
                {t.feature && <span className="text-xs font-normal text-muted-foreground">· {t.feature}</span>}
              </span>
              <span className="text-xs text-muted-foreground">{t.description}</span>
              <span className="font-mono text-[11px] text-muted-foreground">{t.tools.join(" → ")}</span>
              {!t.available && t.restriction_reasons.map((r) => (
                <span key={r} className="text-xs text-destructive">{r}</span>
              ))}
            </label>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Button disabled={!ready} onClick={() => navigate(target)}>
          Open in Designer
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

export function AgentVersions({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const { agentId = "" } = useParams();
  const client = useQueryClient();
  const [params] = useSearchParams();
  const addPin = params.get("add") ?? "";
  const [choosing, setChoosing] = useState(Boolean(addPin));
  const [deletingVersion, setDeletingVersion] = useState<AgentVersion | null>(null);
  const detail = useQuery({
    queryKey: agentKey(scope, agentId),
    queryFn: ({ signal }) => studioApi.agent(agentId, signal),
    retry: false,
  });
  const versions = useAgentVersions(scope, agentId);
  const features = useFeatureMap(scope);
  const routes = useStudioRoutes();
  const deleteVersion = useMutation({
    mutationFn: (version: AgentVersion) => studioApi.deleteVersion(agentId, version.id),
    onSuccess: (_result, version) => {
      setDeletingVersion(null);
      client.setQueryData<{ versions: AgentVersion[] }>(
        versionsKey(scope, agentId),
        (previous) => ({
          versions: (previous?.versions ?? []).filter((v) => v.id !== version.id),
        }),
      );
      void client.invalidateQueries({ queryKey: agentsKey(scope) });
      void client.invalidateQueries({ queryKey: [...agentKeys.scope(scope), "features"] });
    },
  });
  const agent = detail.error ? undefined : detail.data?.agent;
  return (
    <section className="grid gap-4">
      <Link className="text-sm underline" to={routes.agents}>
        All agents
      </Link>
      <PanelState
        loading={detail.isPending || versions.isPending}
        error={detail.error || versions.error}
      />
      {agent && (
        <>
          <h2 className="text-lg font-semibold">{agent.name}</h2>
          <p className="text-sm text-muted-foreground">
            {agent.status}
          </p>
          {capabilities.manage && (
            <AgentMetadata key={agent.id} agent={agent} scope={scope} />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">Version history</h3>
            {capabilities.manage && agent.status === "active" && !choosing && (
              <Button onClick={() => setChoosing(true)}>New draft</Button>
            )}
          </div>
          {choosing && capabilities.manage && agent.status === "active" && (
            <NewDraftChooser agent={agent} versions={versions.data?.versions ?? []} addPin={addPin} onClose={() => setChoosing(false)} />
          )}
          {versions.data?.versions.length === 0 && (
            <p>No saved versions yet.</p>
          )}
          {!versions.error && !!versions.data?.versions.length && (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm" aria-label="Versions">
                <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="p-2.5 font-medium">Version</th>
                    <th className="p-2.5 font-medium">Status</th>
                    <th className="p-2.5 font-medium">Created</th>
                    <th className="p-2.5 font-medium">Published</th>
                    <th className="p-2.5 font-medium">Mapped to</th>
                    <th className="p-2.5 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {versions.data.versions.map((version) => {
                    const mapped = features.filter((f) => f.binding?.agent_version_id === version.id);
                    return (
                      <tr key={version.id} data-version={version.version}>
                        <td className="p-2.5">
                          <Link className="font-medium underline" to={routes.version(agent.id, version.id)}>
                            Version {version.version}
                          </Link>
                          <div className="font-mono text-[11px] text-muted-foreground" title={version.spec_sha256}>
                            {version.spec_sha256.slice(0, 12)}
                          </div>
                        </td>
                        <td className="p-2.5">
                          {version.status}
                          {version.status !== "draft" && <span className="ml-1 text-xs text-muted-foreground">(read only)</span>}
                        </td>
                        <td className="p-2.5 text-xs">{fmt(version.created_at)}</td>
                        <td className="p-2.5 text-xs">{fmt(version.published_at)}</td>
                        <td className="p-2.5 text-xs">{mapped.map((f) => f.label).join(", ") || "—"}</td>
                        <td className="p-2.5">
                          <div className="flex flex-wrap justify-end gap-2">
                            <Button asChild size="sm" variant="outline">
                              <Link to={routes.version(agent.id, version.id)}>{version.status === "draft" && capabilities.manage ? "Edit" : "View"}</Link>
                            </Button>
                            {capabilities.manage && agent.status === "active" && (
                              <Button asChild size="sm" variant="outline">
                                <Link to={routes.version(agent.id, "new") + "?from=" + encodeURIComponent(version.id)}>Copy to new draft</Link>
                              </Button>
                            )}
                            {capabilities.run &&
                              routes.run &&
                              agent.status === "active" &&
                              version.status === "published" &&
                              (routes.runsAnyVersion || runProfile(version.spec_json)) && (
                                <Button asChild size="sm">
                                  <Link to={routes.run(agent.id, version.id)}>
                                    {routes.runsAnyVersion ? "Test this version" : "Run workflow"}
                                  </Link>
                                </Button>
                              )}
                            {capabilities.manage && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                disabled={mapped.length > 0 || deleteVersion.isPending}
                                title={
                                  mapped.length > 0
                                    ? `Mapped to ${mapped.map((f) => f.label).join(", ")}. Remap or disable the mapping in Integration before deleting.`
                                    : version.status === "draft"
                                      ? `Delete draft version ${version.version}`
                                      : `Delete version ${version.version} from version history`
                                }
                                onClick={() => {
                                  deleteVersion.reset();
                                  setDeletingVersion(version);
                                }}
                              >
                                Delete
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <AlertDialog
            open={Boolean(deletingVersion)}
            onOpenChange={(open) => {
              if (!open && !deleteVersion.isPending) {
                deleteVersion.reset();
                setDeletingVersion(null);
              }
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Delete Version {deletingVersion?.version}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {deletingVersion?.status === "draft"
                    ? "This permanently deletes this draft version. This cannot be undone."
                    : "This removes this published version from version history so it can no longer be run or mapped. Historical execution and audit records remain preserved."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              {deleteVersion.error && <PanelState error={deleteVersion.error} />}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deleteVersion.isPending}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  disabled={deleteVersion.isPending || !deletingVersion}
                  onClick={(event) => {
                    event.preventDefault();
                    if (deletingVersion && !deleteVersion.isPending) {
                      deleteVersion.mutate(deletingVersion);
                    }
                  }}
                >
                  {deleteVersion.isPending ? "Deleting…" : "Delete"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </section>
  );
}

function AgentMetadata({
  agent,
  scope,
}: {
  agent: Agent;
  scope: AgentSessionScope;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description ?? "");
  const update = useMutation({
    mutationFn: () =>
      studioApi.updateAgent(agent.id, { name: name.trim(), description }),
    onSuccess: () => client.invalidateQueries({ queryKey: agentsKey(scope) }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!update.isPending && name.trim()) update.mutate();
  }
  return (
    <form className="grid gap-3 rounded-lg border p-4" onSubmit={submit}>
      <label className="grid gap-1 text-sm">
        Display name
        <Input
          required
          value={name}
          maxLength={200}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="grid gap-1 text-sm">
        Description
        <Textarea
          value={description}
          maxLength={2000}
          onChange={(event) => setDescription(event.target.value)}
        />
      </label>
      <Button
        className="justify-self-start"
        disabled={
          update.isPending ||
          (name === agent.name && description === (agent.description ?? ""))
        }
      >
        Save agent details
      </Button>
      <PanelState error={update.error} />
    </form>
  );
}

export function VersionEditor({
  scope,
  manage,
  canRun = false,
  allowGeneration = false,
}: {
  scope: AgentSessionScope;
  manage: boolean;
  canRun?: boolean;
  /** AI Designer generation (the Playground); drafts are never auto-published. */
  allowGeneration?: boolean;
}) {
  const { agentId = "", versionId = "" } = useParams();
  const detail = useQuery({
    queryKey: agentKey(scope, agentId),
    queryFn: ({ signal }) => studioApi.agent(agentId, signal),
    retry: false,
  });
  const versions = useAgentVersions(scope, agentId);
  const [params] = useSearchParams();
  const isNew = versionId === "new";
  const fromId = isNew ? params.get("from") ?? "" : "";
  const templateId = isNew ? params.get("template") ?? "" : "";
  const addPin = isNew ? params.get("add") ?? "" : "";
  const templates = useQuery({
    queryKey: ["agent-studio", "templates"],
    queryFn: ({ signal }) => templatesApi.list(signal),
    enabled: Boolean(templateId),
    retry: false,
  });
  const saved = versions.data?.versions.find(({ id }) => id === versionId);
  if (
    detail.error ||
    versions.error ||
    templates.error ||
    detail.isPending ||
    versions.isPending ||
    (templateId && templates.isPending)
  ) {
    return (
      <PanelState
        loading={!detail.error && !versions.error && !templates.error}
        error={detail.error || versions.error || templates.error}
      />
    );
  }
  if (isNew ? !manage || detail.data.agent.status !== "active" : !saved) {
    return <p role="alert">This agent version is unavailable.</p>;
  }
  let startingDraft: DesignerDraft | undefined;
  let startingLabel = "";
  if (isNew && fromId) {
    const source = versions.data.versions.find(({ id }) => id === fromId);
    if (!source || !editableSpec(source.spec_json))
      return <p role="alert">The version to copy is unavailable.</p>;
    startingDraft = { spec_json: { ...source.spec_json, agent: detail.data.agent.slug }, yaml_spec: source.yaml_spec };
    startingLabel = "Copy of version " + source.version + ". Version " + source.version + " is not changed.";
  } else if (isNew && templateId) {
    const template = templates.data?.find(({ id }) => id === templateId);
    if (!template || !template.available || !editableSpec(template.spec_json))
      return (
        <p role="alert">
          This template is unavailable.{" "}
          {template?.restriction_reasons.join(" ")}
        </p>
      );
    startingDraft = draftFrom({ ...template.spec_json, agent: detail.data.agent.slug });
    startingLabel = "Started from the template “" + template.label + "”.";
  } else if (isNew) {
    startingLabel = "Blank workflow.";
  }
  return (
    <VersionForm
      key={`${agentId}:${versionId}:${fromId}:${templateId}`}
      scope={scope}
      agent={detail.data.agent}
      saved={saved}
      manage={manage}
      canRun={canRun}
      allowGeneration={allowGeneration}
      startingDraft={startingDraft}
      startingLabel={startingLabel}
      addToolPin={addPin}
    />
  );
}

function VersionForm({
  scope,
  agent,
  saved,
  manage,
  canRun,
  allowGeneration,
  startingDraft,
  startingLabel,
  addToolPin,
}: {
  scope: AgentSessionScope;
  agent: Agent;
  saved?: AgentVersion;
  manage: boolean;
  canRun: boolean;
  allowGeneration: boolean;
  startingDraft?: DesignerDraft;
  startingLabel?: string;
  addToolPin?: string;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const routes = useStudioRoutes();
  const [current, setCurrent] = useState(saved);
  const savedSpec = current && editableSpec(current.spec_json) ? current.spec_json : undefined;
  const featureKey = savedSpec?.trigger.feature;
  const publishedVersion = current?.status === "published" ? current : undefined;
  const compatibility = useQuery({
    queryKey: [...agentKeys.scope(scope), "compatibility", featureKey, publishedVersion?.id],
    queryFn: ({ signal }) => studioApi.compatibility(featureKey!, publishedVersion!.id, signal),
    enabled: !!publishedVersion && (featureKey === "pi_extraction" || featureKey === "harvest_claims"),
    retry: false,
  });
  const [dirty, setDirty] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const allowSaveRedirect = useRef(false);
  const [blockingPublish, setBlockingPublish] = useState("");
  const onValidation = useCallback((v: DesignerValidation | undefined) => {
    if (!v) return;
    const blocking = (v.issues ?? []).filter((i) => i.severity === "error" && (i.code === "model_alias_unavailable" || i.code === "prompt_unavailable"));
    setBlockingPublish(blocking.map((i) => i.message).join(" "));
  }, []);
  const editable =
    manage &&
    agent.status === "active" &&
    (!current || current.status === "draft");

  const publish = useMutation({
    mutationFn: async (version: AgentVersion) => {
      await assertCurrentDraft(version);
      return studioApi.publish(agent.id, version.id);
    },
    onSuccess: ({ version }) => applyServerVersion(version),
  });
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !allowSaveRedirect.current &&
      (dirty || saving || publish.isPending) &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search),
  );

  async function assertCurrentDraft(version: AgentVersion) {
    const latest = (await studioApi.versions(agent.id)).versions.find(
      ({ id }) => id === version.id,
    );
    if (
      latest?.status !== "draft" ||
      latest.spec_sha256 !== version.spec_sha256
    ) {
      throw new Error(
        "This draft changed on the server. Reload it before saving or publishing.",
      );
    }
  }

  function applyServerVersion(version: AgentVersion) {
    setCurrent(version);
    setDirty(false);
    client.setQueryData<{ versions: AgentVersion[] }>(
      versionsKey(scope, agent.id),
      (previous) => ({
        versions: [
          version,
          ...(previous?.versions ?? []).filter(({ id }) => id !== version.id),
        ],
      }),
    );
    void client.invalidateQueries({ queryKey: agentKey(scope, agent.id) });
  }

  const initialDraft =
    current && editableSpec(current.spec_json)
      ? { spec_json: current.spec_json, yaml_spec: current.yaml_spec }
      : undefined;
  if (current && !initialDraft) {
    return (
      <p role="alert">
        This saved workflow format cannot be opened in the Designer.
      </p>
    );
  }

  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link className="text-sm underline" to={routes.agent(agent.id)}>
          {agent.name} versions
        </Link>
        {editable && current && (
          <Button
            disabled={dirty || saving || publish.isPending || !!blockingPublish}
            onClick={() => setConfirm(true)}
          >
            Publish saved version
          </Button>
        )}
        {publishedVersion && <div className="flex flex-wrap gap-2">
          {canRun && routes.run && (routes.runsAnyVersion || runProfile(savedSpec)) &&
            <Button asChild><Link to={routes.run(agent.id, publishedVersion.id)}>{routes.runsAnyVersion ? "Test" : "Run workflow"}</Link></Button>}
          {manage && agent.status === "active" && <Button asChild variant="outline">
            <Link to={routes.version(agent.id, "new") + "?from=" + encodeURIComponent(publishedVersion.id)}>Create New Draft</Link>
          </Button>}
          {manage && routes.integration && (featureKey === "pi_extraction" || featureKey === "harvest_claims") && <Button asChild variant="outline">
            <Link to={routes.integration + "?version=" + encodeURIComponent(publishedVersion.id)}>Integration</Link>
          </Button>}
        </div>}
      </div>
      {current && (
        <p className="break-all text-sm text-muted-foreground">
          Version {current.version} · {current.status}
        </p>
      )}
      {!current && startingLabel && (
        <p role="status" className="text-sm text-muted-foreground">
          New draft · {startingLabel} Nothing is saved until you choose Save draft.
        </p>
      )}
      {current?.status === "draft" && editable && (
        <p className="text-xs text-muted-foreground">
          Save the draft, then choose Publish saved version. Published versions cannot be edited; to change one, copy it to a new draft.
        </p>
      )}
      {compatibility.data?.result_mode && <p className="text-sm font-medium">
        {compatibility.data.result_mode === "review_only"
          ? "Review only · Extracted sections are available for review."
          : "Import-capable · Eligible results require review and confirmation before import."}
      </p>}
      {compatibility.data?.compatible === false && <p className="text-sm text-muted-foreground">This version cannot be mapped to the selected business feature.</p>}
      <PanelState error={publish.error} />
      {blockingPublish && editable && current && (
        <p role="alert" className="text-sm text-amber-700">
          Publishing is blocked: {blockingPublish}
        </p>
      )}
      <DesignerPanel
        key={`${current?.spec_sha256 ?? "new"}:${current?.status ?? "draft"}`}
        initialDraft={initialDraft}
        startingDraft={current ? undefined : startingDraft}
        addToolPin={current ? undefined : addToolPin}
        onValidation={onValidation}
        draftAgent={agent.slug}
        readOnly={!editable}
        allowValidation={manage}
        allowGeneration={allowGeneration && editable}
        onDirtyChange={setDirty}
        onSaveDraft={
          editable
            ? async ({ yaml_spec, spec_json }) => {
                if (savePending.current) return;
                if (spec_json.agent !== agent.slug)
                  throw new Error(
                    "Match the workflow agent name to the agent slug.",
                  );
                savePending.current = true;
                setSaving(true);
                try {
                  if (current) await assertCurrentDraft(current);
                  const { version } = current
                    ? await studioApi.saveDraft(agent.id, current.id, yaml_spec)
                    : await studioApi.createDraft(agent.id, yaml_spec);
                  applyServerVersion(version);
                  if (!current) {
                    allowSaveRedirect.current = true;
                    try {
                      navigate(routes.version(agent.id, version.id), {
                        replace: true,
                      });
                    } finally {
                      allowSaveRedirect.current = false;
                    }
                  }
                } finally {
                  savePending.current = false;
                  setSaving(false);
                }
              }
            : undefined
        }
      />
      <AlertDialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.state === "blocked") blocker.reset();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {saving || publish.isPending
                ? "Workflow update in progress"
                : "Discard unsaved workflow changes?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {saving || publish.isPending
                ? "Wait for the update to finish before leaving this page."
                : "Leaving will discard the changes in this editor."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay in Designer</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving || publish.isPending}
              onClick={() => {
                if (blocker.state === "blocked") blocker.proceed();
              }}
            >
              Leave Designer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Publish version {current?.version}?
            </AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              Publish the saved workflow with SHA-256 {current?.spec_sha256}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep draft</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (
                  current &&
                  editable &&
                  !dirty &&
                  !saving &&
                  !publish.isPending
                )
                  publish.mutate(current);
              }}
            >
              Publish
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
