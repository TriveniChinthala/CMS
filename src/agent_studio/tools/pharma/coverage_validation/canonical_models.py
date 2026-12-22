"""Pydantic models for the `coverage_validator` reusable tool."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.section import Section, SectionExtractionResult, SectionTaxonomy


class CoverageValidatorConfig(ContractModel):
    """Configuration for `coverage_validator`."""

    required_sections: list[str] = Field(default_factory=list)
    fail_on_truncation: bool = True
    fail_on_failed_chunks: bool = True
    require_all_pages_processed: bool = True


class ChunkStatusInput(ContractModel):
    chunk_index: int = Field(ge=1)
    pages: list[int] = Field(default_factory=list)
    status: Literal["complete", "retried_split", "recovered_partial", "failed", "skipped"] = (
        "complete"
    )


class CoverageValidatorInput(ContractModel):
    """Document metadata + processed pages/sections/chunk evidence."""

    document_id: str | None = None
    page_count: int = Field(ge=0)
    expected_pages: list[int] | None = None
    processed_pages: list[int] = Field(default_factory=list)
    zero_claim_pages: list[int] = Field(
        default_factory=list,
        description="Pages confirmed processed successfully even though zero claims were found.",
    )
    chunks: list[ChunkStatusInput] = Field(default_factory=list)
    truncated: bool = False
    omitted_chars: int = Field(default=0, ge=0)
    extraction: SectionExtractionResult | None = None
    sections: list[Section] | None = None
    taxonomy: SectionTaxonomy | None = None
    required_section_codes: list[str] | None = None


class CoverageIssue(ContractModel):
    severity: Literal["error", "warning"]
    code: str
    message: str
    ref: str | None = None


class CoverageValidatorOutput(ContractModel):
    """Coverage report exposing `complete`, `missing_sections`, and `unprocessed_pages`."""

    document_id: str | None = None
    complete: bool
    expected_pages: list[int] = Field(default_factory=list)
    processed_pages: list[int] = Field(default_factory=list)
    unprocessed_pages: list[int] = Field(default_factory=list)
    out_of_range_pages: list[int] = Field(default_factory=list)
    duplicate_page_refs: list[int] = Field(default_factory=list)
    covered_sections: list[str] = Field(default_factory=list)
    missing_sections: list[str] = Field(default_factory=list)
    review_sections: list[str] = Field(default_factory=list)
    failed_chunks: list[int] = Field(default_factory=list)
    truncated: bool = False
    page_coverage_ratio: float = Field(default=0.0, ge=0.0, le=1.0)
    issues: list[CoverageIssue] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
