import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Pencil, Plus, Trash2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { useAuth } from "@/context/AuthContext";

/**
 * Admin > HCP Personas (F10).
 *
 * The registry behind F2: instead of "audience" reaching a generation prompt as
 * whatever string an author typed, each audience is a reviewed row stating its
 * clinical depth, tone and terminology, plus the instruction block injected into
 * the prompt.
 *
 * The test panel shows the EXACT prompt fragment a persona contributes,
 * assembled server-side by the same function the generation surfaces call. It
 * does not call the model: the question is "what will this tell the AI?", which
 * is about the prompt, not about a completion.
 */

const PERSONAS_BASE = "/api/admin/personas";

interface Persona {
  id: number;
  persona_code: string;
  persona_name: string;
  specialty: string;
  sub_specialty: string | null;
  practice_setting: string | null;
  clinical_depth: string;
  preferred_tone: string;
  terminology_level: string;
  content_preferences: Record<string, unknown>;
  ai_instructions: string | null;
  is_active: boolean;
}

interface Vocabulary {
  clinical_depths: string[];
  preferred_tones: string[];
  terminology_levels: string[];
}

function chip(value: string, tone: string) {
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] ${tone}`}>
      {value}
    </span>
  );
}

const DEPTH_TONE: Record<string, string> = {
  basic: "bg-slate-50 text-slate-700 border-slate-200",
  standard: "bg-sky-50 text-sky-700 border-sky-200",
  deep: "bg-indigo-50 text-indigo-700 border-indigo-200",
};

export default function PersonasPage() {
  const { user } = useAuth();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<Persona | null>(null);
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState<Persona | null>(null);

  const personasQ = useQuery({
    queryKey: ["admin-personas"],
    queryFn: () => apiFetch<{ personas: Persona[] }>(PERSONAS_BASE),
    enabled: isTenantAdmin,
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin-personas"] });

  const delMut = useMutation({
    mutationFn: (id: number) => apiDelete(`${PERSONAS_BASE}/${id}`),
    onSuccess: () => { toast({ title: "Persona deactivated" }); refresh(); },
    onError: (e: Error) =>
      toast({ title: "Could not deactivate", description: e.message, variant: "destructive" }),
  });

  if (!isTenantAdmin) return <Navigate to="/app/tasks" replace />;

  const personas = personasQ.data?.personas ?? [];

  return (
    <div className="p-8">
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold">
            <Users className="h-5 w-5" /> HCP Personas
          </h1>
          <p className="mt-0.5 max-w-3xl text-sm text-muted-foreground">
            How your material addresses each audience. These instructions are injected into the
            prompt of every AI generation for that audience, so they govern STYLE — depth, tone,
            terminology — and never what is claimed about a medicine.
          </p>
        </div>
        <Button
          size="sm"
          className="gap-1.5"
          onClick={() => { setEditing(null); setOpen(true); }}
          data-testid="button-new-persona"
        >
          <Plus className="h-4 w-4" /> New Persona
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Persona</TableHead>
              <TableHead className="w-40">Specialty</TableHead>
              <TableHead className="w-28">Depth</TableHead>
              <TableHead className="w-28">Tone</TableHead>
              <TableHead className="w-32">Terminology</TableHead>
              <TableHead className="w-20">Active</TableHead>
              <TableHead className="w-32" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {personasQ.isLoading && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…
              </TableCell></TableRow>
            )}
            {!personasQ.isLoading && personas.length === 0 && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                No personas configured.
              </TableCell></TableRow>
            )}
            {personas.map((p) => (
              <TableRow key={p.id} className={p.is_active ? "" : "opacity-60"} data-testid={`persona-row-${p.id}`}>
                <TableCell>
                  <div className="text-sm font-medium">{p.persona_name}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">{p.persona_code}</div>
                </TableCell>
                <TableCell className="text-sm">
                  {p.specialty}
                  {p.sub_specialty && <span className="text-muted-foreground"> / {p.sub_specialty}</span>}
                </TableCell>
                <TableCell>{chip(p.clinical_depth, DEPTH_TONE[p.clinical_depth] ?? "")}</TableCell>
                <TableCell className="text-sm">{p.preferred_tone}</TableCell>
                <TableCell className="text-sm">{p.terminology_level}</TableCell>
                <TableCell className="text-sm">{p.is_active ? "Yes" : "No"}</TableCell>
                <TableCell>
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px]"
                      onClick={() => setTesting(p)}
                      data-testid={`button-test-persona-${p.id}`}
                    >
                      Test
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      aria-label={`Edit ${p.persona_name}`}
                      onClick={() => { setEditing(p); setOpen(true); }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      aria-label={`Deactivate ${p.persona_name}`}
                      disabled={!p.is_active}
                      onClick={() => {
                        void (async () => {
                          if (await confirm({
                            title: `Deactivate "${p.persona_name}"?`,
                            description:
                              "The persona stops being offered for new generations. The row is kept, because past generations reference it as their provenance.",
                            confirmLabel: "Deactivate",
                          })) delMut.mutate(p.id);
                        })();
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <PersonaDialog
        open={open}
        onOpenChange={setOpen}
        editing={editing}
        onSaved={() => { setOpen(false); refresh(); }}
      />
      {testing && <TestPanel persona={testing} onClose={() => setTesting(null)} />}
      {dialog}
    </div>
  );
}

function PersonaDialog({
  open, onOpenChange, editing, onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  editing: Persona | null;
  onSaved: () => void;
}) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [subSpecialty, setSubSpecialty] = useState("");
  const [practiceSetting, setPracticeSetting] = useState("");
  const [depth, setDepth] = useState("standard");
  const [tone, setTone] = useState("clinical");
  const [terminology, setTerminology] = useState("specialist");
  const [prefs, setPrefs] = useState("{}");
  const [instructions, setInstructions] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const vocabQ = useQuery({
    queryKey: ["persona-vocabulary"],
    queryFn: () => apiFetch<Vocabulary>(`${PERSONAS_BASE}/vocabulary`),
    staleTime: Infinity,
  });

  useEffect(() => {
    if (!open) return;
    setCode(editing?.persona_code ?? "");
    setName(editing?.persona_name ?? "");
    setSpecialty(editing?.specialty ?? "");
    setSubSpecialty(editing?.sub_specialty ?? "");
    setPracticeSetting(editing?.practice_setting ?? "");
    setDepth(editing?.clinical_depth ?? "standard");
    setTone(editing?.preferred_tone ?? "clinical");
    setTerminology(editing?.terminology_level ?? "specialist");
    setPrefs(JSON.stringify(editing?.content_preferences ?? {}, null, 2));
    setInstructions(editing?.ai_instructions ?? "");
    setIsActive(editing?.is_active ?? true);
    setError(null);
  }, [open, editing]);

  const mut = useMutation({
    mutationFn: () => {
      const payload = {
        persona_code: code.trim(),
        persona_name: name.trim(),
        specialty: specialty.trim(),
        sub_specialty: subSpecialty.trim() || null,
        practice_setting: practiceSetting.trim() || null,
        clinical_depth: depth,
        preferred_tone: tone,
        terminology_level: terminology,
        content_preferences: prefs,
        ai_instructions: instructions.trim() || null,
        is_active: isActive,
      };
      return editing
        ? apiPatch(`${PERSONAS_BASE}/${editing.id}`, payload)
        : apiPost(PERSONAS_BASE, payload);
    },
    onSuccess: () => { toast({ title: editing ? "Persona saved" : "Persona created" }); onSaved(); },
    onError: (e: Error) => setError(e.message),
  });

  const valid = code.trim() && name.trim() && specialty.trim();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Persona" : "New Persona"}</DialogTitle>
          <DialogDescription>
            The instruction block below is injected into every AI generation for this audience.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="persona-code">Code <span className="text-destructive">*</span></Label>
              <Input
                id="persona-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="e.g. cardiologist"
                className="font-mono"
                data-testid="input-persona-code"
              />
              <p className="text-[11px] text-muted-foreground">
                Lower-case letters, digits and underscores. Used by the API and by generated audits.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="persona-name">Name <span className="text-destructive">*</span></Label>
              <Input
                id="persona-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Cardiologist"
                data-testid="input-persona-name"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="persona-specialty">Specialty <span className="text-destructive">*</span></Label>
              <Input id="persona-specialty" value={specialty} onChange={(e) => setSpecialty(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="persona-sub">Sub-specialty</Label>
              <Input id="persona-sub" value={subSpecialty} onChange={(e) => setSubSpecialty(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="persona-setting">Practice setting</Label>
              <Input id="persona-setting" value={practiceSetting} onChange={(e) => setPracticeSetting(e.target.value)} />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label>Clinical depth</Label>
              <Select value={depth} onValueChange={setDepth}>
                <SelectTrigger data-testid="select-persona-depth"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(vocabQ.data?.clinical_depths ?? [depth]).map((v) => (
                    <SelectItem key={v} value={v}>{v}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Preferred tone</Label>
              <Select value={tone} onValueChange={setTone}>
                <SelectTrigger data-testid="select-persona-tone"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(vocabQ.data?.preferred_tones ?? [tone]).map((v) => (
                    <SelectItem key={v} value={v}>{v}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Terminology level</Label>
              <Select value={terminology} onValueChange={setTerminology}>
                <SelectTrigger data-testid="select-persona-terminology"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(vocabQ.data?.terminology_levels ?? [terminology]).map((v) => (
                    <SelectItem key={v} value={v}>{v}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="persona-instructions">AI instructions</Label>
            <Textarea
              id="persona-instructions"
              rows={7}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="How to write for this reader: what to assume, what to lead with, what register to use."
              data-testid="textarea-persona-instructions"
            />
            <p className="text-[11px] text-muted-foreground">
              Communication style only. Never put a claim, a statistic, a comparison or safety text
              here — those come from the approved claims library and are inserted verbatim.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="persona-prefs">Content preferences (JSON)</Label>
            <Textarea
              id="persona-prefs"
              rows={4}
              value={prefs}
              onChange={(e) => setPrefs(e.target.value)}
              className="font-mono text-xs"
            />
          </div>

          <div className="flex items-center gap-2">
            <Switch id="persona-active" checked={isActive} onCheckedChange={setIsActive} />
            <Label htmlFor="persona-active">Active — offered for new generations</Label>
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mut.isPending}>
            Cancel
          </Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!valid || mut.isPending}
            data-testid="button-save-persona"
          >
            {mut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TestPanel({ persona, onClose }: { persona: Persona; onClose: () => void }) {
  const [sample, setSample] = useState("");
  const mut = useMutation({
    mutationFn: () =>
      apiPost<{ promptBlock: string; sampleText: string }>(
        `${PERSONAS_BASE}/${persona.id}/preview`,
        { sample_text: sample },
      ),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Test "{persona.persona_name}"</DialogTitle>
          <DialogDescription>
            Shows the exact instruction block this persona adds to a generation prompt. No model is
            called — this is the prompt, not a completion.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="persona-sample">
              Sample text <span className="font-normal text-muted-foreground">(optional, for your own reference)</span>
            </Label>
            <Textarea
              id="persona-sample"
              rows={3}
              value={sample}
              onChange={(e) => setSample(e.target.value)}
              placeholder="Paste a draft to think about how this persona would change it."
              data-testid="textarea-persona-sample"
            />
          </div>
          <Button
            size="sm"
            onClick={() => mut.mutate()}
            disabled={mut.isPending}
            data-testid="button-run-persona-preview"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Show prompt fragment"}
          </Button>
          {mut.data && (
            <Card className="p-3">
              <p className="mb-1 text-xs font-semibold">Injected into the system prompt</p>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border bg-muted/40 p-2 font-mono text-[11px]">
                {mut.data.promptBlock || "(this persona contributes nothing — it has no instructions set)"}
              </pre>
            </Card>
          )}
          {mut.error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{(mut.error as Error).message}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
