"""CMS Context Models, Grounding Evidence Adapter, and Provider Contract Evaluation.

Converts the incoming cms_context JSON payload (from Stage 2 providers) into typed,
validated objects and provides grounding evidence to Pre-MLR check agents.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
import logging
from typing import Any, Dict, List, Optional, Set

from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import EvidenceChunk

logger = logging.getLogger(__name__)


class ProviderStatus(str, Enum):
    CONFIGURED = "configured"
    PARTIALLY_CONFIGURED = "partially_configured"
    NOT_CONFIGURED = "not_configured"
    FEATURE_UNAVAILABLE = "feature_unavailable"


@dataclass
class ProviderStatusInfo:
    """The four-state status contract with reason and missing tables."""
    status: ProviderStatus
    reason: Optional[str] = None
    missing_tables: List[str] = field(default_factory=list)

    @property
    def is_available(self) -> bool:
        """True if provider has at least some data (configured or partially_configured)."""
        return self.status in (ProviderStatus.CONFIGURED, ProviderStatus.PARTIALLY_CONFIGURED)

    @property
    def is_fully_configured(self) -> bool:
        return self.status == ProviderStatus.CONFIGURED


@dataclass
class PiSectionData:
    section_id: Optional[int]
    section_code: Optional[str]
    section_name: Optional[str]
    content: Optional[str]
    matched_by: str  # 'section_code' | 'section_name_fallback' | 'none'

    @property
    def has_content(self) -> bool:
        return bool(self.content and self.content.strip())


@dataclass
class PiContextPayload:
    pi_id: Optional[int]
    pi_version: Optional[str]
    status: Optional[str]
    effective_date: Optional[str]
    brand_id: Optional[int]
    country_code: Optional[str]
    sections: Dict[str, PiSectionData] = field(default_factory=dict)

    def get_section(self, code: str) -> Optional[PiSectionData]:
        return self.sections.get(code.upper())


@dataclass
class ClaimReferenceData:
    ref_type: str
    ref_document_id: Optional[int]
    ref_pi_section_id: Optional[int]
    version_label: Optional[str]


@dataclass
class ClaimPairingData:
    safety_claim_id: int
    safety_claim_text: str
    pairing_reason: Optional[str] = None


@dataclass
class ClaimItemData:
    id: int
    claim_text: str
    claim_type: str
    approval_status: str
    references: List[ClaimReferenceData] = field(default_factory=list)
    pairings: List[ClaimPairingData] = field(default_factory=list)


@dataclass
class ClaimsContextPayload:
    items: List[ClaimItemData] = field(default_factory=list)
    fair_balance_pairings: List[Dict[str, int]] = field(default_factory=list)


@dataclass
class BrandDesignContextPayload:
    brand_id: Optional[int]
    primary_color: str
    secondary_color: str
    accent_color: Optional[str]
    approved_colors: List[str]
    primary_font: str
    secondary_font: Optional[str]
    approved_fonts: List[str]
    heading1_size: int
    heading2_size: int
    heading3_size: int
    body_size: int
    caption_size: int
    footnote_size: int
    logo_position: str
    header_height_mm: int
    footer_height_mm: int
    safety_section_min_pct: float
    approval_code_position: str
    disclaimer_text: Optional[str]
    copyright_text: Optional[str]


class CmsContext:
    """Parsed and validated container for the unified cms_context payload."""

    def __init__(
        self,
        provider_statuses: Dict[str, ProviderStatusInfo],
        pi: Optional[PiContextPayload] = None,
        claims: Optional[ClaimsContextPayload] = None,
        brand_design: Optional[BrandDesignContextPayload] = None,
        raw_payload: Optional[Dict[str, Any]] = None,
    ):
        self.provider_statuses = provider_statuses
        self.pi = pi
        self.claims = claims
        self.brand_design = brand_design
        self.raw_payload = raw_payload or {}

    def get_provider_status(self, provider_name: str) -> ProviderStatusInfo:
        """Return status for provider, defaulting to not_configured if omitted."""
        return self.provider_statuses.get(
            provider_name,
            ProviderStatusInfo(
                status=ProviderStatus.NOT_CONFIGURED,
                reason=f"Provider '{provider_name}' omitted from context",
            ),
        )

    def is_provider_available(self, provider_name: str) -> bool:
        return self.get_provider_status(provider_name).is_available

    def get_pi_section(self, section_code: str) -> Optional[PiSectionData]:
        if not self.pi:
            return None
        return self.pi.get_section(section_code)

    @property
    def document(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("document") or self.raw_payload.get("document_metadata")

    @property
    def brand_voice(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("brand_voice") or self.raw_payload.get("brand_voice_guidelines")

    @property
    def terminology(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("terminology") or self.raw_payload.get("terminology_rules")

    @property
    def regulatory(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("regulatory") or self.raw_payload.get("regulatory_rules")

    @property
    def brief(self) -> Optional[Dict[str, Any]]:
        b = self.raw_payload.get("brief")
        if not b and isinstance(self.raw_payload.get("briefs_and_campaigns"), dict):
            b = self.raw_payload["briefs_and_campaigns"].get("brief")
        return b

    @property
    def campaign(self) -> Optional[Dict[str, Any]]:
        c = self.raw_payload.get("campaign")
        if not c and isinstance(self.raw_payload.get("briefs_and_campaigns"), dict):
            c = self.raw_payload["briefs_and_campaigns"].get("campaign")
        return c

    @property
    def briefs_and_campaigns(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("briefs_and_campaigns")

    @property
    def personas(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("personas") or self.raw_payload.get("hcp_personas")

    @property
    def assets(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("assets") or self.raw_payload.get("asset_rights_and_metadata")

    @property
    def publishing_channels(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("publishing_channels")

    @property
    def lifecycle(self) -> Optional[Dict[str, Any]]:
        return self.raw_payload.get("lifecycle") or self.raw_payload.get("document_lifecycle_and_re_review")

    @property
    def validators(self) -> Dict[str, Any]:
        return self.raw_payload.get("validators") or {}

    def to_dict(self) -> Dict[str, Any]:
        return self.raw_payload


def parse_cms_context(raw: Optional[Dict[str, Any]]) -> CmsContext:
    """Parse raw dictionary into typed CmsContext object.

    Handles missing keys, invalid statuses, and partial payloads gracefully.
    """
    if not raw or not isinstance(raw, dict):
        return CmsContext(provider_statuses={})

    # 1. Parse provider statuses
    statuses: Dict[str, ProviderStatusInfo] = {}
    raw_statuses = raw.get("provider_statuses", {})
    if isinstance(raw_statuses, dict):
        for name, info in raw_statuses.items():
            if isinstance(info, dict):
                st_val = str(info.get("status", "not_configured")).lower()
                try:
                    status_enum = ProviderStatus(st_val)
                except ValueError:
                    status_enum = ProviderStatus.NOT_CONFIGURED
                statuses[name] = ProviderStatusInfo(
                    status=status_enum,
                    reason=info.get("reason"),
                    missing_tables=list(info.get("missing_tables") or []),
                )

    # 2. Parse PI Document payload
    pi_payload: Optional[PiContextPayload] = None
    raw_pi = raw.get("pi")
    if isinstance(raw_pi, dict):
        raw_sections = raw_pi.get("sections", {})
        sections: Dict[str, PiSectionData] = {}
        if isinstance(raw_sections, dict):
            for code, sdata in raw_sections.items():
                if isinstance(sdata, dict):
                    sections[code.upper()] = PiSectionData(
                        section_id=sdata.get("section_id"),
                        section_code=sdata.get("section_code"),
                        section_name=sdata.get("section_name"),
                        content=sdata.get("content"),
                        matched_by=str(sdata.get("matched_by", "none")),
                    )
        pi_payload = PiContextPayload(
            pi_id=raw_pi.get("pi_id"),
            pi_version=raw_pi.get("pi_version"),
            status=raw_pi.get("status"),
            effective_date=raw_pi.get("effective_date"),
            brand_id=raw_pi.get("brand_id"),
            country_code=raw_pi.get("country_code"),
            sections=sections,
        )

    # 3. Parse Claims payload
    claims_payload: Optional[ClaimsContextPayload] = None
    raw_claims = raw.get("claims")
    if isinstance(raw_claims, dict):
        items: List[ClaimItemData] = []
        for c in raw_claims.get("items", []):
            if isinstance(c, dict):
                refs = [
                    ClaimReferenceData(
                        ref_type=r.get("ref_type", "document"),
                        ref_document_id=r.get("ref_document_id"),
                        ref_pi_section_id=r.get("ref_pi_section_id"),
                        version_label=r.get("version_label"),
                    )
                    for r in c.get("references", [])
                    if isinstance(r, dict)
                ]
                pairings = [
                    ClaimPairingData(
                        safety_claim_id=int(p.get("safety_claim_id", 0)),
                        safety_claim_text=str(p.get("safety_claim_text", "")),
                        pairing_reason=p.get("pairing_reason"),
                    )
                    for p in c.get("pairings", [])
                    if isinstance(p, dict)
                ]
                items.append(
                    ClaimItemData(
                        id=int(c.get("id", 0)),
                        claim_text=str(c.get("claim_text", "")),
                        claim_type=str(c.get("claim_type", "efficacy")),
                        approval_status=str(c.get("approval_status", "approved")),
                        references=refs,
                        pairings=pairings,
                    )
                )
        fair_pairings = [
            {"efficacy_claim_id": int(p.get("efficacy_claim_id", 0)), "safety_claim_id": int(p.get("safety_claim_id", 0))}
            for p in raw_claims.get("fair_balance_pairings", [])
            if isinstance(p, dict)
        ]
        claims_payload = ClaimsContextPayload(items=items, fair_balance_pairings=fair_pairings)

    # 4. Parse Brand Design payload
    brand_payload: Optional[BrandDesignContextPayload] = None
    raw_brand = raw.get("brand_design")
    if isinstance(raw_brand, dict):
        brand_payload = BrandDesignContextPayload(
            brand_id=raw_brand.get("brand_id"),
            primary_color=str(raw_brand.get("primary_color", "")),
            secondary_color=str(raw_brand.get("secondary_color", "")),
            accent_color=raw_brand.get("accent_color"),
            approved_colors=list(raw_brand.get("approved_colors") or []),
            primary_font=str(raw_brand.get("primary_font", "")),
            secondary_font=raw_brand.get("secondary_font"),
            approved_fonts=list(raw_brand.get("approved_fonts") or []),
            heading1_size=int(raw_brand.get("heading1_size", 0)),
            heading2_size=int(raw_brand.get("heading2_size", 0)),
            heading3_size=int(raw_brand.get("heading3_size", 0)),
            body_size=int(raw_brand.get("body_size", 0)),
            caption_size=int(raw_brand.get("caption_size", 0)),
            footnote_size=int(raw_brand.get("footnote_size", 0)),
            logo_position=str(raw_brand.get("logo_position", "")),
            header_height_mm=int(raw_brand.get("header_height_mm", 0)),
            footer_height_mm=int(raw_brand.get("footer_height_mm", 0)),
            safety_section_min_pct=float(raw_brand.get("safety_section_min_pct", 0.0)),
            approval_code_position=str(raw_brand.get("approval_code_position", "")),
            disclaimer_text=raw_brand.get("disclaimer_text"),
            copyright_text=raw_brand.get("copyright_text"),
        )

    return CmsContext(
        provider_statuses=statuses,
        pi=pi_payload,
        claims=claims_payload,
        brand_design=brand_payload,
        raw_payload=raw,
    )


class CmsGroundingRagClient:
    """Adapter wrapping or replacing RAG retrieval with verified CMS ground-truth evidence.

    When agents query for SourceDoc.LABEL or SourceDoc.CLAIMS, this client directly
    serves verified EvidenceChunk objects from the active PI document and Claims Library
    held in the CmsContext.
    """

    def __init__(self, cms_context: CmsContext, delegate_rag: Optional[Any] = None):
        self.cms_context = cms_context
        self.delegate_rag = delegate_rag

    async def retrieve(
        self,
        query: str,
        source_doc: SourceDoc,
        top_k: int = 5,
    ) -> List[EvidenceChunk]:
        chunks: List[EvidenceChunk] = []

        # 1. Direct Ground Truth for Prescribing Information (Label)
        if source_doc is SourceDoc.LABEL:
            if self.cms_context.is_provider_available("pi_document") and self.cms_context.pi:
                pi = self.cms_context.pi
                for code, sec in sorted(pi.sections.items()):
                    if sec.has_content:
                        chunks.append(
                            EvidenceChunk(
                                text=sec.content or "",
                                doc_name=f"Prescribing Information v{pi.pi_version or '1.0'}",
                                page=1,
                                score=1.0,
                                section_name=sec.section_name or f"Section {code}",
                            )
                        )
                if chunks:
                    return chunks[:top_k]

        # 2. Direct Ground Truth for Claims
        elif source_doc is SourceDoc.CLAIMS:
            if self.cms_context.is_provider_available("claims_library") and self.cms_context.claims:
                for c in self.cms_context.claims.items:
                    ref_labels = [r.version_label for r in c.references if r.version_label]
                    ref_str = f" [Refs: {', '.join(ref_labels)}]" if ref_labels else ""
                    chunks.append(
                        EvidenceChunk(
                            text=f"Claim #{c.id} ({c.claim_type}): {c.claim_text}{ref_str}",
                            doc_name="CMS Approved Claims Library",
                            page=1,
                            score=1.0,
                            section_name=f"Claim #{c.id}",
                        )
                    )
                if chunks:
                    return chunks[:top_k]

        # Fallback to delegate RAG if available
        if self.delegate_rag and hasattr(self.delegate_rag, "retrieve"):
            try:
                return await self.delegate_rag.retrieve(query=query, source_doc=source_doc, top_k=top_k)
            except Exception as e:
                logger.debug("Delegate RAG retrieval error for %s: %s", source_doc, e)
                return []

        return []


def validate_cms_context_payload(payload: dict) -> tuple[bool, str | None]:
    """Validate a CMS context dictionary against mapping/schema/cms_context.schema.json.
    
    Returns:
        (True, None) if valid.
        (False, error_message) if invalid.
    """
    if not isinstance(payload, dict):
        return False, "Payload must be a dictionary/object"

    from mlr_backend.core.cms_mapping import _resolve_schema_path
    try:
        schema_path = _resolve_schema_path()
        if not schema_path.exists():
            return True, None
        import json
        import jsonschema
        with open(schema_path, "r", encoding="utf-8") as f:
            schema = json.load(f)
        jsonschema.validate(instance=payload, schema=schema)
        return True, None
    except jsonschema.ValidationError as e:
        return False, e.message
    except Exception as e:
        return False, str(e)


