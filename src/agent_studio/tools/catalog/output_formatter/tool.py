"""`output_formatter` BaseTool implementation producing validated CMS claim draft payloads."""

from __future__ import annotations

import asyncio
from typing import Any

from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.output_formatter.models import (
    ClaimPiLinkPayload,
    CreateClaimDraftPayload,
    FormattedClaimDraft,
    OutputFormatterConfig,
    OutputFormatterInput,
    OutputFormatterOutput,
    OutputFormatterV1_1Input,
)
from agent_studio.tools.context import ToolContext


def format_claim_drafts(
    config: OutputFormatterConfig,
    data: OutputFormatterInput,
) -> OutputFormatterOutput:
    """Format validated CMS `CreateClaimDraftInput` payloads without touching CMS persistence."""
    if not data.claims and not data.flagged_claims:
        raise ToolInputError("output_formatter requires at least one claim or flagged_claim")

    flagged_by_id: dict[str, list[dict[str, Any]]] = {}
    for item in data.flagged_claims:
        cid = str(item.get("claim_id") or "")
        if cid:
            flagged_by_id.setdefault(cid, []).append(item)

    evidence_by_id = {str(e.get("claim_id")): e for e in data.evidence_results if e.get("claim_id")}
    dup_by_id = {str(d.get("claim_id")): d for d in data.duplicate_results if d.get("claim_id")}
    conflicts_by_id: dict[str, list[dict[str, Any]]] = {}
    for c in data.duplicate_conflicts:
        cid = str(c.get("claim_id") or "")
        if cid:
            conflicts_by_id.setdefault(cid, []).append(c)

    # Document-level checks
    doc_blocking: list[str] = []
    doc_pending: list[str] = []

    cov = data.coverage_result
    cov_summary: dict[str, Any] | None = None
    if cov is None:
        if config.require_complete_coverage:
            doc_pending.append("coverage_validation_missing")
    else:
        cov_summary = {
            "complete": cov.get("complete"),
            "unprocessed_pages": cov.get("unprocessed_pages", []),
            "missing_sections": cov.get("missing_sections", []),
            "truncated": cov.get("truncated", False),
        }
        if config.require_complete_coverage and cov.get("complete") is not True:
            doc_blocking.append("incomplete_coverage")

    saf = data.safety_result
    safety_flags: list[dict[str, Any]] = []
    if saf is None:
        if config.require_safe_content:
            doc_pending.append("safety_check_missing")
    else:
        safety_flags = list(saf.get("flags") or [])
        if config.require_safe_content and (
            saf.get("safe") is not True or saf.get("assessment") == "unsafe"
        ):
            doc_blocking.append("safety_check_failed")

    app = data.approval_result
    approval_summary: dict[str, Any] | None = None
    if app is None:
        if config.require_approval:
            doc_pending.append("human_approval_pending")
    else:
        approval_summary = {
            "status": app.get("status"),
            "outcome": app.get("outcome"),
            "approved": app.get("approved"),
            "decided_by": app.get("decided_by"),
            "decided_at": app.get("decided_at"),
            "comment": app.get("comment"),
        }
        outcome = app.get("outcome")
        if outcome in {"rejected", "expired"}:
            doc_blocking.append(f"approval_{outcome}")
        elif config.require_approval and (outcome != "approved" or app.get("approved") is not True):
            doc_pending.append("human_approval_pending")

    drafts: list[FormattedClaimDraft] = []
    for claim in data.claims:
        blocking = list(doc_blocking)
        pending = list(doc_pending)

        v_flags = flagged_by_id.get(claim.claim_id, [])
        if v_flags or claim.verification_status in {"flagged", "unverifiable"}:
            blocking.append("source_verification_flagged")

        ev = evidence_by_id.get(claim.claim_id)
        pi_links = list(claim.pi_links)
        if ev is None:
            if config.require_evidence:
                blocking.append("missing_evidence_assessment")
        else:
            support = ev.get("support_status")
            if support in {"unsupported", "conflicting", "insufficient_evidence"}:
                blocking.append(f"evidence_{support}")
            elif support == "partially_supported":
                pending.append("evidence_partially_supported")
            if config.require_resolved_grade and ev.get("grade_status") == "unresolved":
                pending.append("evidence_grade_unresolved")
            # Derive integer piLinks from grounded evidence when not explicitly supplied
            if not pi_links:
                seen_sec: set[int] = set()
                for item in ev.get("evidence") or []:
                    sec_id = item.get("pi_section_id")
                    if isinstance(sec_id, int) and sec_id > 0 and sec_id not in seen_sec:
                        seen_sec.add(sec_id)
                        page_ref = f"p.{item['page_number']}" if item.get("page_number") else None
                        pi_links.append(
                            ClaimPiLinkPayload(pi_section_id=sec_id, page_reference=page_ref)
                        )

        dup = dup_by_id.get(claim.claim_id)
        if dup is not None and config.block_on_duplicates:
            if dup.get("status") in {"library_duplicate", "in_run_duplicate"}:
                blocking.append(f"duplicate_{dup.get('status')}")
        if claim.claim_id in conflicts_by_id:
            blocking.append("duplicate_conflict_detected")

        eligibility = "blocked" if blocking else ("pending" if pending else "eligible")
        payload = CreateClaimDraftPayload(
            name=claim.name,
            claimText=claim.claim_text,
            claimType=claim.claim_type,
            brandId=claim.brand_id if claim.brand_id is not None else data.brand_id,
            moleculeId=claim.molecule_id if claim.molecule_id is not None else data.molecule_id,
            indicationId=claim.indication_id
            if claim.indication_id is not None
            else data.indication_id,
            piLinks=pi_links,
            pairedClaimIds=claim.paired_claim_ids,
            textVariations=[t.strip() for t in claim.text_variations if t.strip()],
        )
        claim_doc_id = getattr(claim, "document_id", None) or data.document_id
        source_prov: dict[str, Any] = {
            "document_id": claim_doc_id,
            "page_number": claim.page_number,
            "source_block_ids": claim.source_block_ids,
            "source_quote": claim.source_quote,
            "source_kind": claim.source_kind,
        }
        claim_source_index = getattr(claim, "source_index", None)
        if claim_source_index is not None:
            source_prov["source_index"] = claim_source_index
        drafts.append(
            FormattedClaimDraft(
                claim_id=claim.claim_id,
                draft=payload,
                import_eligibility=eligibility,
                blocking_reasons=list(dict.fromkeys(blocking)),
                pending_reasons=list(dict.fromkeys(pending)),
                source_provenance=source_prov,
                evidence_assessment=ev,
                duplicate_info=dup,
                verification_flags=v_flags,
                coverage_status=cov_summary,
                safety_flags=safety_flags,
                approval_decision=approval_summary,
            )
        )

    # Include any flagged-only claims that were not in `claims` as blocked drafts
    seen_ids = {c.claim_id for c in data.claims}
    for f_item in data.flagged_claims:
        cid = str(f_item.get("claim_id") or "")
        if not cid or cid in seen_ids:
            continue
        seen_ids.add(cid)
        raw_text = str(f_item.get("claim_text") or "").strip()
        raw_type = str(f_item.get("claim_type") or "efficacy")
        if not raw_text:
            raise ToolInputError(f"Flagged claim '{cid}' is missing claim_text")
        payload = CreateClaimDraftPayload(
            claimText=raw_text,
            claimType=raw_type,  # validated by CmsClaimType
            brandId=data.brand_id,
            moleculeId=data.molecule_id,
            indicationId=data.indication_id,
        )
        flagged_prov: dict[str, Any] = {
            "document_id": f_item.get("document_id") or data.document_id,
            "page_number": f_item.get("page_number"),
            "source_block_ids": f_item.get("source_block_ids", []),
            "source_quote": f_item.get("source_quote"),
        }
        if isinstance(f_item.get("source_index"), int) and not isinstance(f_item.get("source_index"), bool):
            flagged_prov["source_index"] = f_item["source_index"]
        drafts.append(
            FormattedClaimDraft(
                claim_id=cid,
                draft=payload,
                import_eligibility="blocked",
                blocking_reasons=list(
                    dict.fromkeys([*doc_blocking, "source_verification_flagged"])
                ),
                pending_reasons=list(dict.fromkeys(doc_pending)),
                source_provenance=flagged_prov,
                verification_flags=[f_item],
                coverage_status=cov_summary,
                safety_flags=safety_flags,
                approval_decision=approval_summary,
            )
        )

    eligible_cnt = sum(1 for d in drafts if d.import_eligibility == "eligible")
    pending_cnt = sum(1 for d in drafts if d.import_eligibility == "pending")
    blocked_cnt = sum(1 for d in drafts if d.import_eligibility == "blocked")
    overall = "blocked" if blocked_cnt > 0 else ("pending" if pending_cnt > 0 else "eligible")

    return OutputFormatterOutput(
        document_id=data.document_id,
        status="draft_payload_only",
        import_executed=False,
        overall_eligibility=overall,
        eligible_count=eligible_cnt,
        pending_count=pending_cnt,
        blocked_count=blocked_cnt,
        drafts=drafts,
        notes=[
            (
                "Validated CMS CreateClaimDraftInput draft payloads only; no CMS "
                "database writes or claim imports performed."
            )
        ],
    )


class OutputFormatterTool(CatalogTool):
    """Format validated CMS claim draft payloads without importing or mutating CMS records."""

    name = "output_formatter"
    version = "1.0.0"
    description = (
        "Format review-ready CMS CreateClaimDraftInput payloads with explicit eligibility gating"
    )
    input_model = OutputFormatterInput
    output_model = OutputFormatterOutput
    config_model = OutputFormatterConfig
    uses_llm = False

    async def run(
        self,
        config: OutputFormatterConfig,
        data: OutputFormatterInput,
        ctx: ToolContext,
    ) -> OutputFormatterOutput:
        return await asyncio.to_thread(format_claim_drafts, config, data)


class OutputFormatterV1_1Tool(CatalogTool):
    """Versioned v1.1.0 preserving explicit per-claim `document_id` and `source_index` provenance."""

    name = "output_formatter"
    version = "1.1.0"
    description = (
        "Format review-ready CMS CreateClaimDraftInput payloads with explicit eligibility "
        "gating and per-claim source provenance"
    )
    input_model = OutputFormatterV1_1Input
    output_model = OutputFormatterOutput
    config_model = OutputFormatterConfig
    uses_llm = False

    async def run(
        self,
        config: OutputFormatterConfig,
        data: OutputFormatterV1_1Input,
        ctx: ToolContext,
    ) -> OutputFormatterOutput:
        return await asyncio.to_thread(format_claim_drafts, config, data)
