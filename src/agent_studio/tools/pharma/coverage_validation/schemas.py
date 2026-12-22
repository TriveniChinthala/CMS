from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.section import SectionExtractionResult, SectionTaxonomy
from agent_studio.contracts.validation import ValidationReport


class CoverageValidateInput(ContractModel):
    extraction: SectionExtractionResult
    taxonomy: SectionTaxonomy
    required_codes: list[str] = Field(description="Exact section codes required by this workflow")


class CoverageValidateOutput(ValidationReport):
    covered_codes: list[str] = Field(default_factory=list)
    missing_codes: list[str] = Field(default_factory=list)
    review_codes: list[str] = Field(default_factory=list)
