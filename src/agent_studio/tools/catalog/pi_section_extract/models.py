"""Pydantic input and configuration models for `pi_section_extract`."""

from __future__ import annotations

from typing import Literal

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import ExtractedDocument, NormalizedDocument
from agent_studio.contracts.section import SectionTaxonomy
from agent_studio.tools.document.pdf_extraction.schemas import PdfLayout


class PiSectionExtractConfig(ContractModel):
    granularity: Literal["auto", "top", "sub"] = "auto"
    include_remaining: bool = False
    taxonomy_id: str = "us-pi-v1"
    taxonomy_version: str = "1.0.0"


class PiSectionExtractInput(ContractModel):
    document: NormalizedDocument | ExtractedDocument
    layout: PdfLayout | None = None
    taxonomy: SectionTaxonomy | None = None
