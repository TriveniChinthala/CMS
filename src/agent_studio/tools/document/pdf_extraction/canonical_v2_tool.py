"""Delivered canonical PDF v2, with the current worker's storage and PyMuPDF lock."""

import asyncio
import base64
import binascii

from agent_studio.core.exceptions import ToolConfigError, ToolInputError
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import (
    PdfExtractConfig,
    PdfExtractInput,
    PdfExtractOutput,
)
from agent_studio.tools.document.pdf_extraction.canonical_v2_reader import extract_pdf_bytes
from agent_studio.tools.document.pdf_extraction.reader import _PDF_LOCK


def _extract(data: bytes, document_id: str, config: PdfExtractConfig) -> PdfExtractOutput:
    with _PDF_LOCK:
        return extract_pdf_bytes(data, document_id=document_id, config=config)


class CanonicalPdfV2Tool(BaseTool):
    """Port of the frozen CMS Agent Studio tool catalog PDF v2 contract."""

    name = "pdf_extract"
    version = "2.0.0"
    description = (
        "Extract normalized text blocks, tables, layout coordinates, "
        "and extraction warnings from a PDF"
    )
    input_model = PdfExtractInput
    output_model = PdfExtractOutput
    config_model = PdfExtractConfig

    @classmethod
    def input_schema(cls) -> dict:
        schema = super().input_schema()
        schema["$defs"]["DocumentRef"]["description"] = (
            "Pointer to a frozen source document. Never a URL or free file path."
        )
        return schema

    @classmethod
    def output_schema(cls) -> dict:
        schema = super().output_schema()
        schema["$defs"]["NormalizedDocument"]["description"] = (
            "Actual NormalizedDocument contract from agent-studio/contracts/document.py."
        )
        schema["$defs"]["PdfLayout"]["description"] = (
            "Actual PdfLayout contract from agent-studio/tools/document/pdf_extraction/schemas.py."
        )
        return schema

    async def run(
        self, config: PdfExtractConfig, data: PdfExtractInput, ctx: ToolContext
    ) -> PdfExtractOutput:
        if data.pdf_base64:
            if ctx.tenant_id is not None:
                raise ToolInputError("Tenant PDF jobs require a frozen document reference")
            try:
                pdf = base64.b64decode(data.pdf_base64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ToolInputError(
                    "Invalid base64 PDF payload", code="INVALID_PDF_BASE64"
                ) from exc
            document_id = data.document_id or (
                data.document.document_id if data.document else "inline-pdf"
            )
        else:
            assert data.document is not None
            storage = ctx.require_storage()
            if not hasattr(storage, "read_document"):
                raise ToolConfigError(
                    "PDF v2 requires storage accepting a complete document reference"
                )
            pdf = await storage.read_document(data.document)
            document_id = data.document_id or data.document.document_id
        return await asyncio.to_thread(_extract, pdf, document_id, config)


class CanonicalPdfV2_1Tool(CanonicalPdfV2Tool):
    """PDF extract v2.1.0 with filled-rect table detection and chart axis-tick separation."""

    version = "2.1.0"
