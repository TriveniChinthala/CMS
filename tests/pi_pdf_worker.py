"""Run the regular PI worker with a fixture served by mocked S3."""

import json
from pathlib import Path

from agent_studio.worker.__main__ import main as worker_main
from tests.pdf_s3_fixture import FIXTURES, mock_pdf_s3, pdf_document_ref

PI_PDF = FIXTURES / "pi_extraction.pdf"
PI_PDF_JOB = FIXTURES / "pi_pdf_job.json"
PI_MULTI_PDF = FIXTURES / "pi_extraction_multicolumn.pdf"
PI_MULTI_JOB = FIXTURES / "pi_multicolumn_pdf_job.json"


def pi_pdf_inputs(fixture_path: Path = PI_PDF_JOB, pdf: Path = PI_PDF) -> dict:
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    taxonomy = fixture.get("taxonomy")
    if taxonomy is None:
        sample = json.loads((FIXTURES / "section_extraction.json").read_text(encoding="utf-8"))
        taxonomy = sample["taxonomy"]
    return {
        "document": pdf_document_ref(fixture_path, pdf),
        "taxonomy": taxonomy,
        "required_section_codes": fixture["required_section_codes"],
    }


if __name__ == "__main__":
    with mock_pdf_s3(PI_PDF_JOB, PI_PDF):
        worker_main()
