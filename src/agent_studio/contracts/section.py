"""PI section contracts. The taxonomy is configuration, never hardcoded in a tool."""

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentWarning


class TaxonomyEntry(ContractModel):
    code: str
    title: str
    aliases: list[str] = Field(default_factory=list)
    parent_code: str | None = None


class SectionTaxonomy(ContractModel):
    taxonomy_id: str
    version: str
    entries: list[TaxonomyEntry]

    @model_validator(mode="after")
    def _unique_codes(self) -> "SectionTaxonomy":
        codes = [e.code for e in self.entries]
        if len(set(codes)) != len(codes):
            raise ValueError("duplicate taxonomy code")
        return self


class Section(ContractModel):
    """Actual ordered Section contract from agent-studio/contracts/section.py."""

    section_id: str
    taxonomy_code: str | None = None
    section_number: str | None = None
    title: str
    content: str
    page_start: int = Field(ge=1)
    page_end: int = Field(ge=1)
    source_block_ids: list[str]
    review_required: bool = False
    review_reasons: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _page_range(self) -> "Section":
        if self.page_end < self.page_start:
            raise ValueError("page_end before page_start")
        return self


class SectionExtractionResult(ContractModel):
    """Actual ordered SectionExtractionResult contract from agent-studio/contracts/section.py."""

    document_id: str
    taxonomy_id: str
    taxonomy_version: str
    sections: list[Section]
    unassigned_block_ids: list[str] = Field(default_factory=list)
    warnings: list[DocumentWarning] = Field(default_factory=list)
