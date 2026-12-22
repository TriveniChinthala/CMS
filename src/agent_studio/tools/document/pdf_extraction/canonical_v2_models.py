"""Pydantic input, config, and output models for `pdf_extract`."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef, NormalizedDocument
from agent_studio.tools.document.pdf_extraction.schemas import PdfLayout


class PdfExtractConfig(ContractModel):
    max_pages: int = Field(default=200, ge=1, le=2000)
    max_file_bytes: int = Field(default=50 * 1024 * 1024, ge=1024, le=250 * 1024 * 1024)
    ocr: Literal["off", "auto"] = "auto"
    filter_hidden_white_text: bool = True
    detect_tables: bool = True
    detect_ambiguities: bool = True


class PdfExtractInput(ContractModel):
    """Accept either a storage-backed DocumentRef or inline base64 PDF bytes for offline testing."""

    document: DocumentRef | None = None
    pdf_base64: str | None = None
    document_id: str | None = None

    @model_validator(mode="after")
    def _require_source(self) -> PdfExtractInput:
        if self.document is None and not self.pdf_base64:
            raise ValueError("Either `document` (DocumentRef) or `pdf_base64` must be provided")
        return self


class PdfExtractOutput(ContractModel):
    """Compatible with `PdfExtractLayoutOutput` (`document`, `layout`) plus extraction completeness metadata."""  # noqa: E501

    document: NormalizedDocument
    layout: PdfLayout
    truncated: bool = False
    total_pages: int = Field(ge=0)
    extracted_pages: int = Field(ge=0)
