"""Contract for tool `pdf.extract`. Owner implements tool.py next to this file."""

from typing import Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef, ExtractedDocument


class PdfExtractInput(ContractModel):
    document: DocumentRef
    ocr: Literal["off", "auto", "force"] = "auto"


class PdfExtractOutput(ExtractedDocument):
    pass


class PdfLayoutLine(ContractModel):
    text: str
    x: float = Field(allow_inf_nan=False)
    y: float = Field(allow_inf_nan=False)
    height: float = Field(gt=0, allow_inf_nan=False)
    bold: bool


class PdfLayout(ContractModel):
    document_id: str
    lines_by_block: dict[str, list[PdfLayoutLine]]
    columns_by_block: dict[str, Literal[1, 2]] = Field(default_factory=dict)


class PdfExtractLayoutOutput(ContractModel):
    document: PdfExtractOutput
    layout: PdfLayout
