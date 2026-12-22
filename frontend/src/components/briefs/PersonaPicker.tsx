import { useQuery } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";

/**
 * Persona cards for the brief wizard's audience step (F2).
 *
 * Renders nothing when the tenant has no active personas, so a tenant that has
 * not configured any sees the free-text audience fields exactly as before. The
 * cards are a HELPER for those fields, not a replacement: picking one fills the
 * specialty input, which is still what the brief stores and what the generator
 * resolves the persona from. That means a persona can be picked and then
 * adjusted, and an existing brief written before personas existed still works.
 */

export interface Persona {
  id: number;
  persona_code: string;
  persona_name: string;
  specialty: string;
  sub_specialty: string | null;
  practice_setting: string | null;
  clinical_depth: string;
  preferred_tone: string;
  terminology_level: string;
}

const DEPTH_TONE: Record<string, string> = {
  basic: "bg-slate-50 text-slate-700 border-slate-200",
  standard: "bg-sky-50 text-sky-700 border-sky-200",
  deep: "bg-indigo-50 text-indigo-700 border-indigo-200",
};

export default function PersonaPicker({
  value, onSelect, disabled,
}: {
  /** The current audience specialty string — a persona is "selected" when it matches. */
  value: string | null;
  onSelect: (persona: Persona) => void;
  disabled?: boolean;
}) {
  const q = useQuery({
    queryKey: ["brief-personas"],
    queryFn: () => apiFetch<{ personas: Persona[] }>("/api/briefs/personas"),
    staleTime: 5 * 60 * 1000,
  });

  const personas = q.data?.personas ?? [];
  if (personas.length === 0) return null;

  const normalise = (s: string) => s.trim().toLowerCase().replace(/s$/, "");
  const selectedCode = personas.find(
    (p) => value && normalise(p.persona_name) === normalise(value),
  )?.persona_code;

  return (
    <div>
      <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium">
        <Users className="h-3.5 w-3.5" /> Audience persona
      </p>
      <p className="mb-2 text-xs text-muted-foreground">
        Picking a persona tells the AI how to pitch the copy — depth, tone and terminology. It never
        changes what is claimed: claims and safety text always come from your approved library.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {personas.map((p) => {
          const selected = p.persona_code === selectedCode;
          return (
            <Card
              key={p.id}
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-pressed={selected}
              onClick={() => { if (!disabled) onSelect(p); }}
              onKeyDown={(e) => {
                if (disabled) return;
                if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(p); }
              }}
              className={`p-3 transition-colors ${
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted/50"
              } ${selected ? "border-primary bg-primary/5" : ""}`}
              data-testid={`persona-card-${p.persona_code}`}
            >
              <div className="text-sm font-medium">{p.persona_name}</div>
              <div className="text-xs text-muted-foreground">
                {p.specialty}
                {p.practice_setting ? ` · ${p.practice_setting}` : ""}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1">
                <span className={`inline-flex items-center rounded border px-1 py-0.5 text-[10px] ${DEPTH_TONE[p.clinical_depth] ?? ""}`}>
                  {p.clinical_depth} depth
                </span>
                <span className="inline-flex items-center rounded border bg-muted px-1 py-0.5 text-[10px]">
                  {p.preferred_tone}
                </span>
                <span className="inline-flex items-center rounded border bg-muted px-1 py-0.5 text-[10px]">
                  {p.terminology_level}
                </span>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
