import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Gauge } from "lucide-react";

interface Brand { id: number; name: string; }
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }
interface ComplianceFinding { rule_key: string; message: string; severity: string; }
interface BrandVoiceFinding { type: "prohibited_term_used" | "preferred_term_used"; term: string; }
interface ScoreResult {
  overallScore: number;
  brandVoiceScore: number;
  complianceScore: number;
  brandVoiceFindings: BrandVoiceFinding[];
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

function scoreColor(score: number): string {
  if (score >= 80) return "text-green-600 dark:text-green-400";
  if (score >= 50) return "text-amber-600 dark:text-amber-400";
  return "text-red-600 dark:text-red-400";
}

// Phase 3 — brand voice + compliance scoring. Paste any draft (from the AI
// assistant, a document, or elsewhere) and score it against a brand's voice
// guidelines and a country's regulatory rules. Pure heuristic — works with
// no AI configuration at all (see services/brandVoiceScoring.ts).
export default function ComplianceScoringPage() {
  const brandsQ = useQuery({
    queryKey: ["ai-assistant-brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });

  const countriesQ = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const [brandId, setBrandId] = useState("");
  const [countryCode, setCountryCode] = useState("IND");
  const [text, setText] = useState("");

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

  const scoreMut = useMutation({
    mutationFn: () =>
      apiPost<ScoreResult>("/api/ai/score-content", { brandId: Number(brandId), countryCode, text: text.trim() }),
  });
  const result = scoreMut.data;

  return (
    <div className="p-8 space-y-6 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Gauge className="h-5 w-5" /> Compliance Scoring</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Score any draft against a brand's voice guidelines and a country's regulatory rules. Heuristic screening
          only — does not replace Medical/Legal/Regulatory review.
        </p>
      </div>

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
            <Label>Country code</Label>
            <SearchableSelect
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
          <Label htmlFor="score-text">Text to score</Label>
          <Textarea
            id="score-text"
            rows={6}
            maxLength={10000}
            placeholder="Paste the draft copy here…"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>

        <Button
          onClick={() => scoreMut.mutate()}
          disabled={!brandId || countryCode.length !== 3 || !text.trim() || scoreMut.isPending}
        >
          {scoreMut.isPending ? "Scoring…" : "Score content"}
        </Button>
        {scoreMut.isError && <p className="text-sm text-destructive">{(scoreMut.error as Error).message}</p>}
      </Card>

      {result && (
        <Card className="p-4 space-y-4">
          <div className="flex items-center gap-6">
            <div>
              <div className={`text-3xl font-bold ${scoreColor(result.overallScore)}`}>{result.overallScore}</div>
              <div className="text-xs text-muted-foreground">Overall</div>
            </div>
            <div>
              <div className={`text-xl font-semibold ${scoreColor(result.brandVoiceScore)}`}>{result.brandVoiceScore}</div>
              <div className="text-xs text-muted-foreground">Brand voice</div>
            </div>
            <div>
              <div className={`text-xl font-semibold ${scoreColor(result.complianceScore)}`}>{result.complianceScore}</div>
              <div className="text-xs text-muted-foreground">Compliance</div>
            </div>
            <Badge variant={result.passed ? "default" : "destructive"} className="ml-auto">
              {result.passed ? "No blocking issues" : "Blocking issues found"}
            </Badge>
          </div>

          {(result.brandVoiceFindings.length > 0 || result.complianceFindings.length > 0) && (
            <ul className="text-sm space-y-1 border-t pt-3">
              {result.brandVoiceFindings.map((f, i) => (
                <li key={`bv-${i}`} className="flex items-start gap-2">
                  <Badge variant={f.type === "prohibited_term_used" ? "destructive" : "secondary"} className="mt-0.5 shrink-0">
                    voice
                  </Badge>
                  <span>
                    {f.type === "prohibited_term_used"
                      ? `Uses prohibited term "${f.term}"`
                      : `Uses preferred term "${f.term}"`}
                  </span>
                </li>
              ))}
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
