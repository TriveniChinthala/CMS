import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { approverLabel, type CrmApprover } from "./use-approvers";

const ANY = "any";

/** Picks the one user who may approve a submission; "Any approver" leaves it open to every eligible reviewer. */
export function ApproverSelect({
  approvers, value, onChange, disabled, id, testId,
}: {
  approvers: CrmApprover[];
  value: number | null;
  onChange: (id: number | null) => void;
  disabled?: boolean;
  id?: string;
  testId?: string;
}) {
  return (
    <Select value={value ? String(value) : ANY} onValueChange={(v) => onChange(v === ANY ? null : Number(v))} disabled={disabled}>
      <SelectTrigger id={id} className="w-full" data-testid={testId} aria-label="Approver">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ANY}>Any approver</SelectItem>
        {approvers.map((a) => (
          <SelectItem key={a.id} value={String(a.id)}>{approverLabel(a)}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
