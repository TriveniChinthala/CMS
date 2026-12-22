import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Sparkles, AlertTriangle, Copy } from "lucide-react";
import { SearchableSelect } from "@/components/ui/searchable-select";

interface Brand { id: number; name: string; }
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }
interface ComplianceFinding { rule_key: string; message: string; severity: string; }
interface GenerateResult {
  draftText: string;
  brandName: string;
  brandGuidelinesApplied: boolean;
  regulatoryRulesApplied: number;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

// Phase 2 — AI content generation assistant. Drafts copy grounded in a
// brand's voice guidelines + the target country's regulatory rules (see
// Admin > MCP Server / brand_voice_guidelines for the source data), then
// self-screens the draft with the same heuristic as MCP's
// check_claim_compliance tool. Always requires human M/L/R review — the
// disclaimer below is not decorative.
export default function AiAssistantPage() {
  const statusQ = useQuery({
    queryKey: ["ai-status"],
    queryFn: () => apiFetch<{ available: boolean }>("/api/ai/status"),
  });
  const brandsQ = useQuery({
    queryKey: ["ai-assistant-brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });  

  const [brandId, setBrandId] = useState<string>("");
  const [countryCode, setCountryCode] = useState("IND");
  const [contentType, setContentType] = useState<"promotional" | "non_promotional">("promotional");
  const [instructions, setInstructions] = useState("");
  const [copied, setCopied] = useState(false);

  const countriesQ = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const countryOptions = (countriesQ.data ?? []).map((country) => {
    const code = country.country_code.toUpperCase();
    return {
      value: code,
      label: country.country_name ? `${code} — ${country.country_name}` : code,
      keywords: `${country.country_name ?? ""} ${code}`,
    };
  });

  useEffect(() => {
    if (!countryCode && countryOptions.length > 0) {
      setCountryCode(countryOptions[0].value);
    }
  }, [countryCode, countryOptions]);

  const generateMut = useMutation({
    mutationFn: () =>
      apiPost<GenerateResult>("/api/ai/generate-content", {
        brandId: Number(brandId),
        countryCode,
        contentType,
        instructions: instructions.trim(),
      }),
  });

  const result = generateMut.data;
  const aiOff = statusQ.data && !statusQ.data.available;

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Sparkles className="h-5 w-5" /> AI Content Assistant</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Draft promotional/non-promotional copy grounded in brand voice and country rules. Every draft still requires
          Medical/Legal/Regulatory review before use.
        </p>
      </div>

      {aiOff && (
        <Card className="p-4 border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-600" />
          <p className="text-sm">
            AI features are not configured for this environment (no <code>ANTHROPIC_API_KEY</code> set). Contact your
            platform administrator.
          </p>
        </Card>
      )}

      <Card className="p-4 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label>Brand</Label>
            <Select value={brandId} onValueChange={setBrandId}>
              <SelectTrigger><SelectValue placeholder="Select a brand" /></SelectTrigger>
              <SelectContent>
                {activeOnly(brandsQ.data, brandId).map((b) => (
                  <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label htmlFor="ai-country">Country code</Label>
            <SearchableSelect
              id="ai-country"
              value={countryCode}
              onChange={(value) => setCountryCode(value.toUpperCase())}
              options={countryOptions}
              placeholder="Select a country"
              searchPlaceholder="Search country…"
              emptyLabel="No countries found."
              disabled={countriesQ.isLoading}
            />
          </div>
        </div>

        <div>
          <Label>Content type</Label>
          <Select value={contentType} onValueChange={(v) => setContentType(v as typeof contentType)}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="promotional">Promotional</SelectItem>
              <SelectItem value="non_promotional">Non-promotional</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div>
          <Label htmlFor="ai-instructions">What do you need?</Label>
          <Textarea
            id="ai-instructions"
            rows={4}
            maxLength={2000}
            placeholder="e.g. A short leave-behind highlighting the once-daily dosing convenience for HCPs."
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>

        <Button
          onClick={() => generateMut.mutate()}
          disabled={!brandId || countryCode.length !== 3 || !instructions.trim() || aiOff || generateMut.isPending}
        >
          <Sparkles className="h-4 w-4 mr-1" /> {generateMut.isPending ? "Drafting…" : "Generate draft"}
        </Button>
        {generateMut.isError && (
          <p className="text-sm text-destructive">{(generateMut.error as Error).message}</p>
        )}
      </Card>

      {result && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Draft for {result.brandName}</h2>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(result.draftText);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              <Copy className="h-4 w-4 mr-1" /> {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <Textarea readOnly rows={6} value={result.draftText} className="font-mono text-sm" />

          <div className="flex flex-wrap gap-2 text-xs">
            <Badge variant={result.brandGuidelinesApplied ? "default" : "secondary"}>
              {result.brandGuidelinesApplied ? "Brand guidelines applied" : "No brand guidelines on file"}
            </Badge>
            <Badge variant="secondary">{result.regulatoryRulesApplied} regulatory rules considered</Badge>
            <Badge variant={result.passed ? "default" : "destructive"}>
              {result.passed ? "Screen: no blocking issues" : "Screen: blocking issues found"}
            </Badge>
          </div>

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
