"""Run the complete standalone extraction core through the canonical tool interface."""

import asyncio
import re
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

import pymupdf
from pydantic import ValidationError

from agent_studio.contracts.document import DocumentWarning
from agent_studio.core.exceptions import (
    StorageError,
    ToolConfigError,
    ToolInputError,
    ToolOutputError,
)
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.pdf_extraction.reader import _PDF_LOCK
from agent_studio.tools.document.pdf_extraction.rich_schemas import (
    PdfImageArtifact,
    PdfPageGeometry,
    RichPdfExtractInput,
    RichPdfExtractOutput,
    iter_images,
)
from agent_studio.tools.document.pdf_extraction.standalone.document import BBox, DocumentContent
from agent_studio.tools.document.pdf_extraction.standalone.errors import (
    RECOVERABLE,
    UnreadablePdfError,
)
from agent_studio.tools.document.pdf_extraction.standalone.extraction.extract import (
    LayoutPageObserver,
    extract_document,
)
from agent_studio.tools.document.pdf_extraction.standalone.failures import capture_failures

_EXECUTION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")


@dataclass
class _StagedPdf:
    extraction: DocumentContent
    pages: list[PdfPageGeometry]
    images: dict[str, bytes]
    warnings: list[DocumentWarning]


def _stage_extraction(
    data: bytes, document_id: str, on_layout_page: LayoutPageObserver | None = None
) -> _StagedPdf:
    pages: list[PdfPageGeometry] = []
    warnings: list[DocumentWarning] = []

    def inspect_page(page: pymupdf.Page) -> None:
        number = page.number + 1
        pages.append(
            PdfPageGeometry(
                page_number=number,
                rotation=page.rotation,
                visible_box=BBox.from_rect(page.rect * page.derotation_matrix),
                crop_box=BBox.from_rect(page.cropbox),
                media_box=BBox.from_rect(page.mediabox),
            )
        )
        try:
            has_text = bool(page.get_text("text").strip())
            has_images = not has_text and bool(page.get_image_info())
        except RECOVERABLE as exc:
            record_failure("inspect", "native text availability", type(exc).__name__)
            return
        if not has_text:
            warnings.append(
                DocumentWarning(
                    code="image_only_no_native_text" if has_images else "no_native_text",
                    message="No readable native text on this page. OCR is unavailable.",
                    page_number=number,
                )
            )

    def record_failure(stage: str, operation: str, error_type: str | None) -> None:
        warnings.append(
            DocumentWarning(
                code="recoverable_extraction_error",
                message=f"{stage}: {operation} ({error_type or 'error'})",
                page_number=pages[-1].page_number if pages else None,
            )
        )

    # The extraction thread owns the directory, including on timeout or cancellation.
    with TemporaryDirectory(prefix="agent-pdf-") as directory:
        path = Path(directory).resolve()
        assets = path / "images"
        with _PDF_LOCK, capture_failures(record_failure):
            try:
                if hasattr(pymupdf, "no_recommend_layout"):
                    pymupdf.no_recommend_layout()
                extraction = extract_document(
                    "source.pdf",
                    assets,
                    on_page=inspect_page,
                    on_layout_page=on_layout_page,
                    pdf_bytes=data,
                )
            except (UnreadablePdfError, pymupdf.FileDataError, pymupdf.EmptyFileError):
                raise ToolInputError(
                    "Expected a readable PDF without password protection", code="INVALID_PDF"
                ) from None

        images: dict[str, bytes] = {}
        for image in iter_images(extraction):
            if image.path in images:
                continue
            source = Path(image.path).resolve()
            if source.parent != assets or source.suffix != ".png" or not source.is_file():
                raise ToolOutputError("An extracted image is missing or has an invalid path")
            images[image.path] = source.read_bytes()
        extraction.name = document_id
        return _StagedPdf(extraction, pages, images, warnings)


async def _extract_rich_pdf(
    data: RichPdfExtractInput,
    ctx: ToolContext,
    *,
    on_layout_page: LayoutPageObserver | None = None,
) -> RichPdfExtractOutput:
    storage = ctx.require_storage()
    if not hasattr(storage, "read_document") or not hasattr(storage, "write_artifact"):
        raise ToolConfigError("Rich PDF extraction requires the document reference storage port")
    if not _EXECUTION_ID.fullmatch(ctx.execution_id):
        raise ToolConfigError("Rich PDF extraction requires a valid artifact execution ID")

    ref = data.document
    pdf = await storage.read_document(ref)
    digest = sha256(pdf).hexdigest()
    if ref.sha256 is not None and digest != ref.sha256.lower():
        raise StorageError("PDF bytes do not match the document reference SHA-256")

    try:
        staged = await asyncio.to_thread(_stage_extraction, pdf, ref.document_id, on_layout_page)
    except OSError:
        raise StorageError("Could not stage the PDF extraction files") from None
    artifacts: dict[str, PdfImageArtifact] = {}
    path_to_key: dict[str, str] = {}
    for path, payload in staged.images.items():
        image_digest = sha256(payload).hexdigest()
        if image_digest not in artifacts:
            key = await storage.write_artifact(
                ctx.execution_id, f"pdf-reader-{image_digest}.png", payload, "image/png"
            )
            try:
                artifacts[image_digest] = PdfImageArtifact(
                    object_key=key, sha256=image_digest, size_bytes=len(payload)
                )
            except ValidationError:
                raise ToolOutputError("Storage returned an invalid PDF image artifact") from None
        path_to_key[path] = artifacts[image_digest].object_key
    for image in iter_images(staged.extraction):
        # Table cells can refer to the same image object in both images and parts.
        if image.path in path_to_key:
            image.path = path_to_key[image.path]

    try:
        return RichPdfExtractOutput(
            document_id=ref.document_id,
            source_sha256=digest,
            source_version_id=ref.version_id,
            extraction=staged.extraction,
            pages=staged.pages,
            assets=list(artifacts.values()),
            warnings=staged.warnings,
        )
    except ValidationError:
        raise ToolOutputError("The rich PDF extraction result is invalid") from None


class RichPdfExtractTool(BaseTool):
    """Candidate for local verification of the proposed rich extraction contract."""

    name = "pdf_extract"
    version = "3.0.0"
    description = "Extract editable PDF text, tables, geometry and image artifacts"
    input_model = RichPdfExtractInput
    output_model = RichPdfExtractOutput
    production_ready = False
    registration_status = "pending_contract_approval"

    async def run(
        self, config: None, data: RichPdfExtractInput, ctx: ToolContext
    ) -> RichPdfExtractOutput:
        return await _extract_rich_pdf(data, ctx)
