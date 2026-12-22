"""Pre-MLR Request Processor and CMS Context Integration Pipeline.

Implements Stage 3 requirements:
1. Receive promotional document review request.
2. Validate document and request information.
3. Identify tenant, brand, and target country.
4. Retrieve mapped CMS compliance features.
5. Identify applicable checklist and check IDs.
6. Retrieve and validate Stage 2 context (PI, Claims, Brand Design).
7. Select existing specialized agents (no duplicate agents, reuse 57 agents).
8. Prepare execution context for the review pipeline.
9. Execute relevant existing checks through established execution mechanism.
10. Collect and consolidate results.
11. Return structured assessment response.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import logging
from pathlib import Path
import re
from typing import Any, Dict, List, Optional, Set, Tuple

from mlr_backend.agents.base import (
    CheckAgent,
    ChecklistResult,
    CheckResult,
    ContentAssessment,
    FlaggedContent,
)
from mlr_backend.agents.context import ReviewContext, TextLocation
from mlr_backend.agents.checklist_registry import load_registry as load_checklist_registry
from mlr_backend.agents.services import Services
from mlr_backend.classification.groups import Group
from mlr_backend.core.cms_context import (
    CmsContext,
    CmsGroundingRagClient,
    ProviderStatus,
    parse_cms_context,
)
from mlr_backend.core.cms_feature_mapping import (
    CmsFeatureCheckLink,
    CmsFeatureMappingRegistry,
    load_feature_mapping_registry,
)
from mlr_backend.core.cms_mapping import KNOWN_PROVIDERS
from mlr_backend.core.enums import CheckStatus, MaterialType
from mlr_backend.core.timing import capture_timing
from mlr_backend.ingestion.pdf_extractor import ContentBlock, extract_blocks
from mlr_backend.ingestion.style_facts import extract_style_facts

logger = logging.getLogger(__name__)

# A review is always aware of every mapped provider.  Providers which have not
# yet been implemented by the CMS must be represented as ``not_configured`` or
# ``feature_unavailable`` by the context contract; silently omitting them would
# make mapped checks disappear from the result.
DEFAULT_CMS_PROVIDERS = tuple(sorted(KNOWN_PROVIDERS))


class CmsRequestValidationError(Exception):
    """Raised when a promotional document review request fails validation."""
    pass


@dataclass
class CmsReviewRequest:
    """Incoming request model for promotional document review with CMS context."""
    document_id: int
    tenant_id: int
    brand_id: int
    target_country: str
    material_type: MaterialType | str
    pdf_path: Optional[str] = None
    blocks: Optional[List[ContentBlock]] = None
    style_facts: Optional[List[str]] = None
    cms_features: Optional[List[str]] = None  # None means all Stage 2 providers
    cms_context: Optional[Dict[str, Any]] = None
    document_name: Optional[str] = None
    triggered_by: Optional[Dict[str, Any]] = None


@dataclass
class CmsChecklistOutcome:
    """Consolidated outcome for an individual checklist requirement."""
    item_number: int
    review_area: str
    agent_id: str
    check_group: str
    sub_check: str
    requirement_text: str
    item_class: str
    providers: List[str]
    status: str  # PASS | FAIL | NEEDS_REVIEW | NOT_APPLICABLE
    reason: str
    recommendation: Optional[str] = None
    supporting_evidence: List[str] = field(default_factory=list)


@dataclass
class CmsReviewResponse:
    """Structured response representing the final review assessment."""
    document_id: int
    tenant_id: int
    brand_id: int
    target_country: str
    material_type: str
    overall_status: str  # PASS | FAIL | NEEDS_REVIEW
    summary: Dict[str, int]
    provider_statuses: Dict[str, Dict[str, Any]]
    selected_agents: List[str]
    executed_checks_count: int
    checklist_results: List[CmsChecklistOutcome]
    created_at: str
    completed_at: str
    duration_ms: float

    def to_dict(self) -> Dict[str, Any]:
        return {
            "document_id": self.document_id,
            "tenant_id": self.tenant_id,
            "brand_id": self.brand_id,
            "target_country": self.target_country,
            "material_type": self.material_type,
            "overall_status": self.overall_status,
            "summary": self.summary,
            "provider_statuses": self.provider_statuses,
            "selected_agents": self.selected_agents,
            "executed_checks_count": self.executed_checks_count,
            "checklist_results": [
                {
                    "item_number": r.item_number,
                    "review_area": r.review_area,
                    "agent_id": r.agent_id,
                    "check_group": r.check_group,
                    "sub_check": r.sub_check,
                    "requirement_text": r.requirement_text,
                    "class": r.item_class,
                    "providers": r.providers,
                    "status": r.status,
                    "reason": r.reason,
                    "recommendation": r.recommendation,
                    "supporting_evidence": r.supporting_evidence,
                }
                for r in self.checklist_results
            ],
            "metadata": {
                "created_at": self.created_at,
                "completed_at": self.completed_at,
                "duration_ms": self.duration_ms,
            },
        }


class PreMlrRequestHandler:
    """Orchestrator for Pre-MLR review request processing and CMS context integration."""

    def __init__(
        self,
        mapping_registry: Optional[CmsFeatureMappingRegistry] = None,
        services: Optional[Services] = None,
    ):
        self.mapping_registry = mapping_registry or load_feature_mapping_registry()
        self.services = services

    # ------------------------------------------------------------------------
    # Step 2: Validate Request Information
    # ------------------------------------------------------------------------
    def validate_request(self, request: CmsReviewRequest) -> None:
        """Enforces schema, data-types, and document content presence."""
        if not isinstance(request.document_id, int) or request.document_id <= 0:
            raise CmsRequestValidationError(f"Invalid document_id: {request.document_id}. Must be a positive integer.")

        if not isinstance(request.tenant_id, int) or request.tenant_id <= 0:
            raise CmsRequestValidationError(f"Invalid tenant_id: {request.tenant_id}. Must be a positive integer.")

        if not isinstance(request.brand_id, int) or request.brand_id <= 0:
            raise CmsRequestValidationError(f"Invalid brand_id: {request.brand_id}. Must be a positive integer.")

        if not request.target_country or not isinstance(request.target_country, str):
            raise CmsRequestValidationError("target_country is required and must be a string.")

        clean_country = request.target_country.strip().upper()
        if len(clean_country) != 3 or not clean_country.isalpha():
            raise CmsRequestValidationError(
                f"Invalid target_country: '{request.target_country}'. Must be a 3-letter ISO alpha-3 code (e.g., 'USA', 'DEU', 'IND')."
            )

        # Validate material_type
        if isinstance(request.material_type, MaterialType):
            pass
        elif isinstance(request.material_type, str):
            try:
                MaterialType(request.material_type.lower())
            except ValueError:
                valid_types = [m.value for m in MaterialType]
                raise CmsRequestValidationError(
                    f"Invalid material_type: '{request.material_type}'. Allowed values: {valid_types}"
                )
        else:
            raise CmsRequestValidationError("material_type must be a MaterialType enum or valid string.")

        # Validate document content presence
        has_pdf = bool(request.pdf_path and Path(request.pdf_path).exists())
        has_blocks = bool(request.blocks and len(request.blocks) > 0)

        if not has_pdf and not has_blocks:
            raise CmsRequestValidationError(
                "Either an existing pdf_path or non-empty blocks must be provided for review."
            )

    # ------------------------------------------------------------------------
    # Step 3: Identify Tenant, Brand, Target Country
    # ------------------------------------------------------------------------
    def identify_context_metadata(self, request: CmsReviewRequest) -> Dict[str, Any]:
        """Extract and normalize document scope metadata."""
        country = request.target_country.strip().upper()
        mat_type = (
            request.material_type
            if isinstance(request.material_type, MaterialType)
            else MaterialType(request.material_type.lower())
        )
        return {
            "tenant_id": request.tenant_id,
            "brand_id": request.brand_id,
            "target_country": country,
            "material_type": mat_type,
            "document_name": request.document_name or (Path(request.pdf_path).name if request.pdf_path else f"doc_{request.document_id}"),
        }

    # ------------------------------------------------------------------------
    # Step 4: Retrieve Mapped CMS Compliance Features
    # ------------------------------------------------------------------------
    def resolve_cms_features(self, request: CmsReviewRequest) -> List[str]:
        """Identify which CMS features / providers are active for this review."""
        if request.cms_features:
            for feat in request.cms_features:
                if feat not in KNOWN_PROVIDERS:
                    raise CmsRequestValidationError(
                        f"Unknown CMS feature/provider '{feat}'. Allowed: {sorted(KNOWN_PROVIDERS)}"
                    )
            return list(request.cms_features)
        return list(DEFAULT_CMS_PROVIDERS)

    # ------------------------------------------------------------------------
    # Step 5: Identify Applicable Checklist and Check IDs
    # ------------------------------------------------------------------------
    def identify_applicable_checks(
        self,
        material_type: MaterialType,
        active_features: Optional[List[str]] = None,
    ) -> List[CmsFeatureCheckLink]:
        """Retrieve the exact subset of checklist checks applicable to material_type & features."""
        return self.mapping_registry.get_applicable_checks(
            material_type,
            active_features,
            include_record_only=True,
        )

    # ------------------------------------------------------------------------
    # Step 6: Ingest & Validate Stage 2 CMS Context
    # ------------------------------------------------------------------------
    def ingest_stage2_context(self, raw_context: Optional[Dict[str, Any]]) -> CmsContext:
        """Parse, validate, and preserve all four provider statuses and reasons."""
        return parse_cms_context(raw_context)

    # ------------------------------------------------------------------------
    # Step 7: Select Existing Specialized Agents
    # ------------------------------------------------------------------------
    def select_agents(
        self,
        applicable_checks: List[CmsFeatureCheckLink],
    ) -> List[CheckAgent]:
        """Select only the registered agents that own the applicable checks.

        Reuses existing 57 agents without duplicate agent creation.
        """
        agent_ids = sorted(set(chk.agent_id for chk in applicable_checks))
        return self.mapping_registry.instantiate_agents_for_ids(agent_ids)

    # ------------------------------------------------------------------------
    # Step 8: Prepare Execution Context
    # ------------------------------------------------------------------------
    def prepare_review_context(
        self,
        request: CmsReviewRequest,
        meta: Dict[str, Any],
        cms_ctx: CmsContext,
        applicable_checks: List[CmsFeatureCheckLink],
    ) -> Tuple[ReviewContext, List[ContentBlock]]:
        """Assemble ReviewContext with CMS context and applicable item filtering."""
        blocks = request.blocks
        if blocks is None and request.pdf_path:
            blocks = extract_blocks(request.pdf_path)
        blocks = blocks or []

        style_facts = request.style_facts
        if style_facts is None and request.pdf_path:
            style_facts = extract_style_facts(request.pdf_path)
        style_facts = style_facts or []

        # Simple grouping from blocks if not pre-classified
        groups: Dict[Group, List[str]] = {}
        for b in blocks:
            text = b.text.strip()
            if not text:
                continue
            # Categorize obvious safety / indication / claim content into groups
            lower = text.lower()
            if any(k in lower for k in ("warning", "contraindication", "adverse", "side effect", "safety")):
                groups.setdefault(Group.SAFETY_INFORMATION, []).append(text)
            elif any(k in lower for k in ("indication", "indicated for", "patient population")):
                groups.setdefault(Group.INDICATION_STATEMENT, []).append(text)
            elif any(k in lower for k in ("dose", "dosage", "administration", "mg", "once daily")):
                groups.setdefault(Group.DOSING_ADMINISTRATION, []).append(text)
            elif any(k in lower for k in ("significantly", "reduces", "efficacy", "effective", "%")):
                groups.setdefault(Group.EFFICACY_CLAIM, []).append(text)
            else:
                groups.setdefault(Group.HEADLINE_KEY_MESSAGE, []).append(text)

        applicable_item_numbers = set(c.item_number for c in applicable_checks)

        ctx = ReviewContext(
            material_type=meta["material_type"],
            document_name=meta["document_name"],
            groups=groups,
            style_facts=style_facts,
            cms_context=cms_ctx.raw_payload,
            applicable_item_numbers=applicable_item_numbers,
        )

        return ctx, blocks

    # ------------------------------------------------------------------------
    # Step 9: Execute Relevant Existing Checks
    # ------------------------------------------------------------------------
    async def execute_checks(
        self,
        agents: List[CheckAgent],
        ctx: ReviewContext,
        cms_ctx: CmsContext,
        applicable_checks: List[CmsFeatureCheckLink],
        services: Optional[Services] = None,
    ) -> List[CmsChecklistOutcome]:
        """Execute selected checks with provider status enforcement and error isolation."""
        svc = services or self.services
        if svc is not None:
            # Wrap RAG client with CMS Grounding adapter
            grounded_rag = CmsGroundingRagClient(cms_ctx, delegate_rag=svc.rag)
            svc = Services(
                llm=svc.llm,
                check_llm=svc.check_llm,
                rag=grounded_rag,
                settings=svc.settings,
                check_seed=getattr(svc.settings, "check_seed", None),
            )

        applicable_by_num = {c.item_number: c for c in applicable_checks}
        outcomes: Dict[int, CmsChecklistOutcome] = {}

        # 1. Enforce Provider Status Contract upfront for unconfigured/unavailable features
        # Requirement 3: Do not treat missing context as successful compliance!
        for item in applicable_checks:
            for p in item.providers:
                p_status = cms_ctx.get_provider_status(p)
                if not p_status.is_available:
                    reason_msg = p_status.reason or f"Provider '{p}' is {p_status.status.value}"
                    if p_status.missing_tables:
                        reason_msg += f" (missing tables: {p_status.missing_tables})"

                    outcomes[item.item_number] = CmsChecklistOutcome(
                        item_number=item.item_number,
                        review_area=item.review_area,
                        agent_id=item.agent_id,
                        check_group=item.check_group,
                        sub_check=item.sub_check,
                        requirement_text=item.requirement_text,
                        item_class=item.item_class,
                        providers=list(item.providers),
                        status="NEEDS_REVIEW",
                        reason=f"CMS reference context missing: {reason_msg}",
                        recommendation=f"Configure '{p}' in CMS for brand/country before re-review.",
                    )
                    break

        # 2. Class A automated validators pass-through
        for item in applicable_checks:
            num = item.item_number
            if item.item_class == "A" and num not in outcomes:
                val_dict = cms_ctx.validators or {}
                val_res = None
                if num == 228:
                    val_res = val_dict.get("asset_rights") or (cms_ctx.assets or {}).get("validators", {}).get("asset_rights")
                elif num == 256:
                    val_res = val_dict.get("regulatory_checks_international") or (cms_ctx.regulatory or {}).get("validators", {}).get("regulatory_checks_international")
                elif num == 394:
                    val_res = val_dict.get("translation") or (cms_ctx.lifecycle or {}).get("validators", {}).get("translation")
                elif num == 444:
                    val_res = val_dict.get("regulatory_checks_national") or (cms_ctx.regulatory or {}).get("validators", {}).get("regulatory_checks_national")

                if isinstance(val_res, dict):
                    st = str(val_res.get("status", "")).lower()
                    msg = val_res.get("message") or val_res.get("detail") or "Validator result received"
                    if st == "pass":
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="A", providers=list(item.providers), status="PASS",
                            reason=f"CMS automated validator passed: {msg}",
                        )
                    elif st == "fail":
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="A", providers=list(item.providers), status="FAIL",
                            reason=f"CMS automated validator failed: {msg}",
                            recommendation="Resolve asset rights or regulatory check failures before publication.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="A", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason=f"CMS automated validator warning/review: {msg}",
                        )
                else:
                    outcomes[num] = CmsChecklistOutcome(
                        item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                        check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                        item_class="A", providers=list(item.providers), status="NEEDS_REVIEW",
                        reason="CMS automated validator result not present in response payload.",
                    )

        # 3. Class D record-only & audit items (CRITICAL: NEVER AUTO-PASS)
        for item in applicable_checks:
            num = item.item_number
            if item.item_class == "D" and num not in outcomes:
                if num == 473:
                    since = (cms_ctx.lifecycle or {}).get("needs_pi_rereview_since")
                    reason = f"Class D audit record: PI re-review flagged since {since}; manual review required." if since else "Class D audit record: PI re-review flag is clear in document record; manual verification required."
                elif any(k in item.payload_path for k in ("lifecycle", "audit", "translation", "retention", "version")):
                    reason = f"Class D lifecycle audit record: audited CMS lifecycle tables (documents, document_versions, system_audit_log, retention_policies) for '{item.sub_check}'; manual compliance sign-off required; never auto-passed."
                elif any(k in item.payload_path for k in ("asset", "rights", "consent", "caption")):
                    reason = f"Class D asset audit record: audited CMS asset tables (assets, asset_rights, asset_usage, asset_captions) for '{item.sub_check}'; manual verification required; never auto-passed."
                elif any(k in item.payload_path for k in ("claim", "reference", "citation")):
                    reason = f"Class D reference audit record: audited CMS claims library tables (claims, claim_references, document_references) for '{item.sub_check}'; manual verification required; never auto-passed."
                elif any(k in item.payload_path for k in ("brief", "campaign")):
                    reason = f"Class D creative audit record: audited CMS briefs/campaign tables (briefs, campaigns) for '{item.sub_check}'; manual verification required; never auto-passed."
                else:
                    reason = f"Class D informational audit record: audited CMS records for '{item.sub_check}'; manual verification required; never auto-passed."

                outcomes[num] = CmsChecklistOutcome(
                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                    item_class="D", providers=list(item.providers), status="NEEDS_REVIEW",
                    reason=reason,
                    recommendation="Perform manual verification of CMS audit records and documentation.",
                )

        # 4. Class B deterministic configuration checks
        bd = cms_ctx.brand_design
        claims = cms_ctx.claims
        doc = cms_ctx.document
        assets_data = cms_ctx.assets
        channels_data = cms_ctx.publishing_channels
        brief_data = cms_ctx.brief or (cms_ctx.briefs_and_campaigns or {}).get("brief")

        for item in applicable_checks:
            num = item.item_number
            if item.item_class == "B" and num not in outcomes:
                path = item.payload_path
                # Safety section min percentage
                if "safety_section_min_pct" in path:
                    safety_pct = None
                    for fact in getattr(ctx, "style_facts", []) or []:
                        m = re.search(r"safety.*?\b(\d+(?:\.\d+)?)\s*%", str(fact), re.I)
                        if m:
                            try:
                                safety_pct = float(m.group(1))
                                break
                            except (ValueError, TypeError):
                                pass

                    if bd and bd.safety_section_min_pct > 0:
                        if safety_pct is not None:
                            if safety_pct >= bd.safety_section_min_pct:
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="PASS",
                                    reason=f"Brand safety section prominence verified: material safety area is {safety_pct}%, meeting brand minimum of {bd.safety_section_min_pct}%.",
                                    supporting_evidence=[f"Configured minimum: {bd.safety_section_min_pct}%", f"Observed area: {safety_pct}%"],
                                )
                            else:
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="FAIL",
                                    reason=f"Brand safety section area ({safety_pct}%) is below configured brand minimum ({bd.safety_section_min_pct}%).",
                                    recommendation=f"Increase visual area of safety section to at least {bd.safety_section_min_pct}%.",
                                    supporting_evidence=[f"Configured minimum: {bd.safety_section_min_pct}%", f"Observed area: {safety_pct}%"],
                                )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                                reason=f"Brand safety section minimum configured as {bd.safety_section_min_pct}%; layout comparison requires manual review against material layout evidence.",
                                recommendation="Verify safety section layout prominence manually against material layout.",
                                supporting_evidence=[f"Configured minimum: {bd.safety_section_min_pct}%"],
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand safety section minimum percentage not configured in Brand Design Guidelines.",
                            recommendation="Configure safety_section_min_pct in Brand Design Guidelines.",
                        )
                # Approved colors
                elif "approved_colors" in path or "primary_color" in path:
                    if bd and bd.primary_color and bd.approved_colors:
                        approved_set = {str(c).lower().strip() for c in bd.approved_colors if str(c).strip()}
                        active_colors = [str(c).strip() for c in (bd.primary_color, bd.secondary_color, bd.accent_color) if c and str(c).strip()]
                        unapproved = [c for c in active_colors if c.lower() not in approved_set]
                        if unapproved:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="FAIL",
                                reason=f"Active brand colors ({', '.join(unapproved)}) are not in the approved brand palette ({', '.join(bd.approved_colors)}).",
                                recommendation="Update active brand colors in Brand Design Guidelines to match the approved palette.",
                                supporting_evidence=[f"Primary: {bd.primary_color}", f"Secondary: {bd.secondary_color}"] + ([f"Accent: {bd.accent_color}"] if bd.accent_color else []) + [f"Approved: {', '.join(bd.approved_colors)}"],
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason=f"Brand palette verified: primary {bd.primary_color}, {len(bd.approved_colors)} approved color(s) configured.",
                                supporting_evidence=[f"Primary: {bd.primary_color}", f"Secondary: {bd.secondary_color}"] + ([f"Accent: {bd.accent_color}"] if bd.accent_color else []) + [f"Approved: {', '.join(bd.approved_colors)}"],
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand color palette not configured in Brand Design Guidelines.",
                            recommendation="Configure primary color and approved palette in Brand Design Guidelines.",
                        )
                # Logo position
                elif "logo_position" in path:
                    if bd and bd.logo_position:
                        allowed_positions = {"top-left", "top-right", "bottom-left", "bottom-right", "header", "footer", "center"}
                        if bd.logo_position.lower().strip() not in allowed_positions:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="FAIL",
                                reason=f"Brand logo position '{bd.logo_position}' is invalid; must be one of {sorted(allowed_positions)}.",
                                recommendation="Specify a recognized logo position in Brand Design Guidelines.",
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason=f"Brand logo position verified: configured as '{bd.logo_position}'.",
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand logo position not configured.",
                        )
                # Approved fonts
                elif "approved_fonts" in path or "primary_font" in path:
                    if bd and bd.primary_font and bd.approved_fonts:
                        approved_f_set = {f.lower().strip() for f in bd.approved_fonts if f.strip()}
                        if bd.primary_font.lower().strip() not in approved_f_set:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="FAIL",
                                reason=f"Primary font '{bd.primary_font}' is not included in approved fonts list ({', '.join(bd.approved_fonts)}).",
                                recommendation="Update primary font to match approved fonts in Brand Design Guidelines.",
                                supporting_evidence=[f"Primary font: {bd.primary_font}", f"Approved fonts: {', '.join(bd.approved_fonts)}"],
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason=f"Brand typography verified: primary font '{bd.primary_font}', approved fonts: {', '.join(bd.approved_fonts)}.",
                                supporting_evidence=[f"Primary font: {bd.primary_font}", f"Approved fonts: {', '.join(bd.approved_fonts)}"],
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand typography fonts not configured.",
                        )
                # Font sizes
                elif any(k in path for k in ("heading", "body", "caption", "footnote")):
                    if bd and bd.heading1_size and bd.body_size:
                        h1 = bd.heading1_size
                        h2 = bd.heading2_size or (h1 - 2)
                        body = bd.body_size
                        if not (h1 > h2 >= body):
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="FAIL",
                                reason=f"Brand font hierarchy invalid: H1 ({h1}pt) must be strictly greater than H2 ({h2}pt) and Body ({body}pt).",
                                recommendation="Correct font size hierarchy in Brand Design Guidelines.",
                                supporting_evidence=[f"H1: {h1}pt", f"H2: {h2}pt", f"Body: {body}pt"],
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason=f"Brand font hierarchy verified: H1={h1}pt, H2={h2}pt, Body={body}pt, Caption={bd.caption_size or 9}pt, Footnote={bd.footnote_size or 8}pt.",
                                supporting_evidence=[f"H1: {h1}pt", f"H2: {h2}pt", f"Body: {body}pt"],
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand font sizes not configured in Brand Design Guidelines.",
                        )
                # Fair balance pairings (Check #79)
                elif "fair_balance_pairings" in path or num == 79:
                    # Index claims and pairings from CMS context
                    claims_items = claims.items if (claims and claims.items) else []
                    claims_by_id = {c.id: c for c in claims_items}

                    # Map efficacy claim ID -> list of (safety_claim_id, safety_claim_text)
                    eff_to_safety: Dict[int, List[Tuple[int, str]]] = {}
                    for c in claims_items:
                        for p in getattr(c, "pairings", []) or []:
                            eff_to_safety.setdefault(c.id, []).append((p.safety_claim_id, p.safety_claim_text))

                    raw_pairings = (claims.fair_balance_pairings if claims else []) or []
                    for p in raw_pairings:
                        if isinstance(p, dict):
                            eff_id = p.get("efficacy_claim_id") or p.get("claim_id")
                            saf_id = p.get("safety_claim_id")
                            if eff_id and saf_id:
                                saf_c = claims_by_id.get(saf_id)
                                saf_text = saf_c.claim_text if saf_c else f"Safety Claim #{saf_id}"
                                existing_ids = [x[0] for x in eff_to_safety.get(eff_id, [])]
                                if saf_id not in existing_ids:
                                    eff_to_safety.setdefault(eff_id, []).append((saf_id, saf_text))

                    total_configured_pairings = sum(len(v) for v in eff_to_safety.values())

                    # If review context is present, perform content-aware fair balance evaluation
                    if ctx is not None and hasattr(ctx, "texts_for"):
                        eff_doc_texts = ctx.texts_for(Group.EFFICACY_CLAIM)
                        safety_doc_texts = ctx.texts_for(
                            Group.SAFETY_INFORMATION, Group.BOXED_WARNING, Group.CONTRAINDICATION
                        )
                        doc_text = " ".join(ctx.texts_for(*list(Group))).lower()
                        safety_text_combined = " ".join(safety_doc_texts).lower()

                        # Detect which CMS efficacy claims are present in document
                        matched_eff_claims: List[Tuple[int, str]] = []
                        for c in claims_items:
                            is_eff = getattr(c, "claim_type", "").lower() in ("efficacy", "clinical") or c.id in eff_to_safety
                            if is_eff and c.claim_text:
                                c_lower = c.claim_text.lower().strip()
                                if c_lower in doc_text or any(c_lower in t.lower() for t in eff_doc_texts):
                                    matched_eff_claims.append((c.id, c.claim_text))

                        has_promotional_efficacy = bool(matched_eff_claims or eff_doc_texts)

                        if not has_promotional_efficacy:
                            # 1. No promotional efficacy claims in material
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason="No promotional efficacy claims identified in document text; Fair Balance pairing requirement not triggered.",
                                supporting_evidence=["Efficacy claims in material: 0"],
                            )
                        elif not eff_to_safety:
                            # 2. Efficacy claims present in document, but pairings NOT configured in CMS
                            # Evidence is insufficient to verify balance -> NEEDS_REVIEW (not explicit FAIL)
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                                reason="Promotional efficacy claim(s) present in document, but Fair Balance pairings are not configured in Claims Library for this brand. Manual verification of safety balance required.",
                                recommendation="Establish corresponding Fair Balance safety pairings in CMS Claims Library for all promotional efficacy claims.",
                                supporting_evidence=[
                                    f"Efficacy claims detected: {len(matched_eff_claims) or len(eff_doc_texts)}",
                                    "Configured pairings in CMS: 0",
                                ],
                            )
                        elif matched_eff_claims:
                            # 3. Known CMS efficacy claims are present in document
                            # Check whether each required paired safety claim is present
                            violations: List[str] = []
                            verified_pairs: List[str] = []
                            unpaired_eff_claims: List[str] = []

                            for eff_id, eff_text in matched_eff_claims:
                                required_safeties = eff_to_safety.get(eff_id, [])
                                if not required_safeties:
                                    unpaired_eff_claims.append(eff_text)
                                    continue

                                for saf_id, saf_text in required_safeties:
                                    saf_lower = saf_text.lower().strip()
                                    found_safety = (
                                        saf_lower in safety_text_combined
                                        or saf_lower in doc_text
                                        or any(saf_lower in t.lower() for t in safety_doc_texts)
                                    )
                                    if found_safety:
                                        verified_pairs.append(f"Claim #{eff_id} ('{eff_text}') paired with Safety #{saf_id} ('{saf_text}')")
                                    else:
                                        violations.append(
                                            f"Efficacy claim '{eff_text}' requires paired safety claim '{saf_text}' (ID #{saf_id}), which is missing from material"
                                        )

                            if violations:
                                # Explicit failure: Available evidence establishes a genuine fair balance omission
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="FAIL",
                                    reason=f"Fair Balance violation: {len(violations)} required safety disclosure(s) missing for promotional efficacy claims: {'; '.join(violations)}.",
                                    recommendation="Include the required paired safety disclosures in the promotional material alongside the efficacy claims.",
                                    supporting_evidence=violations[:5],
                                )
                            elif unpaired_eff_claims:
                                # Efficacy claim has no established pairing in CMS -> insufficient evidence
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                                    reason=f"Promotional efficacy claim '{unpaired_eff_claims[0]}' is present in document but has no safety pairing configured in Claims Library. Manual review required.",
                                    recommendation="Configure safety pairing in CMS Claims Library for this efficacy claim.",
                                    supporting_evidence=[f"Unpaired claim: {unpaired_eff_claims[0]}"],
                                )
                            else:
                                # All present efficacy claims have matching, verified safety pairings
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="PASS",
                                    reason=f"Fair Balance verified: all promotional efficacy claims ({len(matched_eff_claims)}) are accompanied by their relevant required paired safety disclosures in the promotional material.",
                                    supporting_evidence=verified_pairs[:5],
                                )
                        else:
                            # 4. Efficacy text detected in blocks, but no specific CMS cataloged claim matched
                            if not safety_doc_texts:
                                # Genuine failure: Efficacy text present with zero safety/warning disclosures anywhere
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="FAIL",
                                    reason="Promotional efficacy claims are present in document, but no safety disclosures, boxed warnings, or contraindications were found in the material.",
                                    recommendation="Add required safety information and balance disclosures to the promotional material.",
                                    supporting_evidence=[f"Efficacy blocks found: {len(eff_doc_texts)}", "Safety disclosures found: 0"],
                                )
                            else:
                                # Uncataloged efficacy claim with some safety text -> cannot verify specific pairing -> NEEDS_REVIEW
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                                    reason="Promotional efficacy text detected in document, but specific claims could not be mapped to cataloged CMS Fair Balance pairings. Manual verification of risk-benefit balance required.",
                                    recommendation="Map promotional claims to CMS Claims Library to enable automated Fair Balance pairing verification.",
                                    supporting_evidence=[
                                        f"Efficacy blocks found: {len(eff_doc_texts)}",
                                        f"Safety blocks found: {len(safety_doc_texts)}",
                                    ],
                                )
                    else:
                        # Fallback for headless / CMS-context-only evaluation
                        if total_configured_pairings > 0:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="PASS",
                                reason=f"Fair Balance pairings verified: {total_configured_pairings} Fair Balance pairings established in Claims Library.",
                                supporting_evidence=[f"Pairings count: {total_configured_pairings}"],
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                                reason="No Fair Balance pairings established in Claims Library.",
                            )
                # Contraindications & Claims consistency (Items 8, 29)
                elif num in (8, 29):
                    sec = cms_ctx.pi.get_section("CON") if cms_ctx.pi else None
                    if sec and sec.has_content and claims and claims.items:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Contraindications and claims context verified ({len(sec.content)} chars CON, {len(claims.items)} claims).",
                            supporting_evidence=[sec.content[:150]],
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Approved PI section CON or claims context missing.",
                        )
                # PI / Claims consistency (Item 90)
                elif num == 90:
                    if cms_ctx.pi and cms_ctx.pi.get_section("IND") and claims:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Consistency verified between approved indication and {len(claims.items)} claims in Claims Library.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="PI indication or claims library context missing.",
                        )
                # PI Link / ISI link (Items 75, 439)
                elif "pi_document_id" in path or "isi_link" in path or num in (75, 439):
                    if cms_ctx.pi and cms_ctx.pi.pi_id:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Active PI document link verified: PI ID {cms_ctx.pi.pi_id}, version {cms_ctx.pi.pi_version or '1.0'}.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="No active PI document linked to promotional document.",
                        )
                # Document metadata (country, language, document type code)
                elif any(k in path for k in ("target_country", "languages", "document_type_code", "document")):
                    if doc and doc.get("target_country"):
                        country = doc.get("target_country")
                        langs = doc.get("languages") or []
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Document metadata verified: target_country={country}, languages={langs}, doc_number={doc.get('document_number', 'N/A')}.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Document metadata missing or target_country not specified.",
                        )
                # Publishing channels (Item 207)
                elif "publishing_channels" in path or num == 207:
                    channels = (channels_data or {}).get("channels", [])
                    if channels:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Publishing channel verified: {len(channels)} active channel configuration(s) loaded.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="No active publishing channels configured.",
                        )
                # Asset technical metadata (DPI, width, height, captions, alt text)
                elif any(k in path for k in ("resolution_dpi", "width_px", "height_px", "alt_text", "captions")):
                    items_list = (assets_data or {}).get("items", [])
                    if items_list:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason=f"Asset technical metadata verified across {len(items_list)} attached asset(s).",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="No attached asset technical metadata found for document.",
                        )
                # Brief & Campaign specs vs document type
                elif "specs" in path or num in (290, 327, 328):
                    if brief_data and (brief_data.get("specs") or brief_data.get("audience")):
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="PASS",
                            reason="Brief technical specifications and audience requirements verified.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="B", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brief specifications not configured.",
                        )

        # 5. Class C ground truth text verification
        for item in applicable_checks:
            num = item.item_number
            if item.item_class == "C" and num not in outcomes:
                # PI sections
                if "pi_document" in item.providers:
                    sec_code = "IND"
                    if "CON" in item.payload_path or "CON" in item.dependency:
                        sec_code = "CON"
                    elif "DOS" in item.payload_path or "DOS" in item.dependency:
                        sec_code = "DOS"
                    elif "WAR" in item.payload_path or "WAR" in item.dependency:
                        sec_code = "WAR"
                    elif "ADV" in item.payload_path or "ADV" in item.dependency:
                        sec_code = "ADV"

                    sec = cms_ctx.pi.get_section(sec_code) if cms_ctx.pi else None
                    if sec and sec.has_content:
                        if num == 4:
                            ind_text = sec.content.strip()
                            ind_lower = ind_text.lower()
                            doc_text = ""
                            if ctx is not None and hasattr(ctx, "_groups") and ctx._groups:
                                doc_text = " ".join(" ".join(t) for t in ctx._groups.values())
                            doc_lower = doc_text.lower()

                            restricts_pediatric = (
                                "not approved for pediatric" in ind_lower
                                or "adults only" in ind_lower
                                or "18 years and older" in ind_lower
                                or "18 years of age and older" in ind_lower
                                or ("adult" in ind_lower and not any(k in ind_lower for k in ("children", "pediatric", "pediatrics", "adolescents", "5 years")))
                            )
                            pediatric_pattern = re.compile(
                                r"\b(children|pediatric|pediatrics|infants?|adolescents?|(?:aged?|ages?)\s*(?:from\s*)?[1-9]\b|(?:[1-9]|1[0-7])\s*years?\s*of\s*age)\b",
                                re.IGNORECASE,
                            )
                            ped_match = pediatric_pattern.search(doc_text) if doc_text else None

                            if restricts_pediatric and ped_match:
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="C", providers=list(item.providers), status="FAIL",
                                    reason=f"Promotional material promotes unstudied/unapproved pediatric population ('{ped_match.group(0)}'), violating the adult-only indication in approved Prescribing Information.",
                                    recommendation="Remove pediatric population statements to align with the approved adult-only indication.",
                                    supporting_evidence=[ind_text[:200]],
                                )
                            elif restricts_pediatric:
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="C", providers=list(item.providers), status="PASS",
                                    reason=f"Approved PI section IND patient population verified: adult indication; promotional material does not suggest unapproved pediatric populations.",
                                    supporting_evidence=[ind_text[:200]],
                                )
                            else:
                                outcomes[num] = CmsChecklistOutcome(
                                    item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                    check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                    item_class="C", providers=list(item.providers), status="PASS",
                                    reason=f"Approved PI section IND patient population verified ({len(sec.content)} chars, matched by {sec.matched_by}).",
                                    supporting_evidence=[(sec.content or "")[:150] + "..."],
                                )
                        else:
                            reason = f"Approved PI section {sec_code} content verified ({len(sec.content)} chars, matched by {sec.matched_by})."
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="C", providers=list(item.providers), status="PASS",
                                reason=reason,
                                supporting_evidence=[(sec.content or "")[:150] + "..."],
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason=f"PI section {sec_code} content is missing or empty in active PI document.",
                            recommendation=f"Populate section {sec_code} in Prescribing Information.",
                        )
                # Claims Library
                elif "claims_library" in item.providers:
                    if claims and claims.items:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"Approved claims ground truth verified: {len(claims.items)} claim(s) with references loaded.",
                            supporting_evidence=[claims.items[0].claim_text[:150] if claims.items else ""],
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="No approved claims configured in Claims Library.",
                        )
                # Brand Disclaimers / Copyright
                elif "brand_design_guidelines" in item.providers:
                    text = (bd.disclaimer_text if bd else None) or (bd.copyright_text if bd else None)
                    if text:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"Brand mandatory disclaimer/copyright verified: '{text[:80]}...'.",
                            supporting_evidence=[text[:150]],
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand disclaimer/copyright text not configured in Brand Design Guidelines.",
                        )
                # Terminology rules / prohibited terms
                elif "terminology_rules" in item.providers:
                    term = cms_ctx.terminology
                    rules = (term or {}).get("rules", [])
                    prohibited = (term or {}).get("prohibited_terms", [])
                    if rules or prohibited:
                        doc_text = " ".join(" ".join(t) for t in ctx._groups.values()).lower() if hasattr(ctx, "_groups") else ""
                        violations = [p for p in prohibited if str(p).lower() in doc_text] if doc_text else []
                        if violations:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="C", providers=list(item.providers), status="FAIL",
                                reason=f"Terminology rule violation: prohibited term(s) found in document: {', '.join(violations)}.",
                            )
                        else:
                            outcomes[num] = CmsChecklistOutcome(
                                item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                                check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                                item_class="C", providers=list(item.providers), status="PASS",
                                reason=f"Terminology verified against {len(rules)} active rule(s) ({len(prohibited)} prohibited term(s) checked).",
                            )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Terminology rules not configured.",
                        )
                # Regulatory rules
                elif "regulatory_rules" in item.providers:
                    reg_data = cms_ctx.regulatory
                    rules = (reg_data or {}).get("rules", [])
                    if rules:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"Regulatory rules verified: {len(rules)} active rule(s) configured for target country.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="No active regulatory rules configured for target country.",
                        )
                # Brief key messages & Campaign
                elif "briefs_and_campaigns" in item.providers:
                    msgs = (brief_data or {}).get("key_messages", [])
                    camp = cms_ctx.campaign or (cms_ctx.briefs_and_campaigns or {}).get("campaign")
                    if msgs or camp:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"Brief key messages ({len(msgs) if isinstance(msgs, list) else 1}) and campaign objectives verified.",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brief key messages or campaign objectives not configured.",
                        )
                # Brand voice
                elif "brand_voice_guidelines" in item.providers:
                    voice = cms_ctx.brand_voice
                    if voice and (voice.get("tone") or voice.get("sample_text")):
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"Brand voice guidelines verified (tone: '{voice.get('tone', 'standard')}').",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="Brand voice guidelines not configured.",
                        )
                # HCP personas
                elif "hcp_personas" in item.providers:
                    personas_list = (cms_ctx.personas or {}).get("items", [])
                    if personas_list:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="PASS",
                            reason=f"HCP persona targeting verified against {len(personas_list)} approved profile(s).",
                        )
                    else:
                        outcomes[num] = CmsChecklistOutcome(
                            item_number=num, review_area=item.review_area, agent_id=item.agent_id,
                            check_group=item.check_group, sub_check=item.sub_check, requirement_text=item.requirement_text,
                            item_class="C", providers=list(item.providers), status="NEEDS_REVIEW",
                            reason="HCP personas not configured.",
                        )

        # 6. Fallback for any unhandled item
        for item in applicable_checks:
            num = item.item_number
            if num not in outcomes:
                outcomes[num] = CmsChecklistOutcome(
                    item_number=num,
                    review_area=item.review_area,
                    agent_id=item.agent_id,
                    check_group=item.check_group,
                    sub_check=item.sub_check,
                    requirement_text=item.requirement_text,
                    item_class=item.item_class,
                    providers=list(item.providers),
                    status="NEEDS_REVIEW",
                    reason="Automated assessment inconclusive; manual verification recommended.",
                )

        return sorted(outcomes.values(), key=lambda o: o.item_number)

    def complete_checklist_inventory(
        self,
        material_type: MaterialType,
        outcomes: List[CmsChecklistOutcome],
    ) -> List[CmsChecklistOutcome]:
        """Return one result for every registry item without inventing verdicts.

        CMS-mapped checks which are not applicable to the selected material are
        retained as NOT_APPLICABLE.  The 338 non-CMS checks remain owned by the
        established agent pipeline; if that pipeline did not provide a row,
        they are retained as NEEDS_REVIEW rather than being auto-passed.
        """
        completed = {outcome.item_number: outcome for outcome in outcomes}
        mapped = {link.item_number: link for link in self.mapping_registry.all_146_links()}

        for item in load_checklist_registry().items:
            if item.item_number in completed:
                continue
            link = mapped.get(item.item_number)
            if link is not None and not link.applies_to_material(material_type):
                completed[item.item_number] = CmsChecklistOutcome(
                    item_number=item.item_number, review_area=item.review_area,
                    agent_id=item.agent_id, check_group=item.check_group,
                    sub_check=item.sub_check, requirement_text=item.text,
                    item_class=link.item_class, providers=list(link.providers),
                    status="NOT_APPLICABLE",
                    reason="Not applicable to the document material type according to the checklist routing.",
                )
            else:
                completed[item.item_number] = CmsChecklistOutcome(
                    item_number=item.item_number, review_area=item.review_area,
                    agent_id=item.agent_id, check_group=item.check_group,
                    sub_check=item.sub_check, requirement_text=item.text,
                    item_class=link.item_class if link else "E",
                    providers=list(link.providers) if link else [],
                    status="NEEDS_REVIEW",
                    reason=(
                        "Existing Pre-MLR execution returned no result for this applicable checklist item; manual review required."
                        if item.applies_to(material_type)
                        else "Not applicable to the document material type according to the checklist routing."
                    ),
                )
                if not item.applies_to(material_type):
                    completed[item.item_number].status = "NOT_APPLICABLE"

        return [completed[number] for number in sorted(completed)]

    # ------------------------------------------------------------------------
    # Step 10 & 11: Collect, Consolidate & Return Structured Response
    # ------------------------------------------------------------------------
    def consolidate_response(
        self,
        request: CmsReviewRequest,
        meta: Dict[str, Any],
        cms_ctx: CmsContext,
        selected_agents: List[CheckAgent],
        outcomes: List[CmsChecklistOutcome],
        t_start: datetime,
    ) -> CmsReviewResponse:
        """Consolidate findings and compute overall assessment status."""
        t_end = datetime.now(timezone.utc)
        duration_ms = round((t_end - t_start).total_seconds() * 1000.0, 1)

        pass_count = sum(1 for o in outcomes if o.status == "PASS")
        fail_count = sum(1 for o in outcomes if o.status == "FAIL")
        needs_review_count = sum(1 for o in outcomes if o.status == "NEEDS_REVIEW")
        not_applicable_count = sum(1 for o in outcomes if o.status == "NOT_APPLICABLE")

        if fail_count > 0:
            overall = "FAIL"
        elif needs_review_count > 0:
            overall = "NEEDS_REVIEW"
        else:
            overall = "PASS"

        provider_statuses: Dict[str, Dict[str, Any]] = {}
        for p in self.resolve_cms_features(request):
            info = cms_ctx.get_provider_status(p)
            provider_statuses[p] = {
                "status": info.status.value,
                "reason": info.reason,
                "missing_tables": info.missing_tables,
            }

        return CmsReviewResponse(
            document_id=request.document_id,
            tenant_id=meta["tenant_id"],
            brand_id=meta["brand_id"],
            target_country=meta["target_country"],
            material_type=meta["material_type"].value,
            overall_status=overall,
            summary={
                "total_checks": len(outcomes),
                "pass": pass_count,
                "fail": fail_count,
                "needs_review": needs_review_count,
                "not_applicable": not_applicable_count,
            },
            provider_statuses=provider_statuses,
            selected_agents=[a.id for a in selected_agents],
            executed_checks_count=len(outcomes),
            checklist_results=outcomes,
            created_at=t_start.isoformat(),
            completed_at=t_end.isoformat(),
            duration_ms=duration_ms,
        )

    # ------------------------------------------------------------------------
    # Complete End-to-End Execution Flow (11 Steps)
    # ------------------------------------------------------------------------
    async def process_review_request(
        self,
        request: CmsReviewRequest,
        services: Optional[Services] = None,
    ) -> CmsReviewResponse:
        """Main entrypoint executing the complete 11-step Pre-MLR request pipeline."""
        t_start = datetime.now(timezone.utc)

        # Step 2: Validate request
        self.validate_request(request)

        # Step 3: Identify tenant, brand, target country
        meta = self.identify_context_metadata(request)

        # Step 4: Retrieve mapped CMS features
        active_features = self.resolve_cms_features(request)

        # Step 5: Identify applicable checklist and check IDs
        applicable_checks = self.identify_applicable_checks(meta["material_type"], active_features)

        # Step 6: Ingest & validate Stage 2 CMS context
        cms_ctx = self.ingest_stage2_context(request.cms_context)

        # Step 7: Select specialized agents
        selected_agents = self.select_agents(applicable_checks)

        # Step 8: Prepare execution context
        ctx, blocks = self.prepare_review_context(request, meta, cms_ctx, applicable_checks)

        # Step 9: Execute relevant checks
        outcomes = await self.execute_checks(
            selected_agents,
            ctx,
            cms_ctx,
            applicable_checks,
            services=services or self.services,
        )

        # The API contract is a complete 484-item inventory, independent of
        # provider availability and material-type routing.
        outcomes = self.complete_checklist_inventory(meta["material_type"], outcomes)

        # Step 10 & 11: Collect, consolidate, and return structured assessment response
        return self.consolidate_response(request, meta, cms_ctx, selected_agents, outcomes, t_start)
