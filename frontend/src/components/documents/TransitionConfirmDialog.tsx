import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, Loader2, ShieldCheck } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { EDGE_STYLE, type ActionType } from "@/lib/document-stage";
import { cn } from "@/lib/utils";

// Fallback statements - used only when the API row carries no configured
// meaning options (e.g. a stale cached payload). The server is the source of
// truth: available-transitions returns each stage's configured meanings and
// the tenant's intent display labels.
const FALLBACK_MEANINGS: MeaningOption[] = [
  { meaning: "medical_approval",    label: "Medical Approval",    statementText: "I have reviewed and approve this content for medical accuracy" },
  { meaning: "legal_approval",      label: "Legal Approval",      statementText: "I have reviewed and approve for legal compliance" },
  { meaning: "regulatory_approval", label: "Regulatory Approval", statementText: "I have reviewed and approve for regulatory compliance" },
  { meaning: "general",             label: "General Approval",    statementText: "I approve this transition" },
];

const DEFAULT_INTENT_LABELS: Record<IntentKey, string> = {
  approve: "Approve", reject: "Reject", acknowledge: "Acknowledge",
};

export type IntentKey = "approve" | "reject" | "acknowledge";

// CMS-165: a signed "reject" must always mean the document actually gets
// sent back -- so only a send-back transition may be signed "reject", and
// every other transition (forward, withdraw, re_open, escalate) may only be
// signed "approve" or "acknowledge". Mirrored server-side in performTransition.
function allowedIntentsForActionType(actionType: ActionType): IntentKey[] {
  return actionType === "send_back" || actionType === "reject" ? ["reject"] : ["approve", "acknowledge"];
}

export interface MeaningOption {
  meaning: string;
  label: string;
  statementText: string;
}

export interface TransitionConfirmInput {
  transitionId: number;
  actionLabel: string;
  actionType: ActionType;
  toStageId: number;
  toStageName: string;
  requireComment: boolean;
  requireEsignature: boolean;
  // Review flags on to-stage drive the FALLBACK meaning options only -
  // server-configured options (meaningOptions) take precedence.
  toStageIsMedicalReview: boolean;
  toStageIsLegalReview: boolean;
  toStageIsRegulatoryReview: boolean;
  // Stage-configured meanings + tenant intent labels from available-transitions.
  meaningOptions?: MeaningOption[];
  intentLabels?: Partial<Record<IntentKey, string>>;
  // Migration 048: the document is sitting at a parallel multi-reviewer stage,
  // so this submission RECORDS one reviewer's decision. It only moves the
  // document once every mandatory reviewer has decided.
  isParallelStage?: boolean;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId: number;
  documentNumber: string;
  documentTitle: string;
  versionNumber: number;
  versionLabel?: string;
  signerName: string;
  signerEmail: string;
  input: TransitionConfirmInput | null;
  onFairBalanceViolation?: (violations: unknown[]) => void;
  // Step 21: bubble pre-transition content-gate failures to the parent so it
  // can render the "Content Incomplete" dialog.
  onPreTransitionValidation?: (details: {
    missing_assets: boolean;
    missing_claims: boolean;
    destination_stage_name: string;
    document_number: string;
    document_type_label: string | null;
  }) => void;
  /**
   * Submit the decision somewhere other than the document transition endpoint (a CRM email
   * template's workflow). Receives the same body; resolves with an optional toast message. No
   * assignee picker is offered (the workflow's stage roles decide).
   */
  onSubmit?: (body: Record<string, unknown>) => Promise<{ title?: string; description?: string } | void>;
  /** What is being moved, for the texts: "document" (default) or e.g. "template". */
  subjectNoun?: string;
  /**
   * Where the "Assign to" picker gets its people when `onSubmit` is used (a CRM email workflow): the
   * holders of the next stage's role, and whom to preselect. Absent = no picker.
   */
  loadCandidates?: (input: TransitionConfirmInput) => Promise<{ candidates: Candidate[]; suggestedId?: number | null }>;
}

export interface Candidate {
  id: number;
  name: string;
  email: string;
  delegation: { delegate_id: number; delegate_name: string; end_date: string } | null;
}

function humanizeSlug(slug: string): string {
  return slug.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function meaningOptionsForStage(i: TransitionConfirmInput): { value: string; label: string; statement: string }[] {
  // Preferred: server-configured options delivered with available-transitions.
  if (i.meaningOptions && i.meaningOptions.length > 0) {
    const bySlug = new Map(FALLBACK_MEANINGS.map((m) => [m.meaning, m]));
    return i.meaningOptions.map((o) => ({
      value: o.meaning,
      // Some server builds send only { meaning, statementText } without a label,
      // which renders a blank dropdown. Fall back to the known default label for
      // that slug, then a humanized slug, so the Meaning is never empty.
      label: o.label?.trim() || bySlug.get(o.meaning)?.label || humanizeSlug(o.meaning),
      statement: o.statementText,
    }));
  }
  // Fallback: legacy review-flag mapping against the default statements.
  const bySlug = new Map(FALLBACK_MEANINGS.map((m) => [m.meaning, m]));
  const out: { value: string; label: string; statement: string }[] = [];
  const push = (slug: string) => {
    const m = bySlug.get(slug)!;
    out.push({ value: m.meaning, label: m.label, statement: m.statementText });
  };
  if (i.toStageIsMedicalReview)    push("medical_approval");
  if (i.toStageIsLegalReview)      push("legal_approval");
  if (i.toStageIsRegulatoryReview) push("regulatory_approval");
  if (out.length === 0) push("general");
  return out;
}

export function TransitionConfirmDialog({
  open, onOpenChange, documentId, documentNumber, documentTitle, versionNumber, versionLabel,
  signerName, signerEmail, input, onFairBalanceViolation, onPreTransitionValidation,
  onSubmit, subjectNoun = "document", loadCandidates,
}: Props) {
  const SubjectNoun = subjectNoun.charAt(0).toUpperCase() + subjectNoun.slice(1);
  const qc = useQueryClient();
  // The handlers may be new on every parent render; the reset-on-open effect must not re-run (and wipe
  // what the signer typed) because of that, so it reads them through refs.
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const loadCandidatesRef = useRef(loadCandidates);
  loadCandidatesRef.current = loadCandidates;
  const { toast } = useToast();

  const [comment, setComment] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [meaning, setMeaning] = useState<string>("");
  const [intent, setIntent] = useState<"approve" | "reject" | "acknowledge">("approve");
  const [submitting, setSubmitting] = useState(false);

  // Per-person assignment: candidates for the target stage (forward only).
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [delegateChoice, setDelegateChoice] = useState<"self" | "delegate">("self");

  // Live attestation clock - ticks every 30s while dialog open.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!open) return;
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, [open]);

  // Reset state on every open
  useEffect(() => {
    if (open && input) {
      setComment("");
      setPassword("");
      setPasswordError(null);
      const opts = meaningOptionsForStage(input);
      setMeaning(opts[0]?.value ?? "general");
      setIntent(input.actionType === "send_back" || input.actionType === "reject" ? "reject" : "approve");
      setSubmitting(false);
      setNow(new Date());
      setCandidates(null);
      setSelectedCandidateIds([]);
      setDelegateChoice("self");
      // Assignee picker applies to forward transitions only - send-backs
      // always clear the assignee server-side.
      const loadCandidates = loadCandidatesRef.current;
      if (loadCandidates) {
        // A CRM email workflow: forward AND a step back both go to a person of the next stage's role.
        setCandidatesLoading(true);
        loadCandidates(input)
          .then((r) => {
            setCandidates(r.candidates);
            if (r.candidates.length === 1) setSelectedCandidateIds([String(r.candidates[0].id)]);
            else if (r.suggestedId && r.candidates.some((c) => c.id === r.suggestedId)) setSelectedCandidateIds([String(r.suggestedId)]);
          })
          .catch(() => setCandidates([]))
          .finally(() => setCandidatesLoading(false));
      } else if (input.actionType !== "send_back" && !onSubmitRef.current) {
        setCandidatesLoading(true);
        apiFetch<{ action_type: string; candidates: Candidate[]; suggested_id?: number | null }>(
          `/api/documents/${documentId}/transition-candidates?transition_id=${input.transitionId}`,
        )
          .then((r) => {
            setCandidates(r.candidates);
            // The only eligible reviewer, else who had this stage last for this brand: confirm, or change it.
            if (r.candidates.length === 1) setSelectedCandidateIds([String(r.candidates[0].id)]);
            else if (r.suggested_id && r.candidates.some((c) => c.id === r.suggested_id)) setSelectedCandidateIds([String(r.suggested_id)]);
          })
          .catch(() => setCandidates([]))
          .finally(() => setCandidatesLoading(false));
      } else {
        setCandidates([]);
      }
    }
  }, [open, input, documentId]);

  const meaningOptions = useMemo(
    () => (input ? meaningOptionsForStage(input) : []),
    [input],
  );
  const meaningStatement = meaningOptions.find((o) => o.value === meaning)?.statement
    ?? meaningOptions[0]?.statement
    ?? "I approve this transition";
  // The recorded attestation (21 CFR Part 11) must reflect the chosen INTENT,
  // not just the meaning. Approve keeps the meaning's approval-worded statement;
  // reject / acknowledge use intent-appropriate wording so a rejection never
  // records "…approve…".
  const currentStatement =
    intent === "approve"
      ? meaningStatement
      : intent === "reject"
        ? "I have reviewed and do not approve this content."
        : "I acknowledge I have reviewed this content.";
  const intentLabels: Record<IntentKey, string> = {
    ...DEFAULT_INTENT_LABELS,
    ...(input?.intentLabels ?? {}),
  };

  if (!input) return null;

  const style = EDGE_STYLE[input.actionType] ?? EDGE_STYLE.forward;
  const commentValid = !input.requireComment || comment.trim().length > 0;
  const esigValid = !input.requireEsignature || (password.length > 0 && meaning.length > 0);
  const isSendBack = input.actionType === "send_back" || input.actionType === "reject";
  const assigneeRequired = (!isSendBack || !!loadCandidates) && (candidates?.length ?? 0) > 0;
  // The first selected person owns the task; all selected people are emailed.
  const selectedCandidate = candidates?.find((c) => String(c.id) === selectedCandidateIds[0]) ?? null;
  const assigneeValid = !assigneeRequired || selectedCandidateIds.length > 0;
  const canConfirm = commentValid && esigValid && assigneeValid && !submitting && !candidatesLoading;

  async function handleConfirm() {
    if (!input) return;
    setSubmitting(true);
    setPasswordError(null);
    try {
      const body: Record<string, unknown> = { transition_id: input.transitionId };
      if (comment.trim().length > 0) body.comment = comment.trim();
      if (assigneeRequired && selectedCandidate) {
        const assignedUserId =
          delegateChoice === "delegate" && selectedCandidate.delegation
            ? selectedCandidate.delegation.delegate_id
            : selectedCandidate.id;
          body.assigned_user_id = assignedUserId;
          body.notification_user_ids = selectedCandidateIds.map((id) =>
            id === String(selectedCandidate.id) ? assignedUserId : Number(id),
          );
      }
      if (input.requireEsignature) {
        body.esignature = {
          password,
          meaning,
          statement_text: currentStatement,
          intent,
        };
      }
      if (onSubmit) {
        const msg = await onSubmit(body);
        toast({ title: msg?.title ?? `${input.actionLabel} recorded.`, description: msg?.description });
        onOpenChange(false);
        return;
      }
      const res = await apiFetch<{
        approvalCode: string | null;
        toStageId: number;
        parallel?: {
          status: "partial" | "advanced" | "sent_back";
          message: string;
          decided_count: number;
          pending_count: number;
        };
      }>(
        `/api/documents/${documentId}/transition`,
        { method: "POST", body: JSON.stringify(body) },
      );
      // Success path
      if (res.parallel?.status === "partial") {
        // Recorded, not advanced — say so rather than claiming a stage move.
        toast({
          title: "Your review has been recorded.",
          description: res.parallel.message,
        });
      } else if (res.parallel?.status === "sent_back") {
        toast({
          title: "All reviewers have decided.",
          description: res.parallel.message,
        });
      } else if (res.approvalCode) {
        toast({
          title: `Document transitioned to ${input.toStageName}.`,
          description: `Approval code ${res.approvalCode} issued.`,
        });
      } else {
        toast({ title: `Document transitioned to ${input.toStageName}.` });
      }
      onOpenChange(false);
      qc.invalidateQueries({ queryKey: ["document", documentId] });
      qc.invalidateQueries({ queryKey: ["doc-revisions", documentId] });
    } catch (e) {
      const err = e as Error & {
        payload?: {
          error?: string;
          violations?: unknown[];
          // Roadmap #28 — singular, and a different shape from Fair Balance's
          // `violations` array: one document has one linkage verdict.
          violation?: {
            missing_safety_link?: boolean;
            unsubstantiated_claims?: { claim_id: number; claim_text: string }[];
          };
          details?: {
            missing_assets?: boolean; missing_claims?: boolean;
            destination_stage_name?: string; document_number?: string;
            document_type_label?: string | null;
          };
        };
      };
      const msg = err.message;
      // Roadmap #28 — the ISI/PI linkage gate. Surfaced as a specific,
      // actionable toast rather than the generic failure path, because the
      // two remedies are precise: link the PI or an ISI, and substantiate the
      // named claims. `violation` (singular) is its own payload shape,
      // deliberately distinct from Fair Balance's `violations` array.
      if (err.payload?.error === "isi_pi_linkage_violation") {
        const v = err.payload.violation;
        const parts: string[] = [];
        if (v?.missing_safety_link) {
          parts.push("Link this document to its Prescribing Information or to an ISI document.");
        }
        if (v?.unsubstantiated_claims?.length) {
          parts.push(
            `Substantiate ${v.unsubstantiated_claims.length} efficacy claim` +
            `${v.unsubstantiated_claims.length === 1 ? "" : "s"} with a PI section: ` +
            v.unsubstantiated_claims.map((c) => c.claim_text).join("; "),
          );
        }
        onOpenChange(false);
        toast({
          title: "Safety linkage required",
          description: parts.join(" ") || msg,
          variant: "destructive",
        });
        setSubmitting(false);
        return;
      }
      if (err.payload?.error === "fair_balance_violation" && Array.isArray(err.payload.violations)) {
        onOpenChange(false);
        onFairBalanceViolation?.(err.payload.violations);
        setSubmitting(false);
        return;
      }
      // Step 21: pre-transition content-gate failure.
      if (err.payload?.error === "pre_transition_validation_failed" && err.payload.details) {
        const d = err.payload.details;
        onOpenChange(false);
        onPreTransitionValidation?.({
          missing_assets: !!d.missing_assets,
          missing_claims: !!d.missing_claims,
          destination_stage_name: d.destination_stage_name ?? input.toStageName,
          document_number: d.document_number ?? documentNumber,
          document_type_label: d.document_type_label ?? null,
        });
        setSubmitting(false);
        return;
      }
      if (msg === "invalid_credentials") {
        setPasswordError("Incorrect password. Please try again.");
        setSubmitting(false);
        return;
      }
      if (msg === "rate_limited") {
        setPasswordError("Too many attempts. Please wait a minute and try again.");
        setSubmitting(false);
        return;
      }
      // Hard errors close the dialog and surface a toast.
      if (msg.includes("state has changed")) {
        toast({
          title: "Document state has changed",
          description: "Another user moved this document. Refreshing.",
          variant: "destructive",
        });
        onOpenChange(false);
        qc.invalidateQueries({ queryKey: ["document", documentId] });
        qc.invalidateQueries({ queryKey: ["doc-revisions", documentId] });
        return;
      }
      if (msg.includes("not authorized") || msg === "forbidden") {
        toast({
          title: "You no longer have permission",
          description: "Your role assignment has changed.",
          variant: "destructive",
        });
        onOpenChange(false);
        qc.invalidateQueries({ queryKey: ["document", documentId] });
        qc.invalidateQueries({ queryKey: ["doc-revisions", documentId] });
        return;
      }
      toast({ title: "Transition failed", description: msg, variant: "destructive" });
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!submitting) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {input.isParallelStage ? "Submit Review" : `Confirm: ${input.actionLabel}`}
            <span
              className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide font-medium"
              style={{ backgroundColor: style.color + "20", color: style.color }}
            >{style.label}</span>
          </DialogTitle>
          <DialogDescription>
            {input.isParallelStage ? (
              <>
                Record your <span className="font-medium text-foreground">{input.actionLabel}</span>{" "}
                decision on <span className="font-mono">{documentNumber}</span>. This is a parallel
                review stage — the document moves to{" "}
                <span className="font-medium text-foreground">{input.toStageName}</span> only once
                every mandatory reviewer has decided.
              </>
            ) : (
              <>
                Move <span className="font-mono">{documentNumber}</span> to{" "}
                <span className="font-medium text-foreground">{input.toStageName}</span>.
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Per-person assignment - forward transitions with eligible candidates */}
          {(!isSendBack || !!loadCandidates) && (candidatesLoading || assigneeRequired) && (
            <div className="space-y-1.5">
              <Label>Assign to <span className="text-red-600">*</span></Label>
              {candidatesLoading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground h-9">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading eligible assignees…
                </div>
              ) : (
                <>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button type="button" variant="outline" className="w-full justify-between font-normal" data-testid="select-assignee">
                        {selectedCandidateIds.length === 0
                          ? "Select approvers to notify…"
                          : `${selectedCandidateIds.length} approver${selectedCandidateIds.length === 1 ? "" : "s"} selected`}
                        <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-2" align="start">
                      <div className="max-h-56 space-y-1 overflow-y-auto">
                        {(candidates ?? []).map((c) => {
                          const value = String(c.id);
                          const checked = selectedCandidateIds.includes(value);
                          return (
                            <Label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 font-normal hover:bg-accent">
                              <Checkbox
                                checked={checked}
                                onCheckedChange={() => {
                                  setSelectedCandidateIds((current) => checked
                                    ? current.filter((id) => id !== value)
                                    : [...current, value]);
                                  if (value === selectedCandidateIds[0]) setDelegateChoice("self");
                                }}
                              />
                              <span>{c.name}{c.delegation ? " (out of office)" : ""}</span>
                            </Label>
                          );
                        })}
                      </div>
                    </PopoverContent>
                  </Popover>
                  <p className="text-xs text-muted-foreground">
                    Only this person (or their delegate) will see the task in {input.toStageName}.
                    All selected approvers receive an email. The first selected approver (or their delegate) owns the task in {input.toStageName}.
                  </p>
                  {/* Inline delegation choice */}
                  {selectedCandidate?.delegation && (
                    <div className="mt-2 border rounded-md p-3 bg-amber-50/60 space-y-2">
                      <p className="text-xs text-amber-900">
                        {selectedCandidate.name} is out of office and has delegated to{" "}
                        <span className="font-medium">{selectedCandidate.delegation.delegate_name}</span>{" "}
                        until {selectedCandidate.delegation.end_date}.
                      </p>
                      <RadioGroup
                        value={delegateChoice}
                        onValueChange={(v) => setDelegateChoice(v as "self" | "delegate")}
                        className="space-y-1"
                      >
                        <Label className="flex items-center gap-1.5 cursor-pointer font-normal text-xs">
                          <RadioGroupItem value="delegate" data-testid="radio-assign-delegate" />
                          Assign to {selectedCandidate.delegation.delegate_name} (delegate)
                        </Label>
                        <Label className="flex items-center gap-1.5 cursor-pointer font-normal text-xs">
                          <RadioGroupItem value="self" data-testid="radio-assign-self" />
                          Assign to {selectedCandidate.name} anyway
                        </Label>
                      </RadioGroup>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Comment section - always shown; required only when require_comment */}
          <div className="space-y-1.5">
            <Label htmlFor="tx-comment">
              {input.requireComment
                ? <>Comment <span className="text-red-600">*</span></>
                : <>Comment <span className="text-muted-foreground font-normal">(optional)</span></>}
            </Label>
            <Textarea
              id="tx-comment"
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={input.actionType === "send_back"
                ? "Explain what needs to be revised before this can be approved."
                : "Add context for the next reviewer."}
            />
          </div>

          {/* eSignature section - only when require_esignature */}
          {input.requireEsignature && (
            <div className="space-y-4 border border-amber-300 rounded-md p-4 bg-amber-50">
              <div className="flex items-center gap-2 text-sm font-medium text-amber-950">
                <ShieldCheck className="h-4 w-4" /> Electronic Signature (21 CFR Part 11)
              </div>

              {/* Password */}
              <div className="space-y-1.5">
                <Label htmlFor="tx-password">Password <span className="text-red-600">*</span></Label>
                <Input
                  id="tx-password"
                  type="password"
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setPasswordError(null); }}
                  autoComplete="current-password"
                />
                {passwordError && (
                  <p className="text-xs text-red-600 flex items-center gap-1">
                    <AlertTriangle className="h-3 w-3" /> {passwordError}
                  </p>
                )}
              </div>

              {/* Meaning */}
              <div className="space-y-1.5">
                <Label>Meaning of Signature <span className="text-red-600">*</span></Label>
                <Select value={meaning} onValueChange={setMeaning} disabled={meaningOptions.length === 1}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {meaningOptions.map((o) => (
                      <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Intent */}
              <div className="space-y-1.5">
                <Label>Intent</Label>
                <RadioGroup
                  value={intent}
                  onValueChange={(v) => setIntent(v as IntentKey)}
                  className="flex gap-4"
                >
                  {(input ? allowedIntentsForActionType(input.actionType) : []).map((v) => (
                    <Label key={v} className="flex items-center gap-1.5 cursor-pointer font-normal">
                      <RadioGroupItem value={v} /> {intentLabels[v]}
                    </Label>
                  ))}
                </RadioGroup>
              </div>

              {/* Attestation block */}
              <div className="text-xs space-y-1 border-t border-amber-300 pt-3 text-amber-950">
                <div className="font-semibold uppercase tracking-wide text-[10px]">Attestation</div>
                <div><span className="text-muted-foreground">Signer:</span> {signerName} &lt;{signerEmail}&gt;</div>
                <div><span className="text-muted-foreground">{SubjectNoun}:</span> {documentNumber} - {documentTitle}</div>
                <div><span className="text-muted-foreground">Version:</span> v{versionLabel ?? versionNumber}</div>
                <div><span className="text-muted-foreground">Date/Time:</span> {now.toLocaleString()}</div>
                <div className="italic mt-2 border-l-2 border-amber-500 pl-2">"{currentStatement}"</div>
              </div>
            </div>
          )}

          {/* Simple confirmation - neither comment nor esig required */}
          {!input.requireComment && !input.requireEsignature && (
            <Alert>
              <AlertDescription className="text-sm">
                {isSendBack
                  ? `This action will send the ${subjectNoun} back. No signature is required — you may optionally add a comment above for the audit trail.`
                  : `This action will move the ${subjectNoun} forward. No signature is required — you may optionally add a comment above for the audit trail.`}
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={!canConfirm} className={cn(submitting && "opacity-80")}>
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            {input.isParallelStage ? "Submit Review" : "Confirm Transition"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
