// ---------------------------------------------------------------------------
// Harvest extension — create a reviewed batch of harvested claims in one call.
//
// What "in one go" does and does not mean here.
//
// It means the reviewer ticks the claims they want, fixes wording, PI links and
// pairings on screen, and presses one button. It does NOT mean approval: every
// claim lands through acceptHarvestedClaim -> createClaimDraft as an ordinary
// DRAFT, and the optional submit step goes through submitClaimForReview — the
// same two gates (a PI section link; a paired safety claim for efficacy) the
// manual Claims Library enforces. Approval stays with Medical, behind its own
// re-authentication; nothing in this file can reach it.
//
// Per-item outcomes, not all-or-nothing. A batch of 25 where one efficacy
// claim has no safety pairing should create the other 24 and say exactly which
// one was refused and why, the way bulk document jobs report per-row results.
// Each item runs in its own transaction so a failure rolls back only that item.
//
// In-batch pairing. An efficacy claim and the safety claim harvested alongside
// it are both new drafts, so the manual form's "paired claim must be approved"
// rule cannot apply to that pair. It does not need to: approval never inspects
// pairing, and linking an efficacy claim to a document already handles a
// not-yet-approved safety partner by warning and skipping it. What the pair
// buys is that the efficacy claim clears the submit gate, so Medical sees both
// together.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  submitClaimForReview,
  validatePairedClaims,
  validatePiSectionLinksForBrand,
} from "../claimLibrary.js";
import { HarvestAcceptError, acceptHarvestedClaim } from "./claims-harvest.js";

export const MAX_HARVEST_BATCH = 100;
const CLAIM_TYPES = ["efficacy", "safety", "mechanism", "patient_population", "comparative", "economic"];

export interface HarvestBatchItem {
  /** Opaque id from the client, echoed back so results map to rows. */
  client_id: string;
  claim_text: string;
  claim_type: string;
  pi_section_links: { pi_section_id: number; page_reference?: string | null }[];
  /** Approved library claims to pair with. */
  paired_claim_ids: number[];
  /** Other items in this batch to pair with (efficacy <-> safety only). */
  paired_with_client_ids: string[];
  source_page?: number | null;
  /** Move to under_review after creating. Subject to the normal gates. */
  submit?: boolean;
}

export interface HarvestBatchItemResult {
  client_id: string;
  ok: boolean;
  claim_id?: number;
  /** In-batch pairs actually written (claim ids). */
  paired_with?: number[];
  submitted?: boolean;
  /** Why the claim was not created. */
  error?: string;
  /** Created, but could not be submitted — and why. */
  submit_error?: string;
}

export type RunInTx = <T>(fn: (tdb: TenantDb) => Promise<T>) => Promise<T>;

export function parseBatchItems(raw: unknown): HarvestBatchItem[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "items must be a non-empty array" };
  if (raw.length > MAX_HARVEST_BATCH) return { error: `at most ${MAX_HARVEST_BATCH} claims per batch` };
  const ids = new Set<string>();
  const out: HarvestBatchItem[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const clientId = String(r?.client_id ?? "").trim();
    if (!clientId) return { error: "every item needs a client_id" };
    if (ids.has(clientId)) return { error: `duplicate client_id ${clientId}` };
    ids.add(clientId);
    const nums = (v: unknown): number[] =>
      Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isFinite(n) && n > 0))] : [];
    const links = Array.isArray(r.pi_section_links) ? (r.pi_section_links as Record<string, unknown>[]) : [];
    const seenSec = new Set<number>();
    const piLinks: HarvestBatchItem["pi_section_links"] = [];
    for (const l of links) {
      const id = Number(l?.pi_section_id);
      if (!Number.isFinite(id) || seenSec.has(id)) continue;
      seenSec.add(id);
      piLinks.push({ pi_section_id: id, page_reference: l.page_reference == null ? null : String(l.page_reference).slice(0, 120) });
    }
    out.push({
      client_id: clientId,
      claim_text: String(r.claim_text ?? ""),
      claim_type: String(r.claim_type ?? ""),
      pi_section_links: piLinks,
      paired_claim_ids: nums(r.paired_claim_ids),
      paired_with_client_ids: Array.isArray(r.paired_with_client_ids) ? [...new Set(r.paired_with_client_ids.map(String))] : [],
      source_page: r.source_page == null ? null : Number(r.source_page) || null,
      submit: r.submit === true,
    });
  }
  return out;
}

export async function createHarvestBatch(args: {
  userId: number;
  document: { id: number; brand_id: number | null; molecule_id: number | null };
  items: HarvestBatchItem[];
  runInTx: RunInTx;
}): Promise<HarvestBatchItemResult[]> {
  const { document: doc, items, runInTx, userId } = args;
  const results = new Map<string, HarvestBatchItemResult>();
  const byClient = new Map(items.map((i) => [i.client_id, i]));

  // Phase 1 — create each claim as a draft, with its PI links and library pairings.
  for (const it of items) {
    try {
      const claimId = await runInTx(async (tdb) => {
        const text = it.claim_text.trim();
        if (!text) throw new HarvestAcceptError("claim_text is required");
        if (!CLAIM_TYPES.includes(it.claim_type)) throw new HarvestAcceptError("invalid claim_type");
        const piCheck = await validatePiSectionLinksForBrand(tdb, doc.brand_id, it.pi_section_links);
        if (!piCheck.ok) throw new HarvestAcceptError(piCheck.error);
        const pairCheck = await validatePairedClaims(tdb, it.claim_type, doc.brand_id, it.paired_claim_ids);
        if (!pairCheck.ok) throw new HarvestAcceptError(pairCheck.error);
        return acceptHarvestedClaim(tdb, {
          claimText: text,
          claimType: it.claim_type,
          brandId: doc.brand_id,
          moleculeId: doc.molecule_id,
          piLinks: it.pi_section_links,
          pairedClaimIds: it.paired_claim_ids,
          sourceDocumentId: doc.id,
          sourceLabel: it.source_page ? `harvested from p.${it.source_page}` : null,
        }, userId);
      });
      results.set(it.client_id, { client_id: it.client_id, ok: true, claim_id: claimId });
    } catch (e) {
      results.set(it.client_id, { client_id: it.client_id, ok: false, error: (e as Error).message });
    }
  }

  // Phase 2 — in-batch pairs, only between two claims that were both created
  // and are an efficacy/safety couple. Anything else is reported, not guessed.
  const written = new Set<string>();
  for (const it of items) {
    const me = results.get(it.client_id);
    if (!me?.ok) continue;
    for (const otherId of it.paired_with_client_ids) {
      const other = results.get(otherId);
      const otherItem = byClient.get(otherId);
      if (!other?.ok || !otherItem) continue;
      const couple =
        (it.claim_type === "efficacy" && otherItem.claim_type === "safety") ||
        (it.claim_type === "safety" && otherItem.claim_type === "efficacy");
      if (!couple) continue;
      const [eff, saf] = it.claim_type === "efficacy" ? [me.claim_id!, other.claim_id!] : [other.claim_id!, me.claim_id!];
      const key = `${eff}:${saf}`;
      if (written.has(key)) continue;
      written.add(key);
      await runInTx(async (tdb) => {
        const have = await tdb.get<{ id: number }>(
          "SELECT id FROM claim_pairings WHERE efficacy_claim_id = ? AND safety_claim_id = ?", [eff, saf],
        );
        if (!have) {
          await tdb.run(
            "INSERT INTO claim_pairings (efficacy_claim_id, safety_claim_id, pairing_reason) VALUES (?, ?, ?)",
            [eff, saf, "paired during harvest review"],
          );
        }
      });
      me.paired_with = [...(me.paired_with ?? []), other.claim_id!];
      other.paired_with = [...(other.paired_with ?? []), me.claim_id!];
    }
  }

  // Phase 3 — optional submit, through the one shared gate.
  for (const it of items) {
    const r = results.get(it.client_id);
    if (!r?.ok || !it.submit) continue;
    const outcome = await runInTx((tdb) => submitClaimForReview(tdb, r.claim_id!));
    if (outcome.ok) r.submitted = true;
    else r.submit_error = outcome.error;
  }

  return items.map((i) => results.get(i.client_id)!);
}
