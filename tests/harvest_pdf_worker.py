"""S3-to-Harvest smoke harness for the synthetic text PDF."""

from pathlib import Path

import pymupdf

from agent_studio.worker.__main__ import main as worker_main
from tests.harvest_worker import harvest_anthropic_api, harvest_inputs
from tests.pdf_s3_fixture import FIXTURES, pdf_document_ref
from tests.pdf_s3_fixture import mock_pdf_s3 as stub_pdf_s3

PDF = FIXTURES / "harvest_promotional.pdf"
HARVEST_PDF_JOB = FIXTURES / "harvest_pdf_job.json"
HARVEST_REPEAT_PDF = FIXTURES / "harvest_pdf_repeat.json"
HARVEST_PDF_RESPONSES = "harvest_pdf_responses.json"


def pdf_job_inputs(fixture: Path = HARVEST_PDF_JOB, pdf: Path | bytes = PDF) -> dict:
    return {
        "document": pdf_document_ref(fixture, pdf),
        "reference_sections": harvest_inputs()["reference_sections"],
    }


def mock_pdf_s3(fixture: Path = HARVEST_PDF_JOB, pdf: Path | bytes = PDF):
    return stub_pdf_s3(fixture, pdf)


def repeated_pdf_page() -> bytes:
    with pymupdf.open(PDF) as document:
        document.fullcopy_page(0)
        return document.tobytes()


if __name__ == "__main__":
    with (
        mock_pdf_s3(),
        harvest_anthropic_api(HARVEST_PDF_RESPONSES) as (requests, expected_calls),
    ):
        worker_main()
        assert len(requests) == expected_calls
