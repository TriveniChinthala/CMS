"""Common document contracts shared by every tool.

PDF extraction produces an `ExtractedDocument`. Normalization produces a
`NormalizedDocument`. All later tools read the normalized form only, so the PDF
extractor can be replaced without touching them.
"""

from enum import StrEnum
from typing import Annotated

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel

BBox = Annotated[tuple[float, float, float, float], Field(description="x0, y0, x1, y1")]


class DocumentRef(ContractModel):
    """Pointer to a source document. Never a URL or a free file path."""

    document_id: str
    object_key: str
    version_id: str | None = None
    sha256: str | None = None


class BlockType(StrEnum):
    HEADING = "heading"
    PARAGRAPH = "paragraph"
    LIST_ITEM = "list_item"
    TABLE = "table"
    HEADER = "header"
    FOOTER = "footer"
    FOOTNOTE = "footnote"
    IMAGE = "image"
    OTHER = "other"


class Block(ContractModel):
    block_id: str
    type: BlockType
    text: str
    page_number: int = Field(ge=1)
    bbox: BBox | None = None
    heading_level: int | None = Field(default=None, ge=1)
    table_rows: list[list[str]] | None = None


class Page(ContractModel):
    page_number: int = Field(ge=1)
    width: float | None = None
    height: float | None = None
    blocks: list[Block] = Field(default_factory=list)


class DocumentWarning(ContractModel):
    code: str
    message: str
    page_number: int | None = None


class ExtractorInfo(ContractModel):
    name: str
    version: str


class ExtractedDocument(ContractModel):
    """Output of pdf.extract (extractor specific layout, no business meaning)."""

    document_id: str
    page_count: int = Field(ge=0)
    pages: list[Page]
    extractor: ExtractorInfo | None = None
    warnings: list[DocumentWarning] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_structure(self) -> "ExtractedDocument":
        if self.page_count != len(self.pages):
            raise ValueError("page_count does not match number of pages")
        seen: set[str] = set()
        for page in self.pages:
            for block in page.blocks:
                if block.page_number != page.page_number:
                    raise ValueError(f"block {block.block_id} is on the wrong page")
                if block.block_id in seen:
                    raise ValueError(f"duplicate block_id {block.block_id}")
                seen.add(block.block_id)
        return self


class NormalizedDocument(ExtractedDocument):
    """Output of document.normalize.

    `reading_order` lists every kept block_id in final reading order. Headers,
    footers and dropped fragments stay in `pages` for traceability but are not listed.
    """

    reading_order: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_reading_order(self) -> "NormalizedDocument":
        known = {b.block_id for p in self.pages for b in p.blocks}
        unknown = [b for b in self.reading_order if b not in known]
        if unknown:
            raise ValueError(f"reading_order references unknown blocks: {unknown[:3]}")
        if len(set(self.reading_order)) != len(self.reading_order):
            raise ValueError("reading_order contains duplicates")
        return self

    def block(self, block_id: str) -> Block:
        for page in self.pages:
            for block in page.blocks:
                if block.block_id == block_id:
                    return block
        raise KeyError(block_id)
