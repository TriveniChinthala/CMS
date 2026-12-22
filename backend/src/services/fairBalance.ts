import type { TenantDb } from "../db/pg/tenantDb.js";

// ---------------------------------------------------------------------------
// Fair Balance Validator (Step 13)
//
// Locked rule: a document containing an efficacy claim MUST also link every
// safety claim paired to that efficacy claim. The reverse direction is NOT
// enforced — a document can legitimately contain only safety claims (e.g. a
// safety-update mailer). PhRMA Code §6 + 21 CFR 202.1(e).
//
// Called from services/document.ts performTransition INSIDE the existing
// PostgreSQL transaction. Throwing rolls the entire transition back.
// ---------------------------------------------------------------------------

export interface FairBalanceMissingClaim {
  id: number;
  claim_text: string;
}

export interface FairBalanceViolation {
  efficacy_claim_id: number;
  efficacy_claim_text: string;
  required_paired_safety_claim_ids: number[];
  missing_paired_claims: FairBalanceMissingClaim[];
}

export class FairBalanceViolationError extends Error {
  readonly violations: FairBalanceViolation[];
  constructor(violations: FairBalanceViolation[]) {
    super("Document contains efficacy claims without their required paired safety claims.");
    this.name = "FairBalanceViolationError";
    this.violations = violations;
  }
}

export async function validateFairBalance(tdb: TenantDb, documentId: number): Promise<void> {
  // 1. All claims linked to this document.
  const linked = await tdb.all<{ claim_id: number; claim_type: string; claim_text: string }>(
    `SELECT dc.claim_id, c.claim_type, c.claim_text
       FROM document_claims dc
       JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [documentId],
  );
  if (linked.length === 0) return;

  const linkedIds = new Set(linked.map((r) => r.claim_id));
  const efficacyClaims = linked.filter((r) => r.claim_type === "efficacy");
  if (efficacyClaims.length === 0) return;

  const violations: FairBalanceViolation[] = [];

  for (const eff of efficacyClaims) {
    // 2. All safety claims canonically paired to this efficacy claim.
    const pairs = await tdb.all<{ safety_claim_id: number; claim_text: string }>(
      `SELECT cp.safety_claim_id, s.claim_text
         FROM claim_pairings cp
         JOIN claims s ON s.id = cp.safety_claim_id
        WHERE cp.efficacy_claim_id = ?`,
      [eff.claim_id],
    );
    if (pairs.length === 0) continue; // efficacy claim has no required pairings

    const missing = pairs.filter((p) => !linkedIds.has(p.safety_claim_id));
    if (missing.length === 0) continue;

    violations.push({
      efficacy_claim_id: eff.claim_id,
      efficacy_claim_text: eff.claim_text,
      required_paired_safety_claim_ids: pairs.map((p) => p.safety_claim_id),
      missing_paired_claims: missing.map((p) => ({ id: p.safety_claim_id, claim_text: p.claim_text })),
    });
  }

  if (violations.length > 0) throw new FairBalanceViolationError(violations);
}
