import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export interface HoldRow { id: number; name: string; reason: string; status: string; item_count?: number }

export interface LegalHoldValue {
  mode: "add" | "remove";
  holdId: number | null;
  /** Create a new hold inline (add mode only) — same required fields as the admin screen. */
  createNew: boolean;
  newName: string;
  newReason: string;
  newDescription: string;
  cascade: boolean;
  /** Remove mode only (M6): mandatory reason, recorded in every audit row. */
  removeReason: string;
}

export const EMPTY_LEGAL_HOLD: LegalHoldValue = {
  mode: "add", holdId: null, createNew: false, newName: "", newReason: "", newDescription: "", cascade: true, removeReason: "",
};

/** Matches the server's HOLD_REMOVAL_REASON_MAX. */
export const HOLD_REMOVAL_REASON_MAX = 1000;

export function holdRemovalReasonValid(reason: string): boolean {
  const r = reason.trim();
  return r !== "" && r.length <= HOLD_REMOVAL_REASON_MAX;
}

export function legalHoldValid(v: LegalHoldValue): boolean {
  if (v.mode === "add" && v.createNew) return v.newName.trim() !== "" && v.newReason.trim() !== "";
  if (v.mode === "remove") return v.holdId != null && holdRemovalReasonValid(v.removeReason);
  return v.holdId != null;
}

/** What removing a document releases with it — shown wherever removal is offered. */
export const HOLD_REMOVAL_CASCADE_NOTE =
  "Linked documents that were added to this hold automatically with it (translations, derivatives, documents " +
  "sharing approved modules) are released too — unless they were added to the hold directly or are still linked " +
  "to another document on it.";

/** Reason for taking items off a hold (M6). */
export function HoldRemovalReasonField({ value, onChange, id = "hold-remove-reason" }: {
  value: string; onChange: (v: string) => void; id?: string;
}) {
  const tooLong = value.trim().length > HOLD_REMOVAL_REASON_MAX;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Reason for removal <span className="text-red-600">*</span></Label>
      <Textarea id={id} rows={2} value={value} onChange={(e) => onChange(e.target.value)} data-testid="input-hold-remove-reason" />
      {tooLong
        ? <p className="text-xs text-red-700">At most {HOLD_REMOVAL_REASON_MAX} characters.</p>
        : <p className="text-xs text-muted-foreground">Recorded in the audit trail for every document released.</p>}
    </div>
  );
}

/** Password re-authentication for taking items off a hold (M6). */
export function HoldRemovalPasswordField({ value, onChange, error, id = "hold-remove-password" }: {
  value: string; onChange: (v: string) => void; error?: string | null; id?: string;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Your password <span className="text-red-600">*</span></Label>
      <Input
        id={id} type="password" autoComplete="current-password" value={value}
        onChange={(e) => onChange(e.target.value)} data-testid="input-hold-remove-password"
      />
      {error
        ? <p className="text-xs text-red-700" data-testid="text-hold-remove-error">{error}</p>
        : <p className="text-xs text-muted-foreground">Re-enter your password to confirm, as for an e-signature.</p>}
    </div>
  );
}

/**
 * Bulk "Apply legal hold…" / "Remove from hold…" (tenant admins). Uses the
 * admin legal-holds API for the list of holds and for inline creation, and the
 * same add + cascade the admin screen uses when the job runs.
 */
export function LegalHoldStep({ value, onChange }: { value: LegalHoldValue; onChange: (v: LegalHoldValue) => void }) {
  const holdsQ = useQuery({
    queryKey: ["admin", "legal-holds"],
    queryFn: () => apiFetch<{ holds: HoldRow[] }>("/api/admin/legal-holds"),
  });
  const holds = (holdsQ.data?.holds ?? []).filter((h) => value.mode === "remove" || h.status === "active");
  const set = (patch: Partial<LegalHoldValue>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-4" data-testid="legal-hold-step">
      <div className="flex gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" name="hold-mode" checked={value.mode === "add"} onChange={() => set({ mode: "add", holdId: null })} />
          Apply legal hold
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name="hold-mode" checked={value.mode === "remove"} onChange={() => set({ mode: "remove", holdId: null, createNew: false })} />
          Remove from hold
        </label>
      </div>
      {holdsQ.isLoading ? (
        <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-4 w-4 animate-spin" /> Loading holds…</p>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="bulk-hold">{value.mode === "add" ? "Active hold" : "Hold"}</Label>
          <select
            id="bulk-hold"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={value.createNew ? "new" : value.holdId ?? ""}
            onChange={(e) => {
              if (e.target.value === "new") set({ createNew: true, holdId: null });
              else set({ createNew: false, holdId: e.target.value ? Number(e.target.value) : null });
            }}
          >
            <option value="">Choose a hold…</option>
            {holds.map((h) => (
              <option key={h.id} value={h.id}>{h.name}{h.status !== "active" ? ` (${h.status})` : ""} — {h.item_count ?? 0} items</option>
            ))}
            {value.mode === "add" && <option value="new">+ Create a new hold…</option>}
          </select>
        </div>
      )}
      {value.mode === "add" && value.createNew && (
        <div className="space-y-2 rounded border p-3">
          <div className="space-y-1">
            <Label htmlFor="new-hold-name">Name <span className="text-red-600">*</span></Label>
            <Input id="new-hold-name" value={value.newName} onChange={(e) => set({ newName: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="new-hold-reason">Reason <span className="text-red-600">*</span></Label>
            <Input id="new-hold-reason" value={value.newReason} onChange={(e) => set({ newReason: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="new-hold-desc">Description</Label>
            <Textarea id="new-hold-desc" rows={2} value={value.newDescription} onChange={(e) => set({ newDescription: e.target.value })} />
          </div>
        </div>
      )}
      {value.mode === "add" && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={value.cascade} onChange={(e) => set({ cascade: e.target.checked })} />
          <span>
            Also hold related documents (translations, derivatives, documents sharing approved modules)
            <span className="block text-xs text-muted-foreground">The result reports how many extra documents this added.</span>
          </span>
        </label>
      )}
      {value.mode === "remove" && (
        <>
          <HoldRemovalReasonField value={value.removeReason} onChange={(removeReason) => set({ removeReason })} />
          <p className="text-xs text-amber-800">
            Removing documents from a hold ends their preservation under it. Each removal is audited.
            {" "}{HOLD_REMOVAL_CASCADE_NOTE} You will confirm with your password on the last step.
          </p>
        </>
      )}
    </div>
  );
}
