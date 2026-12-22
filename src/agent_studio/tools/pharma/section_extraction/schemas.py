"""Contract for tool `section.extract`."""

from typing import Literal

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import NormalizedDocument
from agent_studio.contracts.section import SectionExtractionResult, SectionTaxonomy
from agent_studio.tools.document.pdf_extraction.schemas import PdfLayout


class SectionExtractInput(ContractModel):
    document: NormalizedDocument
    taxonomy: SectionTaxonomy


class SectionExtractOutput(SectionExtractionResult):
    pass


class SectionExtractLayoutInput(SectionExtractInput):
    layout: PdfLayout


class SectionExtractLayoutConfig(ContractModel):
    granularity: Literal["auto", "top", "sub"] = "auto"
