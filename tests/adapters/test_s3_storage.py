from hashlib import sha256
from io import BytesIO
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_studio.bootstrap import build_yaml_job_runner
from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import AgentStudioError, RetryableStorageError, StorageError
from agent_studio.ports.job_queue import JobDelivery, JobQueue
from agent_studio.ports.job_store import Job, JobStore
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.worker.job_worker import process_next

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures/storage"
BUCKET = "fixture-storage-bucket"
PREFIX = "agent-fixture/"
DOCUMENT_KEY = f"{PREFIX}documents/source_document.txt"


@pytest.fixture
def s3():
    boto3 = pytest.importorskip("boto3")
    from botocore.stub import Stubber

    client = boto3.client(
        "s3",
        endpoint_url="https://s3.test",
        region_name="us-east-1",
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    with Stubber(client) as stub:
        yield client, stub
        stub.assert_no_pending_responses()


def _expect_read(stub, source: bytes, version: str | None = None):
    from botocore.response import StreamingBody

    params = {"Bucket": BUCKET, "Key": DOCUMENT_KEY}
    if version is not None:
        params["VersionId"] = version
    stream = BytesIO(source)
    stub.add_response("get_object", {"Body": StreamingBody(stream, len(source))}, params)
    return stream


@pytest.fixture
def storage(s3):
    from agent_studio.adapters.s3_storage import S3Storage

    return S3Storage(s3[0], BUCKET, PREFIX)


async def test_reads_a_versioned_document_and_verifies_its_digest(s3, storage):
    source = (FIXTURES / "source_document.txt").read_bytes()
    stream = _expect_read(s3[1], source, "fixture-version")
    ref = DocumentRef(
        document_id="fixture-doc",
        object_key=DOCUMENT_KEY,
        version_id="fixture-version",
        sha256=sha256(source).hexdigest().upper(),
    )

    assert await storage.read_document(ref) == source
    assert stream.closed


async def test_rejects_a_digest_mismatch_and_closes_the_body(s3, storage):
    source = (FIXTURES / "source_document.txt").read_bytes()
    stream = _expect_read(s3[1], source)
    wrong_digest = sha256((FIXTURES / "artifact.json").read_bytes()).hexdigest()
    with pytest.raises(StorageError, match="SHA-256 does not match"):
        await storage.read_document(
            DocumentRef(document_id="fixture-doc", object_key=DOCUMENT_KEY, sha256=wrong_digest)
        )
    assert stream.closed


async def test_reports_a_missing_document_version_without_the_provider_error(s3, storage):
    s3[1].add_client_error(
        "get_object",
        service_error_code="NoSuchVersion",
        service_message="Fixture provider error",
        http_status_code=404,
        expected_params={"Bucket": BUCKET, "Key": DOCUMENT_KEY, "VersionId": "missing"},
    )
    with pytest.raises(StorageError, match="requested version was not found") as failure:
        await storage.read_document(
            DocumentRef(document_id="fixture-doc", object_key=DOCUMENT_KEY, version_id="missing")
        )
    assert "Fixture provider error" not in str(failure.value)


async def test_s3_service_unavailability_is_retryable_by_the_worker(s3, storage):
    s3[1].add_client_error(
        "get_object",
        service_error_code="ServiceUnavailable",
        http_status_code=503,
        expected_params={"Bucket": BUCKET, "Key": DOCUMENT_KEY},
    )
    with pytest.raises(RetryableStorageError, match="Could not read the S3 document"):
        await storage.read_document(DocumentRef(document_id="fixture-doc", object_key=DOCUMENT_KEY))


@pytest.mark.parametrize(
    ("key", "reason"),
    [
        ("agent-fixture-other/source.txt", "outside"),
        ("agent-fixture/../source.txt", "Invalid"),
        ("s3://another-bucket/source.txt", "Invalid"),
    ],
)
async def test_document_key_is_checked_before_calling_s3(storage, key, reason):
    with pytest.raises(StorageError, match=reason):
        await storage.read_document(DocumentRef(document_id="fixture-doc", object_key=key))


async def test_artifact_key_is_scoped_to_the_execution_and_carries_a_content_type(s3, storage):
    artifact = (FIXTURES / "artifact.json").read_bytes()
    key = f"{PREFIX}artifacts/fixture-run/reports/result.json"
    s3[1].add_response(
        "put_object",
        {},
        {
            "Bucket": BUCKET,
            "Key": key,
            "Body": artifact,
            "ContentType": "application/json",
        },
    )
    assert (
        await storage.write_artifact(
            "fixture-run", "reports/result.json", artifact, "application/json"
        )
        == key
    )


async def test_artifact_cannot_escape_its_execution_prefix(storage):
    artifact = (FIXTURES / "artifact.json").read_bytes()
    with pytest.raises(StorageError, match="single key segment"):
        await storage.write_artifact("another/run", "result.json", artifact, "application/json")
    with pytest.raises(StorageError, match="Invalid S3 object key"):
        await storage.write_artifact("fixture-run", "../result.json", artifact, "application/json")


async def test_artifact_write_failure_does_not_return_a_key(s3, storage):
    artifact = (FIXTURES / "artifact.json").read_bytes()
    s3[1].add_client_error(
        "put_object",
        service_error_code="AccessDenied",
        service_message="Fixture provider error",
        http_status_code=403,
        expected_params={
            "Bucket": BUCKET,
            "Key": f"{PREFIX}artifacts/fixture-run/result.json",
            "Body": artifact,
            "ContentType": "application/json",
        },
    )
    with pytest.raises(StorageError, match="Could not write the S3 artifact") as failure:
        await storage.write_artifact("fixture-run", "result.json", artifact, "application/json")
    assert "Fixture provider error" not in str(failure.value)


def test_worker_storage_requires_a_configured_bucket():
    from agent_studio.bootstrap import build_storage

    with pytest.raises(AgentStudioError, match="AGENT_STUDIO_S3_BUCKET"):
        build_storage(Settings(storage_backend="s3", s3_bucket=None))


async def test_yaml_worker_uses_s3_for_document_reads_and_artifact_writes(s3, monkeypatch):
    client, stub = s3
    source = (FIXTURES / "source_document.txt").read_bytes()
    artifact = (FIXTURES / "artifact.json").read_bytes()
    spec = load_workflow(FIXTURES / "workflow.yaml")
    job = Job(
        job_id="storage-job",
        workflow_id=spec.id,
        workflow_version=spec.version,
        inputs={"document": {"document_id": "fixture-doc", "object_key": DOCUMENT_KEY}},
        status="running",
        attempts=1,
        result=None,
        error=None,
    )
    expected_key = f"{PREFIX}artifacts/{job.job_id}/result.json"
    _expect_read(stub, source)
    stub.add_response(
        "put_object",
        {},
        {
            "Bucket": BUCKET,
            "Key": expected_key,
            "Body": artifact,
            "ContentType": "application/json",
        },
    )

    class Input(ContractModel):
        document: DocumentRef

    class Output(ContractModel):
        artifact_key: str

    class StorageProbe(Tool):
        name = "test.storage_probe"
        version = "1.0.0"
        description = "Exercise the worker's configured storage port"
        input_schema = Input
        output_schema = Output

        async def execute(self, inputs: Input, context: ToolContext) -> Output:
            backend = context.require_storage()
            assert await backend.read_document(inputs.document) == source
            key = await backend.write_artifact(
                context.execution_id, "result.json", artifact, "application/json"
            )
            return Output(artifact_key=key)

    registry = ToolRegistry()
    registry.register(StorageProbe())
    monkeypatch.setattr("agent_studio.bootstrap.build_registry", lambda **kwargs: registry)
    sdk_client = Mock(return_value=client)
    monkeypatch.setattr("boto3.client", sdk_client)
    monkeypatch.setenv("AGENT_STUDIO_STORAGE_BACKEND", "s3")
    monkeypatch.setenv("AGENT_STUDIO_S3_BUCKET", BUCKET)
    monkeypatch.setenv("AGENT_STUDIO_S3_PREFIX", PREFIX)
    settings = Settings(anthropic_api_key=None)

    store = Mock(spec=JobStore)
    store.claim.return_value = job
    store.renew.return_value = True
    store.load_checkpoints.return_value = {}
    store.save_checkpoint.return_value = True
    store.complete.return_value = True
    queue = Mock(spec=JobQueue)
    delivery = JobDelivery(job_id=job.job_id, receipt="fixture-receipt")
    queue.receive.return_value = delivery

    assert await process_next(store, queue, build_yaml_job_runner(settings, [spec], store))

    sdk_client.assert_called_once_with("s3")
    queue.acknowledge.assert_awaited_once_with(delivery)
    store.fail.assert_not_called()
    store.complete.assert_called_once_with(
        job,
        {"workflow": spec.id, "version": spec.version, "output": {"artifact_key": expected_key}},
    )
