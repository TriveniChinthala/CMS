import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { Layers, Loader2, Megaphone, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Tabs, TabsContent, TabsList, TabsTrigger,
} from "@/components/ui/tabs";
import { apiPost } from "@/lib/api";

/**
 * One brief to many variants (F1), on the wizard's review step.
 *
 * Separate from "Submit & generate draft" above it because the outcome shape is
 * different: this answers with a per-variant result, and partial success is
 * normal — a content type with no matching design template legitimately cannot
 * be generated, and that must not stop the four that can.
 */

interface ContentTaxonomyRow { id: number; type_code: string; type_label: string }

interface VariantOutcome {
  document_type_id: number;
  content_type_label: string | null;
  ok: boolean;
  document_id?: number;
  document_number?: string;
  persona_applied?: { id: number; code: string; name: string } | null;
  compliance_passed?: boolean;
  error?: string;
}

interface VariantsResult {
  campaign: { id: number; name: string };
  variants: VariantOutcome[];
  succeeded: number;
  failed: number;
}

const MAX_VARIANTS = 8;

export default function VariantGenerator({
  briefId, currentDocumentTypeId, subtypes, claimIds, audience, onGenerated,
}: {
  briefId: number;
  currentDocumentTypeId: number | null;
  subtypes: ContentTaxonomyRow[];
  claimIds: number[];
  audience: string | null;
  onGenerated: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<number[]>(
    currentDocumentTypeId ? [currentDocumentTypeId] : [],
  );
  const [tone, setTone] = useState("");
  const [result, setResult] = useState<VariantsResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () =>
      apiPost<VariantsResult>(`/api/briefs/${briefId}/generate-variants`, {
        target_content_types: selected,
        claims_ids: claimIds,
        ...(tone.trim() ? { tone: tone.trim() } : {}),
        ...(audience ? { audience } : {}),
      }),
    onSuccess: (r) => { setResult(r); setError(null); onGenerated(); },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "ai_unavailable"
          ? "AI is not configured on this server, so variants cannot be generated."
          : e.message,
      ),
  });

  const toggle = (id: number) => {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= MAX_VARIANTS ? prev : [...prev, id],
    );
    setError(null);
  };

  if (!expanded) {
    return (
      <div className="border-t pt-4">
        <Button variant="outline" onClick={() => setExpanded(true)} data-testid="button-open-variant-generator">
          <Layers className="mr-1.5 h-4 w-4" /> Generate Variants
        </Button>
        <p className="mt-1.5 text-xs text-muted-foreground">
          Produce one document per channel from this same brief and the same approved claims, grouped
          under one campaign.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3 border-t pt-4">
      <div>
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <Layers className="h-4 w-4" /> Generate Variants
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          One document per content type selected, from this brief and its {claimIds.length} approved
          claim{claimIds.length === 1 ? "" : "s"}. Each is created as a real draft at the first
          workflow stage and filed under one campaign. Up to {MAX_VARIANTS} at a time.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
        {subtypes.map((s) => (
          <label
            key={s.id}
            className="flex cursor-pointer items-center gap-2 rounded border p-2 text-xs hover:bg-muted/50"
          >
            <Checkbox
              checked={selected.includes(s.id)}
              onCheckedChange={() => toggle(s.id)}
              aria-label={s.type_label}
              data-testid={`variant-type-${s.type_code}`}
            />
            <span className="min-w-0 truncate">{s.type_label}</span>
          </label>
        ))}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="variant-tone">
          Tone <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id="variant-tone"
          value={tone}
          onChange={(e) => setTone(e.target.value)}
          placeholder="e.g. Confident and evidence-led"
          data-testid="input-variant-tone"
        />
      </div>

      {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}

      <div className="flex items-center gap-2">
        <Button
          onClick={() => mut.mutate()}
          disabled={selected.length === 0 || claimIds.length === 0 || mut.isPending}
          data-testid="button-generate-all-selected"
        >
          {mut.isPending
            ? <><Loader2 className="mr-1.5 h-4 w-4 animate-spin" />Generating {selected.length}…</>
            : <><Sparkles className="mr-1.5 h-4 w-4" />Generate All Selected ({selected.length})</>}
        </Button>
        <Button variant="ghost" onClick={() => setExpanded(false)} disabled={mut.isPending}>
          Cancel
        </Button>
      </div>
      {claimIds.length === 0 && (
        <p className="text-xs text-amber-600">
          Variant generation needs at least one approved claim. Add one on the Claims step.
        </p>
      )}

      {result && <VariantResults result={result} />}
    </div>
  );
}

function VariantResults({ result }: { result: VariantsResult }) {
  const ok = result.variants.filter((v) => v.ok);
  const failed = result.variants.filter((v) => !v.ok);
  const [tab, setTab] = useState(ok[0]?.document_number ?? "failures");

  return (
    <Card className="p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">
          {result.succeeded} generated{result.failed > 0 ? `, ${result.failed} could not be` : ""}.
        </p>
        <Link
          to={`/app/campaigns/${result.campaign.id}`}
          className="ml-auto inline-flex items-center gap-1 text-xs underline"
        >
          <Megaphone className="h-3 w-3" /> {result.campaign.name}
        </Link>
      </div>

      {ok.length > 0 && (
        <Tabs value={tab} onValueChange={setTab}>
          <div className="-mx-1 overflow-x-auto">
            <TabsList className="h-auto w-max">
              {ok.map((v) => (
                <TabsTrigger key={v.document_number} value={v.document_number!} className="text-xs">
                  {v.content_type_label}
                </TabsTrigger>
              ))}
              {failed.length > 0 && (
                <TabsTrigger value="failures" className="text-xs text-rose-700">
                  {failed.length} failed
                </TabsTrigger>
              )}
            </TabsList>
          </div>
          {ok.map((v) => (
            <TabsContent key={v.document_number} value={v.document_number!}>
              <div className="space-y-1 text-xs">
                <p>
                  <Link to={`/app/documents/${v.document_id}`} className="font-medium underline">
                    {v.document_number} — {v.content_type_label}
                  </Link>
                </p>
                {v.persona_applied && (
                  <p className="text-muted-foreground">
                    Written for the {v.persona_applied.name} persona.
                  </p>
                )}
                <p className={v.compliance_passed ? "text-emerald-700" : "text-amber-700"}>
                  {v.compliance_passed
                    ? "Passed the automated compliance screen."
                    : "The automated compliance screen raised findings — open the document to review them."}
                </p>
                <p className="text-muted-foreground">
                  AI-assisted draft. Claims and safety text are verbatim from your approved library;
                  the framing copy still needs Medical/Legal/Regulatory review.
                </p>
              </div>
            </TabsContent>
          ))}
          {failed.length > 0 && (
            <TabsContent value="failures">
              <ul className="space-y-1">
                {failed.map((v) => (
                  <li key={v.document_type_id} className="text-xs text-rose-700">
                    {v.content_type_label ?? `type #${v.document_type_id}`} — {v.error}
                  </li>
                ))}
              </ul>
            </TabsContent>
          )}
        </Tabs>
      )}

      {ok.length === 0 && failed.length > 0 && (
        <ul className="space-y-1">
          {failed.map((v) => (
            <li key={v.document_type_id} className="text-xs text-rose-700">
              {v.content_type_label ?? `type #${v.document_type_id}`} — {v.error}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
