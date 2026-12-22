import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { agentKeys, type AgentSessionScope } from "@/features/agent-studio";
import { PanelState } from "@/features/agent-studio/PanelState";
import { studioApi, type ModelAlias } from "@/features/agent-studio/host/studioApi";
import { effectiveModels } from "../designer/effectiveModels";

const modelDefaults = [
  { alias: "default-large", label: "Advanced AI tasks" },
  { alias: "default-small", label: "Lightweight AI tasks" },
];
const selectClass = "h-9 min-w-0 rounded-md border border-input bg-background px-3 text-sm";
const modelName = (row: ModelAlias) => modelDefaults.find((item) => item.alias === row.alias)?.label ??
  row.alias.replace(/[-_]+/g, " ").replace(/(^| )\p{L}/gu, (letter) => letter.toUpperCase());
const sameModel = (a: ModelAlias, b: ModelAlias) =>
  a.provider === b.provider && a.model_id === b.model_id && a.max_tokens_limit === b.max_tokens_limit;

export function ModelManagement({ scope }: { scope: AgentSessionScope }) {
  const client = useQueryClient();
  const modelKey = [...agentKeys.scope(scope), "models"];
  const providers = useQuery({
    queryKey: [...agentKeys.scope(scope), "providers"],
    queryFn: ({ signal }) => studioApi.providers(signal),
    retry: false,
  });
  const models = useQuery({
    queryKey: modelKey,
    queryFn: ({ signal }) => studioApi.models(signal),
    retry: false,
  });
  const [editor, setEditor] = useState<ModelAlias | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const [nameError, setNameError] = useState("");
  const [useCmsDefault, setUseCmsDefault] = useState(false);
  const save = useMutation({
    mutationFn: studioApi.createModel,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: modelKey });
      setEditor(null);
      setNotice(editor ? "Model saved." : "Default assignment saved.");
    },
  });
  const available = effectiveModels(models.data?.models ?? []);
  const effective = new Map(available.map((row) => [row.alias, row]));
  const cmsDefaultModel = models.data?.cms_default_model;
  const modelOptions = available.filter((row) => !modelDefaults.some((item) => item.alias === row.alias) ||
    !available.some((candidate) => candidate.alias !== row.alias &&
      !modelDefaults.some((item) => item.alias === candidate.alias) && sameModel(row, candidate)));
  const providerLabel = (id: string) => providers.data?.providers.find((p) => p.provider === id)?.label ?? id;
  const existing = editor && editor !== "new" ? editor : undefined;
  function edit(model: ModelAlias | "new") {
    save.reset();
    setNameError("");
    setNotice("");
    setUseCmsDefault(false);
    setEditor(model);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const alias = existing?.alias ?? String(form.get("name")).trim().toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    if (!alias || (!existing && (effective.has(alias) || modelDefaults.some((entry) => entry.alias === alias)))) {
      setNameError(alias ? "That model name is already used. Choose a different name." : "Enter a name with at least one letter or number.");
      return;
    }
    const limit = String(form.get("limit")).trim();
    const max_tokens_limit = limit ? Number(limit) : null;
    if (useCmsDefault) {
      save.mutate({ alias, use_cms_default: true, max_tokens_limit });
      return;
    }
    save.mutate({
      alias,
      provider: String(form.get("provider")),
      model_id: String(form.get("model")).trim(),
      max_tokens_limit,
    });
  }

  return (
    <div className="grid gap-6">
      <h2 className="text-lg font-semibold">Models</h2>
      <p className="text-sm text-muted-foreground">Anthropic credentials are managed in Platform Admin under Integrations.</p>
      {models.isSuccess && cmsDefaultModel === null &&
        <p className="text-sm text-muted-foreground">Ask a platform administrator to enable Anthropic for this tenant to use its CMS default model.</p>}
      <section className="grid gap-2" aria-label="Providers">
        <h3 className="font-semibold">Providers</h3>
        <PanelState loading={providers.isPending} error={providers.error} retry={() => void providers.refetch()} />
        {providers.isSuccess && (
          <div className="rounded-lg border">
            <Table>
              <TableHeader><TableRow><TableHead>Provider name</TableHead><TableHead>Connection status</TableHead></TableRow></TableHeader>
              <TableBody>{providers.data.providers.map((provider) => (
                <TableRow key={provider.provider}>
                  <TableCell className="font-medium">{provider.label}</TableCell>
                  <TableCell><Badge variant="outline">{provider.local_only ? "Local testing only" : "Connection unverified"}</Badge></TableCell>
                </TableRow>
              ))}</TableBody>
            </Table>
          </div>
        )}
      </section>
      <section className="grid gap-2" aria-label="Available models">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-semibold">Available Models</h3>
          <Button size="sm" disabled={!providers.data?.providers.length || !models.isSuccess || save.isPending} onClick={() => edit("new")}>Add Model</Button>
        </div>
        <PanelState loading={models.isPending} error={models.error} retry={() => void models.refetch()} />
        {models.isSuccess && (available.length ? (
          <div className="rounded-lg border">
            <Table>
              <TableHeader><TableRow><TableHead>Model name</TableHead><TableHead>Provider</TableHead><TableHead>Status</TableHead><TableHead>Actions</TableHead></TableRow></TableHeader>
              <TableBody>{modelOptions.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-medium">{modelName(row)}</TableCell>
                  <TableCell>{providerLabel(row.provider)}</TableCell>
                  <TableCell><Badge variant="secondary">Configured</Badge></TableCell>
                  <TableCell><Button variant="outline" size="sm" disabled={save.isPending || !providers.isSuccess} onClick={() => edit(row)}>Edit</Button></TableCell>
                </TableRow>
              ))}</TableBody>
            </Table>
          </div>
        ) : <p className="rounded-lg border p-4 text-sm text-muted-foreground">Add a model to configure AI-powered tasks.</p>)}
      </section>
      {models.isSuccess && (
        <section className="grid gap-3" aria-label="Default model assignments">
          <h3 className="font-semibold">Default Model Assignments</h3>
          <div className="grid gap-3 rounded-lg border p-4 sm:grid-cols-2">
            {modelDefaults.map(({ alias, label }) => {
              const assigned = effective.get(alias);
              const alternatives = modelOptions.filter((row) => row.alias !== alias);
              const match = alternatives.find((row) => assigned && sameModel(row, assigned));
              return (
                <label key={alias} className="grid gap-1 text-sm">
                  {label}
                  <select aria-label={label} className={selectClass} value={match?.id ?? assigned?.id ?? ""}
                    disabled={save.isPending || (!alternatives.length && !cmsDefaultModel)}
                    onChange={(event) => {
                      if (event.target.value === "__cms_default") {
                        setNotice("");
                        save.mutate({ alias, use_cms_default: true, max_tokens_limit: assigned?.max_tokens_limit ?? null });
                        return;
                      }
                      const row = alternatives.find((option) => option.id === event.target.value);
                      if (row) {
                        setNotice("");
                        save.mutate({ alias, provider: row.provider, model_id: row.model_id, max_tokens_limit: row.max_tokens_limit });
                      }
                    }}>
                    <option value="" disabled>Select model</option>
                    {cmsDefaultModel && <option value="__cms_default">Use CMS default model ({cmsDefaultModel})</option>}
                    {assigned && !match && <option value={assigned.id}>{modelName(assigned)} ({providerLabel(assigned.provider)})</option>}
                    {alternatives.map((row) => <option key={row.id} value={row.id}>{modelName(row)} ({providerLabel(row.provider)})</option>)}
                  </select>
                </label>
              );
            })}
          </div>
        </section>
      )}
      {!editor && <PanelState error={save.error} />}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      <Dialog open={editor !== null} onOpenChange={(open) => { if (!open && !save.isPending) setEditor(null); }}>
        {editor && (
          <DialogContent key={existing?.id ?? "new"}>
            <DialogHeader><DialogTitle>{existing ? "Edit Model" : "Add Model"}</DialogTitle></DialogHeader>
            <form className="grid gap-4" onSubmit={submit}>
              {!existing && <label className="grid gap-1 text-sm">Model name<Input name="name" required maxLength={120} /></label>}
              {existing && <p className="text-sm font-medium">{modelName(existing)}</p>}
              {cmsDefaultModel && <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={useCmsDefault} onChange={(event) => setUseCmsDefault(event.target.checked)} />
                Use CMS default model ({cmsDefaultModel})
              </label>}
              {!useCmsDefault && <label className="grid gap-1 text-sm">Provider
                <select name="provider" className={selectClass} defaultValue={existing?.provider} required>
                  {providers.data?.providers.map((provider) => <option key={provider.provider} value={provider.provider}>{provider.label}</option>)}
                </select>
              </label>}
              <details open={!existing} className="rounded-md border p-3"
                onInvalid={(event) => { event.currentTarget.open = true; }}>
                <summary className="cursor-pointer text-sm font-medium">Advanced settings</summary>
                <div className="mt-3 grid gap-3">
                  {!useCmsDefault && <label className="grid gap-1 text-sm">Provider model ID<Input name="model" defaultValue={existing?.model_id} required maxLength={160} /></label>}
                  <label className="grid gap-1 text-sm">Maximum tokens<Input name="limit" type="number" min={1} max={2147483647} step={1} defaultValue={existing?.max_tokens_limit ?? ""} /></label>
                  {existing && <p className="text-xs text-muted-foreground">Alias {existing.alias} · Revision {existing.version}</p>}
                </div>
              </details>
              {nameError && <p role="alert" className="text-sm text-destructive">{nameError}</p>}
              <PanelState error={save.error} />
              <DialogFooter>
                <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setEditor(null)}>Cancel</Button>
                <Button type="submit" disabled={save.isPending}>Save Model</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
