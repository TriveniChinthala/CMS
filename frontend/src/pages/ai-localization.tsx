import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Languages, AlertTriangle } from "lucide-react";
import { SearchableSelect } from "@/components/ui/searchable-select";

interface ComplianceFinding { rule_key: string; message: string; severity: string; }
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }
interface Language {
  id: number;
  name: string;
  slug: string;
  status?: string;
  country_association: "common" | "country-specific";
  countries: string[];
}
interface LocalizeResult {
  sourceDocumentId: number;
  targetDocumentId: number;
  targetDocumentNumber: string;
  targetTitle: string;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

// Phase 6 — AI localization agent. Translates an approved document into
// another language/country and saves it as a new linked draft (see the
// source document's Audit/References for the link — document_references
// with reference_type 'localization', since this schema has no dedicated
// document_translations table).
export default function AiLocalizationPage() {
  const statusQ = useQuery({
    queryKey: ["ai-status"],
    queryFn: () => apiFetch<{ available: boolean }>("/api/ai/status"),
  });

  const [documentId, setDocumentId] = useState("");
  const [targetLanguageName, setTargetLanguageName] = useState("");
  const [targetCountryCode, setTargetCountryCode] = useState("");

  const languagesQ = useQuery({
    queryKey: ["admin", "languages", targetCountryCode],
    queryFn: () => apiFetch<Language[]>("/api/admin/reference/languages"),
    enabled: Boolean(targetCountryCode),
  });

  const languageOptions = (languagesQ.data ?? [])
    .filter((language) => {
      if (language.status && language.status !== "active") return false;
      return language.country_association === "common"
        || language.countries.some((code) => code.toUpperCase() === targetCountryCode);
    })
    .map((language) => ({
      value: language.name,
      label: language.name,
      keywords: `${language.name} ${language.slug}`,
    }));

  const localizeMut = useMutation({
    mutationFn: () =>
      apiPost<LocalizeResult>("/api/ai/localize-document", {
        documentId: Number(documentId), targetLanguageName: targetLanguageName.trim(), targetCountryCode,
      }),
  });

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
    if (countryOptions.length > 0 && !countryOptions.some((country) => country.value === targetCountryCode)) {
      const homeCountry = (countriesQ.data ?? []).find((country) => country.is_home);
      setTargetCountryCode(homeCountry?.country_code.toUpperCase() ?? countryOptions[0].value);
    }
  }, [targetCountryCode, countryOptions, countriesQ.data]);

  useEffect(() => {
    if (!languageOptions.some((language) => language.value === targetLanguageName)) {
      setTargetLanguageName(languageOptions[0]?.value ?? "");
    }
  }, [targetLanguageName, languageOptions]);

  const result = localizeMut.data;
  const aiOff = statusQ.data && !statusQ.data.available;

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Languages className="h-5 w-5" /> AI Localization</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Translate an existing document into another language for another market. Creates a new linked draft — it
          never modifies the source document.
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
          <Label htmlFor="loc-doc-id">Source document ID</Label>
          <Input id="loc-doc-id" type="number" value={documentId} onChange={(e) => setDocumentId(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label htmlFor="loc-lang">Target language</Label>
            <SearchableSelect
              id="loc-lang"
              value={targetLanguageName}
              onChange={(value) => setTargetLanguageName(value)}
              options={languageOptions}
              placeholder={targetCountryCode ? "Select a language" : "Select a country first"}
              searchPlaceholder="Search language…"
              emptyLabel={targetCountryCode ? "No languages configured for this country." : "Select a country first."}
              disabled={!targetCountryCode || languagesQ.isLoading}
            />
          </div>
          <div>
            <Label htmlFor="loc-country">Target country code</Label>
            <SearchableSelect
              id="loc-country"
              value={targetCountryCode}
              onChange={(value) => {
                setTargetCountryCode(value.toUpperCase());
                setTargetLanguageName("");
              }}
              options={countryOptions}
              placeholder="Select a country"
              searchPlaceholder="Search country…"
              emptyLabel="No countries found."
              disabled={countriesQ.isLoading}
            />
          </div>
        </div>
        <Button
          onClick={() => localizeMut.mutate()}
          disabled={!documentId || !targetLanguageName.trim() || targetCountryCode.length !== 3 || aiOff || localizeMut.isPending}
        >
          {localizeMut.isPending ? "Localizing…" : "Generate localized draft"}
        </Button>
        {localizeMut.isError && <p className="text-sm text-destructive">{(localizeMut.error as Error).message}</p>}
      </Card>

      {result && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Draft created: {result.targetTitle}</h2>
            <Badge variant={result.passed ? "default" : "destructive"}>
              {result.passed ? "No blocking issues" : "Blocking issues found"}
            </Badge>
          </div>
          <p className="text-sm">
            <Link to={`/app/documents/${result.targetDocumentId}`} className="text-primary underline">
              {result.targetDocumentNumber}
            </Link>{" "}
            — linked to source document #{result.sourceDocumentId}.
          </p>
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
