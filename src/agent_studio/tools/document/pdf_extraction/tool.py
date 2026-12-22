import asyncio

from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.document.pdf_extraction.reader import extract_pdf, extract_pdf_with_layout
from agent_studio.tools.document.pdf_extraction.schemas import (
    PdfExtractInput,
    PdfExtractLayoutOutput,
    PdfExtractOutput,
)


async def _read_pdf(inputs: PdfExtractInput, context: ToolContext, version: str) -> bytes:
    if inputs.ocr == "force":
        raise ToolInputError(f"Forced OCR is unavailable in pdf.extract@{version}")
    return await context.require_storage().read_document(inputs.document)


class PdfExtract(Tool):
    name = "pdf.extract"
    version = "1.0.0"
    description = "Extract native PDF text and tables in page reading order with stable block IDs"
    input_schema = PdfExtractInput
    output_schema = PdfExtractOutput

    async def execute(self, inputs: PdfExtractInput, context: ToolContext) -> PdfExtractOutput:
        data = await _read_pdf(inputs, context, self.version)
        return await asyncio.to_thread(extract_pdf, data, inputs.document.document_id)


class PdfExtractWithLayout(Tool):
    name = "pdf.extract"
    version = "2.0.0"
    description = "Extract native PDF blocks and preserve line layout for section detection"
    input_schema = PdfExtractInput
    output_schema = PdfExtractLayoutOutput

    async def execute(
        self, inputs: PdfExtractInput, context: ToolContext
    ) -> PdfExtractLayoutOutput:
        data = await _read_pdf(inputs, context, self.version)
        return await asyncio.to_thread(extract_pdf_with_layout, data, inputs.document.document_id)
