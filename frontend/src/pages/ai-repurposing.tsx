import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Recycle, AlertTriangle, Copy } from "lucide-react";

interface ComplianceFinding { rule_key: string; message: string; severity: string; }
interface RepurposeResult {
  sourceDocumentId: number;
  sourceTitle: string;
  targetFormat: string;
  repurposedText: string;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

const FORMAT_PRESETS = [
  "60-word LinkedIn post",
  "Email subject line + one-line teaser",
  "30-word leave-behind pull-quote",
  "Two-sentence conference booth sign",
];

// Phase 7 — AI content repurposing agent. Rewrites an existing document's
// approved text into a different format without inventing new claims. Does
// not create a new document — the output is a one-off export (see
// services/aiRepurposing.ts for why that scope was chosen).
export default function AiRepurposingPage() {
  const statusQ = useQuery({
    queryKey: ["ai-status"],
    queryFn: () => apiFetch<{ available: boolean }>("/api/ai/status"),
  });

  const [documentId, setDocumentId] = useState("");
  const [targetFormat, setTargetFormat] = useState(FORMAT_PRESETS[0]);
  const [additionalInstructions, setAdditionalInstructions] = useState("");
  const [copied, setCopied] = useState(false);

  const repurposeMut = useMutation({
    mutationFn: () =>
      apiPost<RepurposeResult>("/api/ai/repurpose-content", {
        documentId: Number(documentId), targetFormat, additionalInstructions: additionalInstructions.trim() || undefined,
      }),
  });
  const result = repurposeMut.data;
  const aiOff = statusQ.data && !statusQ.data.available;

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Recycle className="h-5 w-5" /> AI Repurposing</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Turn an existing document into a different format — a social post, an email teaser, a pull-quote — using
          only the facts already in the source.
        </p>
      </div>

      {aiOff && (
        <Card className="p-4 border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-600" />
          <p className="text-sm">AI features are not configured for this environment (no <code>ANTHROPIC_API_KEY</code> set).</p>
        </Card>
      )}

      <Card className="p-4 space-y-4">
        <div>
          <Label htmlFor="rep-doc-id">Source document ID</Label>
          <Input id="rep-doc-id" type="number" value={documentId} onChange={(e) => setDocumentId(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="rep-format">Target format</Label>
          <Input
            id="rep-format"
            list="rep-format-presets"
            value={targetFormat}
            onChange={(e) => setTargetFormat(e.target.value)}
          />
          <datalist id="rep-format-presets">
            {FORMAT_PRESETS.map((f) => <option key={f} value={f} />)}
          </datalist>
        </div>
        <div>
          <Label htmlFor="rep-instructions">Additional instructions (optional)</Label>
          <Textarea
            id="rep-instructions"
            rows={2}
            value={additionalInstructions}
            onChange={(e) => setAdditionalInstructions(e.target.value)}
          />
        </div>
        <Button
          onClick={() => repurposeMut.mutate()}
          disabled={!documentId || !targetFormat.trim() || aiOff || repurposeMut.isPending}
        >
          {repurposeMut.isPending ? "Repurposing…" : "Repurpose"}
        </Button>
        {repurposeMut.isError && <p className="text-sm text-destructive">{(repurposeMut.error as Error).message}</p>}
      </Card>

      {result && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">{result.targetFormat} — from "{result.sourceTitle}"</h2>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(result.repurposedText);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              <Copy className="h-4 w-4 mr-1" /> {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <Textarea readOnly rows={4} value={result.repurposedText} className="font-mono text-sm" />
          <Badge variant={result.passed ? "default" : "destructive"}>
            {result.passed ? "No blocking issues" : "Blocking issues found"}
          </Badge>
          {result.complianceFindings.length > 0 && (
            <ul className="text-sm space-y-1 border-t pt-2">
              {result.complianceFindings.map((f) => (
                <li key={f.rule_key} className="flex items-start gap-2">
                  <Badge variant={f.severity === "must" ? "destructive" : "secondary"} className="mt-0.5 shrink-0">
                    {f.severity}
                  </Badge>
                  <span>{f.message}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted-foreground border-t pt-2">{result.disclaimer}</p>
        </Card>
      )}
    </div>
  );
}
