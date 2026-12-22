"""Serve a PDF fixture through the real S3 adapter and a stubbed S3 client."""

import json
import os
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _pdf_bytes(pdf: Path | bytes) -> bytes:
    return pdf.read_bytes() if isinstance(pdf, Path) else pdf


def pdf_document_ref(fixture_path: Path, pdf: Path | bytes) -> dict:
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    return {**fixture["document"], "sha256": sha256(_pdf_bytes(pdf)).hexdigest()}


@contextmanager
def mock_pdf_s3(fixture_path: Path, pdf: Path | bytes):
    import boto3
    from botocore.response import StreamingBody
    from botocore.stub import Stubber

    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    data = _pdf_bytes(pdf)
    original_client = boto3.client
    client = original_client(
        "s3",
        region_name="us-east-1",
        endpoint_url="https://s3.test",
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    env = {
        "AGENT_STUDIO_STORAGE_BACKEND": "s3",
        "AGENT_STUDIO_S3_BUCKET": fixture["bucket"],
        "AGENT_STUDIO_S3_PREFIX": fixture["prefix"],
    }

    def client_for(service, *args, **kwargs):
        return client if service == "s3" else original_client(service, *args, **kwargs)

    with (
        Stubber(client) as s3,
        patch.dict(os.environ, env),
        patch("boto3.client", side_effect=client_for),
    ):
        s3.add_response(
            "get_object",
            {"Body": StreamingBody(BytesIO(data), len(data))},
            {
                "Bucket": fixture["bucket"],
                "Key": fixture["document"]["object_key"],
                "VersionId": fixture["document"]["version_id"],
            },
        )
        yield
        s3.assert_no_pending_responses()
