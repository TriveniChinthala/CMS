"""Pydantic request/response models for the API."""

from __future__ import annotations

from pydantic import BaseModel

from mlr_backend.core.enums import MaterialType, ReviewScope


class ReviewCreatedResponse(BaseModel):
    review_id: str
    status: str


class TriggeredBy(BaseModel):
    """Who started the review (resolved server-side from the Vault session)."""

    id: str = ""
    name: str = ""


class BlockIn(BaseModel):
    """One pre-extracted content block submitted by an external extractor."""

    text: str
    page: int = 1
    element_type: str | None = None


class BlocksReviewRequest(BaseModel):
    """Request to review pre-extracted content (e.g. video/image extraction).

    Used by the content-intelligence service, which extracts text from media
    files (audio transcript, frame OCR, visual descriptions) and submits only
    the resulting text blocks — no file upload.
    """

    document_name: str
    material_type: MaterialType
    blocks: list[BlockIn]
    scope: ReviewScope = ReviewScope.ALL
    triggered_by: TriggeredBy | None = None
    # Optional PDF style facts (fonts/sizes/colors) for the formatting/brand
    # compliance check, extracted by the submitting service.
    style_facts: list[str] = []
    cms_context: dict | str | None = None
    brand_context: dict | str | None = None


class ReviewStatusResponse(BaseModel):
    review_id: str
    status: str
    progress_done: int
    progress_total: int
    error: str | None = None


class ReviewSummary(BaseModel):
    review_id: str
    material_type: str
    document_name: str
    status: str
    created_at: str


class CheckInfo(BaseModel):
    """Introspection payload for ``GET /checks``."""

    id: str
    review_area: str
    sub_category: str
    title: str
    applicable_material_types: list[MaterialType]
    target_groups: list[str]
    source_doc_types: list[str]


class HealthResponse(BaseModel):
    status: str
    rag_ok: bool
    llm_ok: bool
    # Which classification engine is configured: "llm" (in-process) or
    # "service:<engine>" (remote classifier service, e.g. "service:setfit").
    classifier: str = "llm"
    classifier_ok: bool = True
