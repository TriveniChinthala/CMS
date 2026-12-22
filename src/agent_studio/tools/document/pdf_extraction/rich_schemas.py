"""Proposed rich PDF contract for isolated verification pending catalog approval."""

from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef, DocumentWarning
from agent_studio.tools.document.pdf_extraction.standalone.document import (
    BBox,
    ContentKind,
    DocumentContent,
    ImageRef,
    Table,
    TextBlock,
)

type Sha256 = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class RichPdfExtractInput(ContractModel):
    document: DocumentRef


class PdfPageGeometry(ContractModel):
    page_number: int = Field(ge=1)
    rotation: Literal[0, 90, 180, 270]
    visible_box: BBox
    crop_box: BBox
    media_box: BBox


class PdfImageArtifact(ContractModel):
    object_key: str
    content_type: Literal["image/png"] = "image/png"
    sha256: Sha256
    size_bytes: int = Field(gt=0)

    @field_validator("object_key")
    @classmethod
    def _only_storage_keys(cls, key: str) -> str:
        if (
            PurePosixPath(key).is_absolute()
            or any(part in {"", ".", ".."} for part in key.split("/"))
            or any(character in key for character in ("\\", ":"))
            or any(ord(character) < 32 or ord(character) == 127 for character in key)
        ):
            raise ValueError("The image artifact must use a relative storage key")
        return key


def iter_images(document: DocumentContent) -> Iterator[ImageRef]:
    for item in document.items:
        if isinstance(item.content, ImageRef):
            yield item.content
        elif isinstance(item.content, Table):
            for cell in item.content.cells:
                yield from cell.images
                for part in cell.parts:
                    if part.image is not None:
                        yield part.image


class RichPdfExtractOutput(ContractModel):
    document_id: str
    source_sha256: Sha256
    source_version_id: str | None = None
    layout_coordinate_system: Literal["pymupdf_unrotated_page_points"] = (
        "pymupdf_unrotated_page_points"
    )
    extraction: DocumentContent
    pages: list[PdfPageGeometry]
    assets: list[PdfImageArtifact]
    warnings: list[DocumentWarning]

    @field_validator("extraction", mode="before")
    @classmethod
    def _validate_serialized_text(cls, value):
        # TextBlock.text is derived from its lines. Validate a serialized copy before
        # removing that field from the dataclass constructor input.
        if not isinstance(value, dict) or not isinstance(value.get("items"), list):
            return value
        items = []
        for item in value["items"]:
            if isinstance(item, dict) and item.get("kind") == ContentKind.TEXT:
                content = item.get("content")
                if isinstance(content, dict) and "text" in content:
                    lines = content.get("lines")
                    if not isinstance(lines, list) or not all(
                        isinstance(line, dict) and isinstance(line.get("text"), str)
                        for line in lines
                    ):
                        raise ValueError("Serialized text block lines are invalid")
                    if content["text"] != "\n".join(line["text"] for line in lines):
                        raise ValueError("Serialized text block does not match its source lines")
                    item = {**item, "content": {k: v for k, v in content.items() if k != "text"}}
            items.append(item)
        return {**value, "items": items}

    @model_validator(mode="after")
    def _validate_provenance(self) -> "RichPdfExtractOutput":
        if self.extraction.name != self.document_id:
            raise ValueError("Extraction identity differs from the input document")
        if [page.page_number for page in self.pages] != list(
            range(1, self.extraction.page_count + 1)
        ):
            raise ValueError("Page geometry must match the extraction page sequence")

        kinds = {ContentKind.TEXT: TextBlock, ContentKind.TABLE: Table, ContentKind.IMAGE: ImageRef}
        previous = (0, 0)
        for item in self.extraction.items:
            position = (item.page, item.line_number)
            if not (1 <= item.page <= len(self.pages) and item.line_number > 0):
                raise ValueError("Extracted item has an invalid source location")
            if position <= previous or not isinstance(item.content, kinds[item.kind]):
                raise ValueError("Extracted item type or ordering is invalid")
            previous = position

        references = {image.path for image in iter_images(self.extraction)}
        stored = {asset.object_key for asset in self.assets}
        if stored != references or len(stored) != len(self.assets):
            raise ValueError("Image references must match the stored artifact manifest")
        return self
