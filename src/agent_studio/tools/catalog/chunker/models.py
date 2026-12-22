"""Pydantic models for the `chunker` reusable tool."""

from __future__ import annotations

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import Block, BlockType, NormalizedDocument
from agent_studio.contracts.section import Section


class ChunkerConfig(ContractModel):
    """Token-based chunking configuration."""

    max_tokens: int = Field(default=800, ge=16, le=32000)
    overlap_tokens: int = Field(default=100, ge=0)
    encoding_name: str = Field(default="cl100k_base", min_length=1)
    include_headers_footers: bool = False

    @model_validator(mode="after")
    def _validate_overlap(self) -> ChunkerConfig:
        if self.overlap_tokens >= self.max_tokens:
            raise ValueError("overlap_tokens must be strictly less than max_tokens")
        return self


class ChunkerInput(ContractModel):
    """Accepts NormalizedDocument, Sections, or explicit Blocks."""

    document_id: str | None = None
    document: NormalizedDocument | None = None
    sections: list[Section] | None = None
    blocks: list[Block] | None = None

    @model_validator(mode="after")
    def _require_source(self) -> ChunkerInput:
        if self.document is None and self.sections is None and self.blocks is None:
            raise ValueError("Provide at least one of `document`, `sections`, or `blocks`")
        return self


class ChunkSegment(ContractModel):
    """Provenance record for a piece of source text inside a chunk."""

    block_id: str
    page_number: int = Field(ge=1)
    block_type: BlockType = BlockType.PARAGRAPH
    section_id: str | None = None
    section_title: str | None = None
    text: str
    char_start: int = Field(ge=0)
    char_end: int = Field(ge=0)
    table_rows: list[list[str]] | None = None


class TextChunk(ContractModel):
    """One token-bounded chunk with preserved source provenance."""

    chunk_index: int = Field(ge=1)
    text: str
    token_count: int = Field(ge=1)
    token_count_is_estimate: bool = True
    pages: list[int]
    section_ids: list[str] = Field(default_factory=list)
    section_titles: list[str] = Field(default_factory=list)
    source_block_ids: list[str]
    segments: list[ChunkSegment]


class ChunkerOutput(ContractModel):
    """Chunking output with full provenance and coverage metadata."""

    document_id: str | None = None
    chunks: list[TextChunk]
    total_chunks: int = Field(ge=0)
    total_tokens_estimated: int = Field(ge=0)
    source_blocks_count: int = Field(ge=0)
    covered_block_ids: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
