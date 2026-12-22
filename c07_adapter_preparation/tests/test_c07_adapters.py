import json
from dataclasses import replace
from hashlib import sha256
from io import BytesIO
from unittest.mock import Mock
from uuid import uuid4

import boto3
import pytest
from agent_studio.adapters.aws_clients import build_cms_queues, build_cms_s3_client
from agent_studio.adapters.s3_storage import FrozenInputReference, S3Storage
from agent_studio.adapters.sqs_job_queue import SqsJobQueue, SqsResponseQueue
from agent_studio.core.exceptions import (
    AgentStudioError,
    RetryableError,
    RetryableStorageError,
    StorageError,
)
from agent_studio.ports.job_queue import CompletionMessage, JobQueueMessage
from botocore.exceptions import ClientError, EndpointConnectionError
from botocore.response import StreamingBody
from botocore.stub import Stubber
from foundation.contracts import DocumentRef
from pydantic import ValidationError

JOB, EVENT = str(uuid4()), str(uuid4())
QUEUE = "https://sqs.us-east-1.amazonaws.com/123456789012/requests"
BUCKET, KEY = "controlled-input-bucket", "cms-prefix/7/22/source.pdf"
DATA = b"controlled synthetic input"
DIGEST = sha256(DATA).hexdigest()
REF = DocumentRef(document_id="22", object_key=KEY, version_id="41", sha256=DIGEST)
FROZEN = FrozenInputReference("22", KEY, BUCKET, "us-east-1", "41", DIGEST)
PREFIXES = {BUCKET: ("cms-prefix/7/", "cms-prefix/pi-attachments/7/")}


def envelope(kind="start"):
    return JobQueueMessage(event_id=EVENT, job_id=JOB, type=kind)


def request_client(kind="start"):
    client = Mock()
    client.receive_message.return_value = {
        "Messages": [
            {
                "Body": envelope(kind).model_dump_json(),
                "ReceiptHandle": "receipt",
                "MessageId": "message",
            }
        ]
    }
    return client


@pytest.mark.parametrize("kind", ["start", "resume"])
async def test_receive_retains_durable_identity_and_requires_explicit_ack(kind):
    client = request_client(kind)
    queue = SqsJobQueue(client, QUEUE)
    delivery = await queue.receive()
    assert (delivery.job_id, delivery.event_id, delivery.type) == (JOB, EVENT, kind)
    client.delete_message.assert_not_called()
    with pytest.raises(AgentStudioError, match="durable processing"):
        await queue.acknowledge(delivery)
    client.delete_message.assert_not_called()
    await queue.acknowledge(delivery, durable_processing_confirmed=True)
    client.delete_message.assert_called_once_with(QueueUrl=QUEUE, ReceiptHandle="receipt")
    with pytest.raises(AgentStudioError):
        await queue.acknowledge(delivery, durable_processing_confirmed=True)


@pytest.mark.parametrize(
    "body",
    [
        "not json",
        '{"job_id":"legacy"}',
        '{"event_id":"bad","job_id":"bad","type":"start"}',
        json.dumps({"event_id": EVENT, "job_id": JOB, "type": "done"}),
        json.dumps(
            {
                "event_id": EVENT,
                "job_id": JOB,
                "type": "start",
                "private": "secret input",
            }
        ),
    ],
)
async def test_malformed_wrong_queue_or_extra_fields_are_retained_without_content_logging(
    body, caplog
):
    client = request_client()
    client.receive_message.return_value["Messages"][0]["Body"] = body
    assert await SqsJobQueue(client, QUEUE).receive() is None
    client.delete_message.assert_not_called()
    assert "secret input" not in caplog.text


async def test_empty_queue_and_missing_receipt_are_not_acknowledged():
    client = request_client()
    client.receive_message.return_value = {}
    queue = SqsJobQueue(client, QUEUE)
    assert await queue.receive() is None
    client.receive_message.return_value = {"Messages": [{"Body": envelope().model_dump_json()}]}
    assert await queue.receive() is None
    client.delete_message.assert_not_called()


async def test_visibility_extension_is_explicit_bounded_and_queue_bound():
    client = request_client()
    queue = SqsJobQueue(client, QUEUE)
    delivery = await queue.receive()
    await queue.extend_visibility(delivery, 90)
    client.change_message_visibility.assert_called_once_with(
        QueueUrl=QUEUE, ReceiptHandle="receipt", VisibilityTimeout=90
    )
    for value in (0, -1, 43201, True, 1.5):
        with pytest.raises(AgentStudioError):
            await queue.extend_visibility(delivery, value)
    with pytest.raises(AgentStudioError):
        await SqsJobQueue(client, QUEUE + "-other").extend_visibility(delivery, 10)


async def test_fifo_publish_uses_outbox_event_for_dedup_and_never_generates_new_identity():
    client = Mock()
    response = SqsResponseQueue(client, QUEUE + ".fifo")
    message = CompletionMessage(event_id=EVENT, job_id=JOB)
    await response.publish(message)
    await response.publish(message)
    params = client.send_message.call_args.kwargs
    assert json.loads(params["MessageBody"]) == {
        "event_id": EVENT,
        "job_id": JOB,
        "type": "done",
    }
    assert params["MessageDeduplicationId"] == EVENT
    assert params["MessageGroupId"] == JOB
    assert client.send_message.call_args_list[0] == client.send_message.call_args_list[1]
    with pytest.raises(AgentStudioError):
        await SqsJobQueue(client, QUEUE).publish(envelope("done"))
    with pytest.raises(ValidationError):
        CompletionMessage(event_id=EVENT, job_id=JOB, type="resume")


async def test_standard_publish_matches_backend_envelope():
    client = Mock()
    await SqsJobQueue(client, QUEUE).publish(envelope("resume"))
    assert set(client.send_message.call_args.kwargs) == {"QueueUrl", "MessageBody"}
    assert json.loads(client.send_message.call_args.kwargs["MessageBody"])["type"] == "resume"


async def test_transport_failures_are_safe_and_failed_ack_remains_retryable():
    client = request_client()
    queue = SqsJobQueue(client, QUEUE)
    delivery = await queue.receive()
    client.delete_message.side_effect = EndpointConnectionError(
        endpoint_url="https://private.invalid"
    )
    with pytest.raises(RetryableError) as error:
        await queue.acknowledge(delivery, durable_processing_confirmed=True)
    assert "private" not in str(error.value)
    client.delete_message.side_effect = None
    await queue.acknowledge(delivery, durable_processing_confirmed=True)
    client.send_message.side_effect = ClientError(
        {
            "Error": {"Code": "AccessDenied", "Message": "private details"},
            "ResponseMetadata": {"HTTPStatusCode": 403},
        },
        "SendMessage",
    )
    with pytest.raises(AgentStudioError) as error:
        await queue.publish(envelope())
    assert "private" not in str(error.value)


def test_configuration_is_required_before_client_creation_and_retries_are_bounded():
    factory = Mock(return_value=Mock())
    with pytest.raises(AgentStudioError):
        build_cms_queues({}, client_factory=factory)
    factory.assert_not_called()
    env = {
        "AGENT_REQUESTS_QUEUE_URL": QUEUE,
        "AGENT_RESPONSES_QUEUE_URL": QUEUE + "-responses",
        "AGENT_SQS_REGION": "us-east-1",
    }
    request, response = build_cms_queues(env, client_factory=factory)
    params = factory.call_args.kwargs
    assert params["region_name"] == "us-east-1"
    assert params["config"].retries == {"mode": "standard", "total_max_attempts": 3}
    assert params["config"].read_timeout > 20
    assert request._queue_url != response._queue_url


@pytest.fixture
def s3():
    client = boto3.client(
        "s3",
        region_name="us-east-1",
        endpoint_url="https://s3.test",
        aws_access_key_id="controlled-test",
        aws_secret_access_key="controlled-test",
    )
    with Stubber(client) as stub:
        yield client, stub
        stub.assert_no_pending_responses()
    client.close()


def storage(client, frozen=FROZEN, limit=1024):
    return S3Storage(
        client,
        "controlled-artifact-bucket",
        "agent-artifacts/",
        tenant_id=7,
        job_id=JOB,
        authorized_references=(frozen,),
        source_prefixes=PREFIXES,
        max_input_bytes=limit,
    )


def read_response(stub, data=DATA, version=None, declared=None):
    body = BytesIO(data)
    params = {"Bucket": BUCKET, "Key": KEY}
    if version is not None:
        params["VersionId"] = version
    stub.add_response(
        "get_object",
        {
            "Body": StreamingBody(body, len(data)),
            "ContentLength": len(data) if declared is None else declared,
        },
        params,
    )
    return body


async def test_canonical_shared_document_ref_never_sends_cms_revision_as_s3_version(s3):
    client, stub = s3
    body = read_response(stub)
    assert await storage(client).read_document(REF) == DATA
    assert body.closed


async def test_explicit_trusted_aws_version_is_separate_from_cms_revision(s3):
    client, stub = s3
    read_response(stub, version="actual-s3-version")
    assert (
        await storage(client, replace(FROZEN, aws_version_id="actual-s3-version")).read_document(
            REF
        )
        == DATA
    )


async def test_digest_mismatch_and_oversize_reads_close_the_response(s3):
    client, stub = s3
    body = read_response(stub, data=b"changed")
    with pytest.raises(StorageError, match="SHA-256"):
        await storage(client).read_document(REF)
    assert body.closed
    body = read_response(stub)
    with pytest.raises(StorageError, match="byte limit"):
        await storage(client, limit=3).read_document(REF)
    assert body.closed


async def test_stream_limit_is_enforced_even_without_reliable_content_length(s3):
    client, stub = s3
    body = read_response(stub, declared=0)
    with pytest.raises(StorageError, match="byte limit"):
        await storage(client, limit=3).read_document(REF)
    assert body.closed


@pytest.mark.parametrize(
    "field,value",
    [
        ("document_id", "other"),
        ("version_id", "999"),
        ("object_key", "cms-prefix/8/22/private.pdf"),
        ("sha256", None),
    ],
)
async def test_unlisted_or_modified_reference_cannot_access_s3(s3, field, value):
    with pytest.raises(StorageError):
        await storage(s3[0]).read_document(REF.model_copy(update={field: value}))


@pytest.mark.parametrize(
    "name",
    [
        "../result.json",
        "/result.json",
        "folder//result.json",
        "folder/%2e%2e/result.json",
        "s3://evil/key",
        "a\\b",
        "a\nfile",
    ],
)
async def test_unsafe_artifact_references_rejected_before_aws(s3, name):
    with pytest.raises(StorageError):
        await storage(s3[0]).write_artifact(JOB, name, b"{}", "application/json")


async def test_result_artifact_matches_backend_tenant_job_prefix(s3):
    client, stub = s3
    expected = f"agent-artifacts/7/{JOB}/reports/result.json"
    stub.add_response(
        "put_object",
        {},
        {
            "Bucket": "controlled-artifact-bucket",
            "Key": expected,
            "Body": b"{}",
            "ContentType": "application/json",
        },
    )
    assert (
        await storage(client).write_artifact(JOB, "reports/result.json", b"{}", "application/json")
        == expected
    )
    with pytest.raises(StorageError):
        await storage(client).write_artifact(str(uuid4()), "result.json", b"{}", "application/json")


@pytest.mark.parametrize(
    "code,status,error_type",
    [
        ("AccessDenied", 403, StorageError),
        ("NoSuchKey", 404, StorageError),
        ("ServiceUnavailable", 503, RetryableStorageError),
        ("SlowDown", 429, RetryableStorageError),
    ],
)
async def test_s3_errors_are_classified_without_provider_content(s3, code, status, error_type):
    client, stub = s3
    stub.add_client_error(
        "get_object",
        code,
        "private provider text",
        http_status_code=status,
        expected_params={"Bucket": BUCKET, "Key": KEY},
    )
    with pytest.raises(error_type) as error:
        await storage(client).read_document(REF)
    assert "private" not in str(error.value)


def test_manifest_resolves_actual_cms_asset_and_pi_bindings():
    manifest = {
        "inputs": {"file": REF.model_dump()},
        "references": [
            {
                "kind": "cms_asset",
                "document_id": 22,
                "document_version_id": 41,
                "storage": {"bucket": BUCKET, "region": "us-east-1", "object_key": KEY},
            }
        ],
    }
    instance = S3Storage.from_cms_manifest(
        Mock(),
        "controlled-artifact-bucket",
        "agent-artifacts/",
        tenant_id=7,
        job_id=JOB,
        manifest=manifest,
        source_prefixes=PREFIXES,
    )
    assert list(instance._references.values()) == [FROZEN]
    pi_key = "cms-prefix/pi-attachments/7/11.pdf"
    manifest = {
        "inputs": {
            "file": {
                "document_id": "11",
                "object_key": pi_key,
                "version_id": "PI-2",
                "sha256": None,
            }
        },
        "references": [
            {
                "kind": "cms_pi_document",
                "pi_document_id": 11,
                "pi_version": "PI-2",
                "storage": {
                    "bucket": BUCKET,
                    "region": "us-east-1",
                    "object_key": pi_key,
                },
            }
        ],
    }
    instance = S3Storage.from_cms_manifest(
        Mock(),
        "controlled-artifact-bucket",
        "agent-artifacts/",
        tenant_id=7,
        job_id=JOB,
        manifest=manifest,
        source_prefixes=PREFIXES,
    )
    ref = list(instance._references.values())[0]
    assert ref.cms_revision == "PI-2" and ref.aws_version_id is None
    manifest["references"][0]["storage"]["object_key"] = "other"
    with pytest.raises(StorageError):
        S3Storage.from_cms_manifest(
            Mock(),
            "controlled-artifact-bucket",
            "agent-artifacts/",
            tenant_id=7,
            job_id=JOB,
            manifest=manifest,
            source_prefixes=PREFIXES,
        )


def test_unscoped_source_prefix_or_tenant_is_rejected():
    with pytest.raises(StorageError):
        S3Storage(
            Mock(),
            "controlled-artifact-bucket",
            "agent-artifacts/",
            tenant_id=7,
            job_id=JOB,
            authorized_references=(FROZEN,),
            source_prefixes={BUCKET: ("cms-prefix/",)},
        )
    with pytest.raises(StorageError):
        S3Storage(
            Mock(),
            "controlled-artifact-bucket",
            "agent-artifacts/",
            tenant_id=True,
            job_id=JOB,
            authorized_references=(),
            source_prefixes={},
        )


@pytest.mark.parametrize(
    "manifest",
    [
        None,
        {"inputs": []},
        {"references": [None]},
        {"references": [{"storage": "invalid"}]},
    ],
)
def test_invalid_manifest_metadata_fails_closed(manifest):
    with pytest.raises(StorageError):
        S3Storage.from_cms_manifest(
            Mock(),
            "controlled-artifact-bucket",
            "agent-artifacts/",
            tenant_id=7,
            job_id=JOB,
            manifest=manifest,
            source_prefixes=PREFIXES,
        )


def test_s3_factory_requires_explicit_region_and_bounds_sdk_retries():
    factory = Mock()
    with pytest.raises(AgentStudioError):
        build_cms_s3_client("", client_factory=factory)
    factory.assert_not_called()
    build_cms_s3_client("eu-west-1", client_factory=factory)
    assert factory.call_args.args == ("s3",)
    assert factory.call_args.kwargs["region_name"] == "eu-west-1"
    assert factory.call_args.kwargs["config"].retries["total_max_attempts"] == 3


async def test_artifact_backend_guard_rejects_embedded_double_dot(s3):
    with pytest.raises(StorageError):
        await storage(s3[0]).write_artifact(JOB, "result..json", b"{}", "application/json")


async def test_s3_write_error_does_not_return_an_artifact_reference(s3):
    client, stub = s3
    stub.add_client_error(
        "put_object",
        "AccessDenied",
        "private provider details",
        http_status_code=403,
        expected_params={
            "Bucket": "controlled-artifact-bucket",
            "Key": f"agent-artifacts/7/{JOB}/result.json",
            "Body": b"{}",
            "ContentType": "application/json",
        },
    )
    with pytest.raises(StorageError) as error:
        await storage(client).write_artifact(JOB, "result.json", b"{}", "application/json")
    assert "private" not in str(error.value)
