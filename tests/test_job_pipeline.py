import asyncio
import json
import os
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from threading import Barrier, Event
from time import monotonic
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from agent_studio.adapters.sqs_job_queue import SqsDeadLetterQueue, SqsJobQueue, SqsResponseQueue
from agent_studio.api.main import create_app
from agent_studio.application.health import PipelineHealthMonitor
from agent_studio.application.outbox import publish_next, publisher_operation
from agent_studio.bootstrap import (
    build_completion_dlq_depth_probe,
    build_dlq_depth_probe,
    build_job_store,
    build_yaml_job_runner,
)
from agent_studio.core.config import DispatchPolicy, Settings, WorkerHealthPolicy, WorkerRetryPolicy
from agent_studio.core.exceptions import RetryableError, WorkflowSpecError
from agent_studio.core.logging import JsonFormatter
from agent_studio.ports.job_queue import DeadLetterMessage, JobDelivery, JobQueue
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.tools.stub import CleanText, CountWords
from agent_studio.worker import job_worker
from agent_studio.worker.__main__ import _serve
from agent_studio.worker.job_worker import process_next
from tests.harvest_pdf_worker import (
    HARVEST_PDF_JOB,
    HARVEST_PDF_RESPONSES,
    HARVEST_REPEAT_PDF,
    PDF,
    mock_pdf_s3,
    pdf_job_inputs,
    repeated_pdf_page,
)
from tests.harvest_worker import harvest_anthropic_api, harvest_inputs
from tests.pdf_s3_fixture import mock_pdf_s3 as stub_pdf_s3
from tests.pi_pdf_worker import PI_MULTI_JOB, PI_MULTI_PDF, PI_PDF, PI_PDF_JOB, pi_pdf_inputs

pytestmark = pytest.mark.skipif(
    not os.getenv("AGENT_STUDIO_TEST_DATABASE_URL"),
    reason="Requires a dedicated empty PostgreSQL test database and the infra extra",
)

QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/test-requests"
RESPONSE_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/test-responses"
WORKFLOW = Path(__file__).resolve().parents[1] / "workflows/examples/two_step_stub.yaml"
PI_WORKFLOW = WORKFLOW.parent.parent / "pi_from_normalized.yaml"
PI_COVERAGE_WORKFLOW = PI_WORKFLOW.with_name("pi_from_normalized_v2.yaml")
PI_PDF_WORKFLOW = PI_WORKFLOW.with_name("pi_extraction_v2.yaml")
PI_LAYOUT_WORKFLOW = PI_PDF_WORKFLOW.with_name("pi_extraction_v3.yaml")
HARVEST_WORKFLOW = WORKFLOW.parent.parent / "harvest_from_normalized.yaml"
HARVEST_DUPLICATE_WORKFLOW = HARVEST_WORKFLOW.with_name("harvest_from_normalized_v2.yaml")
HARVEST_PDF_WORKFLOW = HARVEST_WORKFLOW.with_name("harvest_claims.yaml")
HARVEST_PDF_V2_WORKFLOW = HARVEST_WORKFLOW.with_name("harvest_claims_v2.yaml")
PI_FIXTURE = Path(__file__).resolve().parent / "fixtures/section_extraction.json"
HARVEST_DUPLICATE_FIXTURE = PI_FIXTURE.with_name("harvest_duplicate_responses.json")


@pytest.fixture
def empty_pipeline_db(monkeypatch):
    from alembic import command
    from alembic.config import Config
    from psycopg import connect

    from agent_studio.adapters.postgres_job_store import PostgresJobStore

    dsn = os.environ["AGENT_STUDIO_TEST_DATABASE_URL"]
    monkeypatch.setenv("AGENT_STUDIO_DATABASE_URL", dsn)
    command.upgrade(Config(str(Path(__file__).resolve().parents[1] / "alembic.ini")), "head")
    with connect(dsn) as conn:
        if conn.execute("SELECT EXISTS (SELECT 1 FROM agent.jobs)").fetchone()[0]:
            pytest.fail("Use an empty database dedicated to the pipeline tests")

        conn.commit()
        yield PostgresJobStore(dsn), conn


@pytest.fixture
def pipeline_db(empty_pipeline_db):
    store, conn = empty_pipeline_db
    spec = load_workflow(WORKFLOW)
    job = store.submit(spec.id, spec.version, {"text": "Hello   agent studio"})
    try:
        yield store, job, conn
    finally:
        conn.rollback()
        conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job.job_id,))


@pytest.fixture
def completion_pipeline_db(pipeline_db):
    _, job, conn = pipeline_db
    settings = Settings(env="local", sqs_response_queue_url=RESPONSE_QUEUE_URL)
    return build_job_store(settings), job, conn, settings


@pytest.fixture
def sqs():
    import boto3
    from botocore.stub import Stubber

    client = boto3.client(
        "sqs",
        region_name="us-east-1",
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    with Stubber(client) as stubber:
        yield SqsJobQueue(client, QUEUE_URL), stubber
        stubber.assert_no_pending_responses()


def _pipeline_queue(sqs):
    endpoint = os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL")
    if not endpoint:
        queue, stubber = sqs
        return queue, stubber, QUEUE_URL

    import boto3

    client = boto3.client(
        "sqs",
        region_name="us-east-1",
        endpoint_url=endpoint,
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    queue_url = client.create_queue(QueueName=f"pipeline-{uuid4().hex}")["QueueUrl"]
    return SqsJobQueue(client, queue_url), None, queue_url


def _expect_one_delivery(stubber, queue_url, job_id):
    if stubber is None:
        return
    body = f'{{"job_id":"{job_id}"}}'
    stubber.add_response(
        "send_message", {"MessageId": "msg"}, {"QueueUrl": queue_url, "MessageBody": body}
    )
    stubber.add_response(
        "receive_message",
        {"Messages": [{"Body": body, "ReceiptHandle": "receipt"}]},
        {"QueueUrl": queue_url, "MaxNumberOfMessages": 1, "WaitTimeSeconds": 20},
    )
    stubber.add_response("delete_message", {}, {"QueueUrl": queue_url, "ReceiptHandle": "receipt"})


@pytest.mark.parametrize(
    "workflow_path", [WORKFLOW, PI_WORKFLOW, PI_COVERAGE_WORKFLOW], ids=lambda path: path.stem
)
async def test_authenticated_api_submits_and_reads_workflow_job(
    empty_pipeline_db, sqs, workflow_path
):
    from httpx import ASGITransport, AsyncClient

    store, conn = empty_pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    token = "local-test-cms-token-at-least-32-characters"
    spec = load_workflow(workflow_path)
    include_stubs = workflow_path == WORKFLOW
    settings = Settings(
        cms_api_token=token,
        job_api_workflow_files=[workflow_path],
        job_api_allow_stub_tools=include_stubs,
    )
    app = create_app(settings=settings, job_store=store)
    run = build_yaml_job_runner(settings, [spec], store, include_stubs=include_stubs)
    headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": "cms-request-1"}
    if include_stubs:
        inputs = {"text": "Hello   agent studio"}
        changed_inputs = {"text": "different"}
    else:
        inputs = json.loads(PI_FIXTURE.read_text(encoding="utf-8"))
        if workflow_path == PI_COVERAGE_WORKFLOW:
            inputs["required_section_codes"] = [
                entry["code"] for entry in inputs["taxonomy"]["entries"]
            ]
        changed_inputs = {**inputs, "document": {**inputs["document"], "document_id": "different"}}
    payload = {"workflow_id": spec.id, "workflow_version": spec.version, "inputs": inputs}
    job_id = None
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            first, retry = await asyncio.gather(
                *(client.post("/v1/jobs", headers=headers, json=payload) for _ in range(2))
            )
            assert first.status_code == retry.status_code == 202, (first.text, retry.text)
            job_id = first.json()["job_id"]
            assert retry.json()["job_id"] == job_id
            path = first.headers["Location"]
            assert first.headers["Cache-Control"] == "no-store"
            assert "inputs" not in first.json()
            changed = {**payload, "inputs": changed_inputs}
            assert (await client.post("/v1/jobs", headers=headers, json=changed)).status_code == 409
            assert conn.execute("SELECT count(*) FROM agent.outbox").fetchone()[0] == 1
            conn.commit()

            assert (await client.get(path, headers=headers)).json()["status"] == "queued"
            assert (await client.get(f"{path}/result", headers=headers)).status_code == 409
            _expect_one_delivery(stubber, queue_url, job_id)

            assert await publish_next(store, queue)
            assert await process_next(store, queue, run)
            assert (await client.get(path, headers=headers)).json()["status"] == "completed"
            result = await client.get(f"{path}/result", headers=headers)
            assert result.status_code == 200
            output = result.json()["output"]
            if include_stubs:
                assert output == {"text": "Hello agent studio", "word_count": 3}
            else:
                assert output["validation"] == {"passed": True, "issues": []}
                sections = output["sections"]["sections"]
                assert [
                    (section["taxonomy_code"], section["page_start"], section["page_end"])
                    for section in sections
                ] == [("4.1", 1, 2), ("4.4", 2, 2)]
                assert [section["source_block_ids"] for section in sections] == [
                    ["p1_indications", "p1_body", "p2_continued"],
                    ["p2_safety", "p2_table"],
                ]
                checkpoints = conn.execute(
                    "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s",
                    (job_id,),
                ).fetchall()
                expected_checkpoints = {
                    "sections": output["sections"],
                    "validate": output["validation"],
                }
                if workflow_path == PI_COVERAGE_WORKFLOW:
                    assert output["coverage"] == {
                        "passed": True,
                        "issues": [],
                        "covered_codes": inputs["required_section_codes"],
                        "missing_codes": [],
                        "review_codes": [],
                    }
                    expected_checkpoints["coverage"] = output["coverage"]
                assert dict(checkpoints) == expected_checkpoints
    finally:
        if job_id is not None:
            conn.rollback()
            conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job_id,))


@pytest.fixture
def harvest_provider(workflow_path):
    pytest.importorskip("anthropic")
    fixture_name = (
        HARVEST_DUPLICATE_FIXTURE.name
        if workflow_path == HARVEST_DUPLICATE_WORKFLOW
        else "harvest_workflow_responses.json"
    )
    with harvest_anthropic_api(fixture_name) as provider:
        yield provider


@pytest.mark.parametrize(
    "workflow_path", [HARVEST_WORKFLOW, HARVEST_DUPLICATE_WORKFLOW], ids=lambda path: path.stem
)
async def test_harvest_workflow_runs_through_authenticated_api_and_queue(
    empty_pipeline_db, sqs, harvest_provider, workflow_path
):
    from httpx import ASGITransport, AsyncClient

    store, conn = empty_pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    spec = load_workflow(workflow_path)
    token = "local-test-cms-token-at-least-32-characters"
    settings = Settings(cms_api_token=token, job_api_workflow_files=[workflow_path])
    app = create_app(settings=settings, job_store=store)
    requests, expected_calls = harvest_provider
    run = build_yaml_job_runner(settings, [spec], store)
    headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": "harvest-smoke"}
    inputs = harvest_inputs()
    expected_blocks = [["promo-display"], ["promo-case"]]
    if workflow_path == HARVEST_DUPLICATE_WORKFLOW:
        fixture = json.loads(HARVEST_DUPLICATE_FIXTURE.read_text(encoding="utf-8"))
        repeat_block = fixture["repeat_source_block_id"]
        inputs["document"]["reading_order"].insert(1, repeat_block)
        expected_blocks.insert(1, [repeat_block])
    payload = {"workflow_id": spec.id, "workflow_version": spec.version, "inputs": inputs}
    job_id = None
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            job = await client.post("/v1/jobs", headers=headers, json=payload)
            assert job.status_code == 202, job.text
            job_id = job.json()["job_id"]
            path = job.headers["Location"]
            assert (await client.get(path, headers=headers)).json()["status"] == "queued"
            _expect_one_delivery(stubber, queue_url, job_id)

            assert await publish_next(store, queue)
            assert await process_next(store, queue, run)
            status = (await client.get(path, headers=headers)).json()
            assert status["status"] == "completed" and status["attempts"] == 1
            response = await client.get(f"{path}/result", headers=headers)
            assert response.status_code == 200, response.text
            output = response.json()["output"]

        assert len(requests) == expected_calls
        assert all(
            request["output_config"]["format"]["type"] == "json_schema" for request in requests
        )
        assert output["claims"]["document_id"] == inputs["document"]["document_id"]
        claims = output["claims"]["claims"]
        assert [claim["source_block_ids"] for claim in claims] == expected_blocks
        assert [warning["code"] for warning in output["claims"]["warnings"]] == [
            "invalid_claim_source"
        ]
        assessments = output["evidence"]["results"]
        first, last = assessments[0], assessments[-1]
        assert [assessment["claim_id"] for assessment in assessments] == [
            claim["claim_id"] for claim in claims
        ]
        assert first["support_status"] == "supported"
        assert first["evidence"][0]["section_id"] == inputs["reference_sections"][0]["section_id"]
        assert last["support_status"] == "insufficient_evidence" and last["evidence"] == []
        assert output["validation"] == {"passed": True, "issues": []}
        checkpoints = conn.execute(
            "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s", (job_id,)
        ).fetchall()
        expected_checkpoints = {
            "claims": output["claims"],
            "mapping": output["evidence"],
            "validate": output["validation"],
        }
        if workflow_path == HARVEST_DUPLICATE_WORKFLOW:
            groups = output["duplicates"]["groups"]
            assert len(groups) == 1
            assert groups[0]["occurrences"] == [
                {
                    field: claim[field]
                    for field in ("claim_id", "page_number", "source_block_ids", "source_quote")
                }
                for claim in claims[:2]
            ]
            assert assessments[1]["support_status"] == "supported"
            expected_checkpoints["duplicates"] = output["duplicates"]
        assert dict(checkpoints) == expected_checkpoints
    finally:
        if job_id is not None:
            conn.rollback()
            conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job_id,))


@pytest.mark.parametrize(
    ("workflow", "repeat"),
    [
        pytest.param(HARVEST_PDF_WORKFLOW, False, id="v1"),
        pytest.param(HARVEST_PDF_V2_WORKFLOW, False, id="v2-original"),
        pytest.param(HARVEST_PDF_V2_WORKFLOW, True, id="v2-repeated-page"),
    ],
)
async def test_harvest_pdf_runs_through_authenticated_api_and_queue(
    empty_pipeline_db, sqs, workflow, repeat
):
    from httpx import ASGITransport, AsyncClient

    pytest.importorskip("anthropic")
    store, conn = empty_pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    spec = load_workflow(workflow)
    token = "local-test-cms-token-at-least-32-characters"
    headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": "harvest-pdf-smoke"}
    fixture = HARVEST_REPEAT_PDF if repeat else HARVEST_PDF_JOB
    pdf = repeated_pdf_page() if repeat else PDF
    response_fixture = HARVEST_REPEAT_PDF.name if repeat else HARVEST_PDF_RESPONSES
    inputs = pdf_job_inputs(fixture, pdf)
    payload = {"workflow_id": spec.id, "workflow_version": spec.version, "inputs": inputs}
    job_id = None
    try:
        with mock_pdf_s3(fixture, pdf), harvest_anthropic_api(response_fixture) as provider:
            settings = Settings(cms_api_token=token, job_api_workflow_files=[workflow])
            app = create_app(settings=settings, job_store=store)
            run = build_yaml_job_runner(settings, [spec], store)
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                job = await client.post("/v1/jobs", headers=headers, json=payload)
                assert job.status_code == 202, job.text
                job_id = job.json()["job_id"]
                path = job.headers["Location"]
                assert (await client.get(path, headers=headers)).json()["status"] == "queued"
                _expect_one_delivery(stubber, queue_url, job_id)

                assert await publish_next(store, queue)
                assert await process_next(store, queue, run)
                status = (await client.get(path, headers=headers)).json()
                assert status["status"] == "completed" and status["attempts"] == 1
                response = await client.get(f"{path}/result", headers=headers)
                assert response.status_code == 200, response.text
                result = response.json()
                assert (result["workflow"], result["version"]) == (spec.id, spec.version)
                output = result["output"]

        requests, expected_calls = provider
        assert len(requests) == expected_calls == (6 if repeat else 4)
        assert output["claims"]["document_id"] == inputs["document"]["document_id"]
        claims = output["claims"]["claims"]
        block_ids = ["p1_b1", "p2_b1", "p3_b1"] if repeat else ["p1_b1", "p2_b1"]
        assert [(claim["page_number"], claim["source_block_ids"]) for claim in claims] == [
            (page, [block_id]) for page, block_id in enumerate(block_ids, start=1)
        ]
        assessments = output["evidence"]["results"]
        assert [item["claim_id"] for item in assessments] == [claim["claim_id"] for claim in claims]
        reference = inputs["reference_sections"][0]
        for index, item in enumerate(assessments):
            if index == 1:
                assert item["support_status"] == "insufficient_evidence" and item["evidence"] == []
            else:
                assert item["support_status"] == "supported"
                assert item["evidence"] == [
                    {
                        "section_id": reference["section_id"],
                        "quote": reference["content"],
                        "page_number": reference["page_start"],
                        "source_block_ids": reference["source_block_ids"],
                    }
                ]
        if spec.version == 2:
            groups = output["duplicates"]["groups"]
            if repeat:
                assert len(groups) == 1
                assert claims[0]["claim_id"] != claims[2]["claim_id"]
                assert groups[0]["occurrences"] == [
                    {
                        field: claim[field]
                        for field in ("claim_id", "page_number", "source_block_ids", "source_quote")
                    }
                    for claim in (claims[0], claims[2])
                ]
            else:
                assert groups == []
        assert output["validation"] == {"passed": True, "issues": []}
        checkpoints = dict(
            conn.execute(
                "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s", (job_id,)
            ).fetchall()
        )
        expected_steps = {"extract", "normalize", "claims", "mapping", "validate"}
        if spec.version == 2:
            expected_steps.add("duplicates")
            assert checkpoints["duplicates"] == output["duplicates"]
        assert set(checkpoints) == expected_steps
        assert checkpoints["extract"]["page_count"] == len(block_ids)
        assert checkpoints["extract"]["extractor"]["name"] == "pymupdf"
        assert checkpoints["normalize"] == {
            **checkpoints["extract"],
            "reading_order": block_ids,
        }
    finally:
        if job_id is not None:
            conn.rollback()
            conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job_id,))


@pytest.mark.parametrize(
    ("version", "fixture", "pdf_path"),
    [(2, PI_PDF_JOB, PI_PDF), (3, PI_PDF_JOB, PI_PDF), (3, PI_MULTI_JOB, PI_MULTI_PDF)],
    ids=["v2", "v3", "v3-multicolumn"],
)
async def test_pi_extraction_from_pdf(empty_pipeline_db, sqs, version, fixture, pdf_path):
    from httpx import ASGITransport, AsyncClient

    store, conn = empty_pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    workflows = [PI_PDF_WORKFLOW, PI_LAYOUT_WORKFLOW]
    specs = [load_workflow(path) for path in workflows]
    inputs = pi_pdf_inputs(fixture, pdf_path)
    expected = json.loads(fixture.read_text(encoding="utf-8"))["expected"]
    token = "local-test-cms-token-at-least-32-characters"
    headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": f"pi-pdf-v{version}-smoke"}
    payload = {"workflow_id": "pi_extraction", "workflow_version": version, "inputs": inputs}
    job_id = None
    try:
        with stub_pdf_s3(fixture, pdf_path):
            settings = Settings(cms_api_token=token, job_api_workflow_files=workflows)
            app = create_app(settings=settings, job_store=store)
            run = build_yaml_job_runner(settings, specs, store)
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                job = await client.post("/v1/jobs", headers=headers, json=payload)
                assert job.status_code == 202, job.text
                job_id = job.json()["job_id"]
                path = job.headers["Location"]
                assert (await client.get(path, headers=headers)).json()["status"] == "queued"
                _expect_one_delivery(stubber, queue_url, job_id)

                assert await publish_next(store, queue)
                assert await process_next(store, queue, run)
                status = (await client.get(path, headers=headers)).json()
                assert status["status"] == "completed" and status["attempts"] == 1
                response = await client.get(f"{path}/result", headers=headers)
                assert response.status_code == 200, response.text
                result = response.json()

        assert (result["workflow"], result["version"]) == ("pi_extraction", version)
        output = result["output"]
        extraction = output["sections"]
        assert extraction["document_id"] == inputs["document"]["document_id"]
        assert extraction["unassigned_block_ids"] == expected["unassigned_block_ids"]
        for section, expected_section in zip(
            extraction["sections"], expected["sections"], strict=True
        ):
            assert {field: section[field] for field in expected_section} == expected_section
            assert section["review_required"] is False
        assert output["validation"] == {"passed": True, "issues": []}
        assert output["coverage"] == {
            "passed": True,
            "issues": [],
            "covered_codes": inputs["required_section_codes"],
            "missing_codes": [],
            "review_codes": [],
        }

        checkpoints = dict(
            conn.execute(
                "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s", (job_id,)
            ).fetchall()
        )
        extracted = checkpoints["extract"]
        pdf = extracted if version == 2 else extracted["document"]
        if version == 3:
            assert extracted["layout"]["document_id"] == extraction["document_id"]
            assert extracted["layout"]["columns_by_block"] == expected.get("columns_by_block", {})
            lines = extracted["layout"]["lines_by_block"]
            assert {
                block["block_id"]: block["text"]
                for page in pdf["pages"]
                for block in page["blocks"]
                if block["text"]
            } == {
                block_id: "\n".join(line["text"] for line in block)
                for block_id, block in lines.items()
            }
        assert pdf["extractor"]["name"] == "pymupdf" and pdf["page_count"] == 2
        assert [page["page_number"] for page in pdf["pages"]] == [1, 2]
        assert [block["block_id"] for page in pdf["pages"] for block in page["blocks"]] == expected[
            "reading_order"
        ]
        if "tables" in expected:
            assert {
                block["block_id"]: block["table_rows"]
                for page in pdf["pages"]
                for block in page["blocks"]
                if block["type"] == "table"
            } == expected["tables"]
        assert checkpoints == {
            "extract": extracted,
            "normalize": {**pdf, "reading_order": expected["reading_order"]},
            "sections": extraction,
            "validate": output["validation"],
            "coverage": output["coverage"],
        }
    finally:
        if job_id is not None:
            conn.rollback()
            conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job_id,))


async def test_published_workflow_version_runs_without_a_worker_yaml_file(empty_pipeline_db, sqs):
    from httpx import ASGITransport, AsyncClient

    store, conn = empty_pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    token = "local-test-cms-token-at-least-32-characters"
    headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": "published-workflow"}
    settings = Settings(cms_api_token=token)
    app = create_app(settings=settings, job_store=store)
    run = build_yaml_job_runner(settings, [], store)
    definition = {**load_workflow(PI_WORKFLOW).model_dump(mode="json"), "id": "published_pi_test"}
    inputs = json.loads(PI_FIXTURE.read_text(encoding="utf-8"))
    job_id = None
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            validated = await client.post(
                "/v1/workflows/validate", headers=headers, json=definition
            )
            assert validated.status_code == 200, validated.text
            path = f"/v1/workflows/{definition['id']}/versions/1"
            assert (await client.get(path, headers=headers)).status_code == 404
            payload = {"workflow_id": definition["id"], "workflow_version": 1, "inputs": inputs}
            assert (await client.post("/v1/jobs", headers=headers, json=payload)).status_code == 422

            first, retry = await asyncio.gather(
                *(client.post("/v1/workflows", headers=headers, json=definition) for _ in range(2))
            )
            assert sorted([first.status_code, retry.status_code]) == [200, 201], (
                first.text,
                retry.text,
            )
            assert first.headers["Location"] == retry.headers["Location"] == path
            assert (await client.get(path, headers=headers)).json() == definition
            assert (
                await client.post(
                    "/v1/workflows",
                    headers=headers,
                    json={
                        **definition,
                        "description": "Changed version one",
                    },
                )
            ).status_code == 409

            job = await client.post("/v1/jobs", headers=headers, json=payload)
            assert job.status_code == 202, job.text
            job_id = job.json()["job_id"]
            assert store.get(job_id).published_workflow_version == 1
            newer = {**definition, "version": 2, "output": {"different": True}}
            assert (
                await client.post("/v1/workflows", headers=headers, json=newer)
            ).status_code == 201
            _expect_one_delivery(stubber, queue_url, job_id)
            assert await publish_next(store, queue)
            assert await process_next(store, queue, run)
            result = await client.get(f"/v1/jobs/{job_id}/result", headers=headers)
            assert result.status_code == 200, result.text
            assert result.json()["version"] == 1
            output = result.json()["output"]
            assert output["validation"] == {"passed": True, "issues": []}
            assert len(output["sections"]["sections"]) == 2
    finally:
        conn.rollback()
        if job_id is not None:
            conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job_id,))
        conn.execute(
            "DELETE FROM agent.published_workflows WHERE workflow_id = %s", (definition["id"],)
        )


@pytest.mark.parametrize("failure", ["transient", "permanent", "missing", "invalid"])
async def test_worker_published_workflow_lookup_failure(empty_pipeline_db, monkeypatch, failure):
    from httpx import ASGITransport, AsyncClient
    from psycopg.errors import ConnectionFailure, InvalidPassword

    _, conn = empty_pipeline_db
    token = "local-test-cms-token-at-least-32-characters"
    settings = Settings(env="local", cms_api_token=token, sqs_response_queue_url=RESPONSE_QUEUE_URL)
    store = build_job_store(settings)
    reader = build_job_store(settings)
    spec = load_workflow(WORKFLOW)
    if failure == "invalid":
        # Emulate a stored definition that bypassed the publication endpoint.
        spec.steps[0].config = {"unsupported": True}
    assert store.publish_workflow(spec)
    job = store.submit(spec.id, spec.version, {"text": "Hello   agent studio"}, published=True)
    queue = AsyncMock(spec=JobQueue)
    queue.receive.return_value = JobDelivery(job.job_id, "first-receipt")
    policy = WorkerRetryPolicy(max_attempts=2, initial_seconds=120, max_seconds=150)
    runner = build_yaml_job_runner(settings, [], reader, include_stubs=True)
    observed_errors = []
    calls = []
    detail = "private connection detail"
    driver_error = ConnectionFailure(detail) if failure == "transient" else InvalidPassword(detail)
    clean = CleanText.execute
    count = CountWords.execute

    def unavailable():
        raise driver_error

    async def run(owner):
        try:
            return await runner(owner)
        except Exception as exc:
            observed_errors.append(exc)
            raise

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def track_count(self, inputs, context):
        calls.append("count")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)
    try:
        assert await publish_next(store, queue)
        with monkeypatch.context() as fault:
            if failure in ("transient", "permanent"):
                fault.setattr(reader, "_connect", unavailable)
            elif failure == "missing":
                # The database foreign key prevents a real orphaned pinned job.
                fault.setattr(reader, "get_workflow", lambda *_: None)
            if failure == "transient":
                app = create_app(settings=settings, job_store=reader)
                headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": "lookup-fault"}
                async with AsyncClient(
                    transport=ASGITransport(app=app), base_url="http://test"
                ) as client:
                    with pytest.raises(ConnectionFailure) as get_error:
                        await client.get(
                            f"/v1/workflows/{spec.id}/versions/{spec.version}", headers=headers
                        )
                    with pytest.raises(ConnectionFailure) as submit_error:
                        await client.post(
                            "/v1/jobs",
                            headers=headers,
                            json={
                                "workflow_id": spec.id,
                                "workflow_version": spec.version,
                                "inputs": job.inputs,
                            },
                        )
                assert get_error.value is submit_error.value is driver_error
            assert await process_next(store, queue, run, retry_policy=policy)
        assert calls == []
        assert (
            conn.execute(
                "SELECT step_id FROM agent.step_checkpoints WHERE job_id = %s", (job.job_id,)
            ).fetchall()
            == []
        )
        saved = store.get(job.job_id)
        assert saved.published_workflow_version == spec.version
        assert saved.attempts == 1 and saved.result is None
        (observed,) = observed_errors
        if failure != "transient":
            expected = InvalidPassword if failure == "permanent" else WorkflowSpecError
            assert isinstance(observed, expected)
            assert (saved.status, saved.error, saved.retry_at) == (
                "failed",
                expected.__name__,
                None,
            )
            assert conn.execute(
                "SELECT destination FROM agent.outbox WHERE job_id = %s", (job.job_id,)
            ).fetchall() == [("request",)]
            assert not await publish_next(store, queue)
            return

        assert saved.status == "queued", saved.error
        assert isinstance(observed, RetryableError)
        assert observed.__cause__ is driver_error and detail not in str(observed)
        assert saved.error is None and saved.retry_at is not None
        assert conn.execute(
            "SELECT destination, ready_at FROM agent.outbox "
            "WHERE job_id = %s AND published_at IS NULL",
            (job.job_id,),
        ).fetchall() == [("request", saved.retry_at)]
        assert not await publish_next(store, queue)
        newer = spec.model_copy(update={"version": spec.version + 1, "output": {"newer": True}})
        assert store.publish_workflow(newer)
        conn.execute("UPDATE agent.jobs SET retry_at = now() WHERE job_id = %s", (job.job_id,))
        conn.execute(
            "UPDATE agent.outbox SET available_at = now() "
            "WHERE job_id = %s AND published_at IS NULL",
            (job.job_id,),
        )
        conn.commit()
        assert await publish_next(store, queue)
        queue.receive.return_value = JobDelivery(job.job_id, "retry-receipt")
        assert await process_next(store, queue, runner, retry_policy=policy)
        completed = store.get(job.job_id)
        assert (completed.status, completed.attempts) == ("completed", 2)
        assert completed.published_workflow_version == spec.version
        assert completed.result == {
            "workflow": spec.id,
            "version": spec.version,
            "output": {"text": "Hello agent studio", "word_count": 3},
        }
        assert calls == ["clean", "count"]
        assert conn.execute(
            "SELECT attempt, published_at FROM agent.outbox "
            "WHERE job_id = %s AND destination = 'response'",
            (job.job_id,),
        ).fetchall() == [(0, None)]
    finally:
        conn.rollback()
        conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (job.job_id,))
        conn.execute("DELETE FROM agent.published_workflows WHERE workflow_id = %s", (spec.id,))


async def test_worker_retries_from_the_last_checkpoint_after_backoff(pipeline_db, sqs, monkeypatch):
    store, job, conn = pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    policy = WorkerRetryPolicy(max_attempts=2, initial_seconds=120, max_seconds=150)
    calls = []
    clean = CleanText.execute
    count = CountWords.execute

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def fail_count_once(self, inputs, context):
        calls.append("count")
        if calls.count("count") == 1:
            raise RetryableError("Temporary test failure")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", fail_count_once)
    settings = Settings(env="local", worker_retry=policy)
    run = build_yaml_job_runner(settings, [load_workflow(WORKFLOW)], store, include_stubs=True)

    _expect_one_delivery(stubber, queue_url, job.job_id)
    assert await publish_next(store, queue, max_attempts=policy.max_attempts)
    assert await process_next(store, queue, run, retry_policy=policy)
    queued = store.get(job.job_id)
    assert queued.status == "queued" and queued.attempts == 1 and queued.error is None
    assert calls == ["clean", "count"]
    assert conn.execute(
        "SELECT step_id FROM agent.step_checkpoints WHERE job_id = %s", (job.job_id,)
    ).fetchall() == [("clean",)]
    assert conn.execute(
        """
        SELECT outbox.available_at = jobs.retry_at AND outbox.ready_at = jobs.retry_at,
               extract(epoch FROM (outbox.available_at - jobs.updated_at))
        FROM agent.outbox JOIN agent.jobs USING (job_id)
        WHERE job_id = %s AND published_at IS NULL
        """,
        (job.job_id,),
    ).fetchone() == (True, 120)
    assert not await publish_next(store, queue, max_attempts=policy.max_attempts)

    # A redelivery from the earlier attempt must respect the stored retry time too.
    _expect_one_delivery(stubber, queue_url, job.job_id)
    await queue.publish(job.job_id)
    assert await process_next(store, queue, run, retry_policy=policy)
    assert calls == ["clean", "count"]
    assert store.get(job.job_id).attempts == 1

    # Advance just this job's timestamps instead of sleeping for the configured delay.
    conn.execute("UPDATE agent.jobs SET retry_at = now() WHERE job_id = %s", (job.job_id,))
    conn.execute(
        "UPDATE agent.outbox SET available_at = now() WHERE job_id = %s AND published_at IS NULL",
        (job.job_id,),
    )
    conn.commit()
    _expect_one_delivery(stubber, queue_url, job.job_id)
    assert await publish_next(store, queue, max_attempts=policy.max_attempts)
    assert await process_next(store, queue, run, retry_policy=policy)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == 2
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert calls == ["clean", "count", "count"]


async def test_dead_letter_replay_resumes_saved_checkpoint(pipeline_db, monkeypatch, caplog):
    import boto3

    endpoint = os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL")
    if not endpoint:
        pytest.skip("Requires an SQS emulator for dead-letter delivery and replay")
    caplog.set_level("INFO", logger="agent_studio")
    store, job, conn = pipeline_db
    client = boto3.client(
        "sqs",
        endpoint_url=endpoint,
        region_name="us-east-1",
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    request_url = client.create_queue(QueueName=f"requests-{uuid4().hex}")["QueueUrl"]
    dead_letter_url = client.create_queue(QueueName=f"exhausted-{uuid4().hex}")["QueueUrl"]
    requests = SqsJobQueue(client, request_url)
    dead_letters = SqsDeadLetterQueue(client, dead_letter_url)
    policy = WorkerRetryPolicy(max_attempts=2, initial_seconds=0)
    settings = Settings(env="local", worker_retry=policy)
    run = build_yaml_job_runner(settings, [load_workflow(WORKFLOW)], store, include_stubs=True)
    calls = []
    clean, count = CleanText.execute, CountWords.execute

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def track_count(self, inputs, context):
        calls.append("count")
        if calls.count("count") < 4:
            raise RetryableError("Transient test failure")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)

    async def dispatch_and_run():
        assert await publish_next(store, requests, max_attempts=2, dead_letters=dead_letters)
        assert await process_next(store, requests, run, retry_policy=policy)

    await dispatch_and_run()
    await dispatch_and_run()
    failed = store.get(job.job_id)
    assert failed.status == "failed" and failed.attempts == 2
    assert calls == ["clean", "count", "count"]
    assert not await publish_next(store, requests, max_attempts=2)
    assert await publish_next(store, requests, max_attempts=2, dead_letters=dead_letters)

    delivered = client.receive_message(QueueUrl=dead_letter_url, VisibilityTimeout=0)["Messages"]
    (delivery,) = delivered
    message = DeadLetterMessage.model_validate_json(delivery["Body"])
    assert message.job_id == job.job_id
    assert conn.execute(
        "SELECT destination, published_at IS NOT NULL FROM agent.outbox WHERE event_id = %s",
        (message.event_id,),
    ).fetchone() == ("dead_letter", True)
    conn.commit()

    env = dict(
        os.environ,
        AWS_ENDPOINT_URL_SQS=endpoint,
        AWS_DEFAULT_REGION="us-east-1",
        AWS_ACCESS_KEY_ID="local-test",
        AWS_SECRET_ACCESS_KEY="local-test",
        AGENT_STUDIO_LOG_LEVEL="INFO",
        AGENT_STUDIO_SQS_REQUEST_QUEUE_URL=request_url,
        AGENT_STUDIO_SQS_DEAD_LETTER_QUEUE_URL=dead_letter_url,
    )

    replay_logs = []

    async def replay_command():
        result = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-m", "agent_studio.worker", "replay-dead-letter"],
            env=env,
            capture_output=True,
            text=True,
            timeout=45,
        )
        assert result.returncode == 0, result.stderr
        replay_logs.extend(
            json.loads(line) for line in result.stderr.splitlines() if line.startswith("{")
        )
        return json.loads(result.stdout)["status"]

    assert await replay_command() == "replayed"
    queued = store.get(job.job_id)
    assert queued.status == "queued" and queued.attempts == 2 and queued.error is None
    await dead_letters.publish(message)
    assert await replay_command() == "already_replayed"
    assert (
        client.receive_message(QueueUrl=dead_letter_url, WaitTimeSeconds=0).get("Messages", [])
        == []
    )
    assert conn.execute(
        """
        SELECT count(*) FROM agent.outbox
        WHERE job_id = %s AND destination = 'request' AND published_at IS NULL
        """,
        (job.job_id,),
    ).fetchone() == (1,)
    conn.commit()

    await dispatch_and_run()
    assert store.get(job.job_id).status == "queued"
    await dispatch_and_run()
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == 4
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert calls == ["clean", "count", "count", "count", "count"]
    assert not await publish_next(store, requests, max_attempts=2, dead_letters=dead_letters)

    formatter = JsonFormatter()
    logs = [json.loads(formatter.format(record)) for record in caplog.records]
    events = [log for log in logs + replay_logs if log.get("job_id") == job.job_id]
    assert [event["event"] for event in events] == [
        "job.retry_scheduled",
        "job.retries_exhausted",
        "dead_letter.published",
        "job.retry_scheduled",
        "job.replayed",
        "dead_letter.replay_duplicate",
    ]
    expected_metrics = [
        {"JobsRetryScheduled": (1, "Count"), "JobRetryDelay": (0, "Seconds")},
        {"JobsRetriesExhausted": (1, "Count")},
        {"DeadLetterMessagesPublished": (1, "Count")},
        {"JobsRetryScheduled": (1, "Count"), "JobRetryDelay": (0, "Seconds")},
        {"JobsReplayed": (1, "Count")},
        {"DeadLetterReplayDuplicates": (1, "Count")},
    ]
    for event, metrics in zip(events, expected_metrics, strict=True):
        metadata = event["_aws"]
        assert isinstance(metadata["Timestamp"], int)
        (directive,) = metadata["CloudWatchMetrics"]
        assert directive["Namespace"] == "AgentStudio/Worker"
        assert directive["Dimensions"] == [["service"]]
        assert {
            metric["Name"]: (event[metric["Name"]], metric["Unit"])
            for metric in directive["Metrics"]
        } == metrics
    assert [events[index]["attempt"] for index in (0, 1, 3)] == [1, 2, 3]
    assert [events[index]["attempt_in_run"] for index in (0, 1, 3)] == [1, 2, 1]
    assert all(events[index]["event_id"] == message.event_id for index in (2, 4, 5))


async def test_publisher_reclaims_stuck_outbox_event(pipeline_db, sqs, caplog):
    if not os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL"):
        pytest.skip("Requires an SQS emulator to verify publication after reclaim")
    caplog.set_level("INFO", logger="agent_studio.application.outbox")
    store, job, conn = pipeline_db
    queue, _, _ = _pipeline_queue(sqs)
    policy = DispatchPolicy(outbox_lease_seconds=45)
    publisher = publisher_operation(store, queue, dispatch=policy)
    stale_claim = store.claim_outbox(lease_seconds=policy.outbox_lease_seconds)
    assert stale_claim is not None and stale_claim.attempt == 1
    assert not await publisher()

    conn.execute(
        "UPDATE agent.outbox SET available_at = now() - interval '1 second' WHERE event_id = %s",
        (stale_claim.event_id,),
    )
    conn.commit()
    assert await publisher()
    assert not store.mark_published(stale_claim)
    assert conn.execute(
        "SELECT event_id, attempt, published_at IS NOT NULL FROM agent.outbox WHERE job_id = %s",
        (job.job_id,),
    ).fetchall() == [(stale_claim.event_id, 2, True)]

    run = build_yaml_job_runner(
        Settings(env="local"), [load_workflow(WORKFLOW)], store, include_stubs=True
    )
    assert await process_next(store, queue, run)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == 1
    (event,) = [
        record.fields for record in caplog.records if record.getMessage() == "outbox.reclaimed"
    ]
    assert event["event_id"] == stale_claim.event_id and event["OutboxClaimsRecovered"] == 1


async def test_publisher_reconciles_published_job_after_message_loss(pipeline_db, sqs, caplog):
    if not os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL"):
        pytest.skip("Requires an SQS emulator to simulate loss of a published message")
    caplog.set_level("INFO", logger="agent_studio.application.outbox")
    store, job, conn = pipeline_db
    queue, _, _ = _pipeline_queue(sqs)
    policy = DispatchPolicy(pickup_timeout_seconds=300)
    assert await publish_next(store, queue)
    assert not await publisher_operation(store, queue, dispatch=policy)()
    lost = await queue.receive()
    assert lost is not None and lost.job_id == job.job_id
    await queue.acknowledge(lost)
    queued = store.get(job.job_id)
    assert queued.status == "queued" and queued.attempts == 0

    conn.execute(
        "UPDATE agent.jobs SET updated_at = now() - interval '10 minutes' WHERE job_id = %s",
        (job.job_id,),
    )
    (original_event,) = conn.execute(
        """
        UPDATE agent.outbox SET published_at = now() - interval '6 minutes'
        WHERE job_id = %s RETURNING event_id
        """,
        (job.job_id,),
    ).fetchone()
    conn.commit()

    publishers = [publisher_operation(store, queue, dispatch=policy) for _ in range(2)]
    assert sorted(await asyncio.gather(*(publisher() for publisher in publishers))) == [False, True]
    (replacement,) = conn.execute(
        """
        SELECT event_id FROM agent.outbox
        WHERE job_id = %s AND replaces_event_id = %s AND published_at IS NOT NULL
        """,
        (job.job_id, original_event),
    ).fetchone()
    assert not await publisher_operation(store, queue, dispatch=policy)()
    run = build_yaml_job_runner(
        Settings(env="local"), [load_workflow(WORKFLOW)], store, include_stubs=True
    )
    assert await process_next(store, queue, run)
    await queue.publish(job.job_id)
    assert await process_next(store, queue, run)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == 1
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    (event,) = [
        record.fields
        for record in caplog.records
        if record.getMessage() == "job.dispatch_reconciled"
    ]
    assert event["event_id"] == replacement and event["replaces_event_id"] == original_event
    assert event["QueuedJobsReconciled"] == 1


async def test_pipeline_health_alerts_and_clears_using_postgres_and_sqs(
    pipeline_db, sqs, monkeypatch, caplog
):
    import boto3
    from httpx import ASGITransport, AsyncClient

    endpoint = os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL")
    if not endpoint:
        pytest.skip("Requires an SQS emulator to measure the dead-letter queue")
    for key, value in {
        "AWS_ENDPOINT_URL_SQS": endpoint,
        "AWS_DEFAULT_REGION": "us-east-1",
        "AWS_ACCESS_KEY_ID": "local-test",
        "AWS_SECRET_ACCESS_KEY": "local-test",
    }.items():
        monkeypatch.setenv(key, value)
    caplog.set_level("INFO", logger="agent_studio.application.health")
    store, job, conn = pipeline_db
    request_queue, _, _ = _pipeline_queue(sqs)
    client = boto3.client("sqs")
    dlq = client.create_queue(QueueName=f"health-dlq-{uuid4().hex}")["QueueUrl"]
    completion_dlq = client.create_queue(QueueName=f"completion-dlq-{uuid4().hex}")["QueueUrl"]
    deferred = store.submit(job.workflow_id, job.workflow_version, job.inputs)
    try:
        conn.execute(
            """
            UPDATE agent.jobs SET updated_at = now() - interval '20 minutes'
            WHERE job_id IN (%s, %s)
        """,
            (job.job_id, deferred.job_id),
        )
        conn.execute(
            """
            UPDATE agent.outbox SET ready_at = now() - interval '10 minutes',
                                    available_at = now() + interval '10 minutes'
            WHERE job_id = %s
        """,
            (job.job_id,),
        )
        conn.execute(
            """
            UPDATE agent.jobs SET retry_at = now() + interval '30 minutes' WHERE job_id = %s
        """,
            (deferred.job_id,),
        )
        conn.execute(
            """
            UPDATE agent.outbox AS o SET ready_at = j.retry_at, available_at = j.retry_at
            FROM agent.jobs AS j WHERE o.job_id = j.job_id AND j.job_id = %s
        """,
            (deferred.job_id,),
        )
        conn.commit()

        client.send_message(QueueUrl=dlq, MessageBody="in-flight test delivery")
        (in_flight,) = client.receive_message(QueueUrl=dlq, VisibilityTimeout=600)["Messages"]
        client.send_message(QueueUrl=dlq, MessageBody="visible test delivery")
        client.send_message(QueueUrl=completion_dlq, MessageBody="completion test delivery")
        policy = WorkerHealthPolicy(
            queued_age_seconds=600, outbox_age_seconds=120, dlq_depth_threshold=2
        )
        token = "local-test-cms-token-at-least-32-characters"
        settings = Settings(
            cms_api_token=token,
            sqs_dead_letter_queue_url=dlq,
            sqs_response_dead_letter_queue_url=completion_dlq,
            worker_health=policy,
        )
        monitor = PipelineHealthMonitor(
            store,
            policy,
            build_dlq_depth_probe(settings),
            completion_dlq_depth=build_completion_dlq_depth_probe(settings),
        )
        app = create_app(settings=settings, job_store=store)
        headers = {"Authorization": f"Bearer {token}"}
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as api:
            assert (await api.get("/v1/ops/health")).status_code == 401
            response = await api.get("/v1/ops/health", headers=headers)
            assert response.status_code == 503 and response.json()["status"] == "degraded"
            checks = response.json()["checks"]
            assert {name: check["count"] for name, check in checks.items()} == {
                "old_queued_jobs": 1,
                "stuck_outbox_events": 1,
                "dlq_depth": 2,
                "completion_dlq_depth": 1,
            }
            assert checks["old_queued_jobs"]["oldest_seconds"] >= 1200
            assert checks["stuck_outbox_events"]["oldest_seconds"] >= 600
            assert (await api.get("/health")).status_code == 200
            assert (await monitor.poll()).status == "degraded"
            assert (await monitor.poll()).status == "degraded"

            cli = await asyncio.to_thread(
                subprocess.run,
                [sys.executable, "-m", "agent_studio.worker", "monitor-health", "--once"],
                env=dict(
                    os.environ,
                    AGENT_STUDIO_SQS_DEAD_LETTER_QUEUE_URL=dlq,
                    AGENT_STUDIO_SQS_RESPONSE_DEAD_LETTER_QUEUE_URL=completion_dlq,
                    AGENT_STUDIO_WORKER_HEALTH=policy.model_dump_json(),
                ),
                capture_output=True,
                text=True,
                timeout=45,
            )
            assert cli.returncode == 0, cli.stderr
            assert json.loads(cli.stdout)["status"] == "degraded"
            cli_events = [
                json.loads(line) for line in cli.stderr.splitlines() if line.startswith("{")
            ]
            assert {
                event["alert"]
                for event in cli_events
                if event.get("event") == "pipeline.alert_raised"
            } == set(checks)

            conn.execute(
                "UPDATE agent.outbox SET available_at = now() WHERE job_id = %s", (job.job_id,)
            )
            conn.commit()
            run = build_yaml_job_runner(
                settings, [load_workflow(WORKFLOW)], store, include_stubs=True
            )
            assert await publish_next(store, request_queue)
            assert await process_next(store, request_queue, run)
            client.delete_message(QueueUrl=dlq, ReceiptHandle=in_flight["ReceiptHandle"])
            (visible,) = client.receive_message(QueueUrl=dlq)["Messages"]
            client.delete_message(QueueUrl=dlq, ReceiptHandle=visible["ReceiptHandle"])
            (completion,) = client.receive_message(QueueUrl=completion_dlq)["Messages"]
            client.delete_message(
                QueueUrl=completion_dlq, ReceiptHandle=completion["ReceiptHandle"]
            )

            assert (await monitor.poll()).status == "ok"
            healthy = await api.get("/v1/ops/health", headers=headers)
            assert healthy.status_code == 200
            assert all(check["count"] == 0 for check in healthy.json()["checks"].values())

        events = [json.loads(JsonFormatter().format(record)) for record in caplog.records]
        for name in checks:
            assert [event["event"] for event in events if event.get("alert") == name] == [
                "pipeline.alert_raised",
                "pipeline.alert_cleared",
            ]
        first, _, last = [event for event in events if event.get("event") == "pipeline.health"]
        assert first["CompletionDeadLetterQueueDepth"] == 1
        assert last["CompletionDeadLetterQueueDepth"] == 0
        assert [
            first[key] for key in ("OldQueuedJobs", "StuckOutboxEvents", "DeadLetterQueueDepth")
        ] == [1, 1, 2]
        assert [
            last[key] for key in ("OldQueuedJobs", "StuckOutboxEvents", "DeadLetterQueueDepth")
        ] == [0, 0, 0]
    finally:
        conn.rollback()
        conn.execute("DELETE FROM agent.jobs WHERE job_id = %s", (deferred.job_id,))
        conn.commit()
        client.delete_queue(QueueUrl=completion_dlq)


async def test_outbox_retry_and_duplicate_delivery_complete_one_job(pipeline_db, sqs):
    store, job, conn = pipeline_db
    queue, stubber = sqs
    run = build_yaml_job_runner(
        Settings(env="local"), [load_workflow(WORKFLOW)], store, include_stubs=True
    )
    body = f'{{"job_id":"{job.job_id}"}}'
    publish_args = {"QueueUrl": QUEUE_URL, "MessageBody": body}
    receive_args = {"QueueUrl": QUEUE_URL, "MaxNumberOfMessages": 1, "WaitTimeSeconds": 20}
    stubber.add_client_error("send_message", "ServiceUnavailable", expected_params=publish_args)
    stubber.add_response("send_message", {"MessageId": "msg"}, publish_args)
    for receipt in ("first-receipt", "second-receipt"):
        stubber.add_response(
            "receive_message",
            {"Messages": [{"Body": body, "ReceiptHandle": receipt}]},
            receive_args,
        )
        stubber.add_response(
            "delete_message", {}, {"QueueUrl": QUEUE_URL, "ReceiptHandle": receipt}
        )

    assert store.get(job.job_id).status == "queued"
    assert await publish_next(store, queue)
    assert not await publish_next(store, queue)
    conn.execute("UPDATE agent.outbox SET available_at = now() WHERE job_id = %s", (job.job_id,))
    conn.commit()

    assert await publish_next(store, queue)
    assert not await publish_next(store, queue)
    assert await process_next(store, queue, run)
    assert await process_next(store, queue, run)

    saved = store.get(job.job_id)
    assert saved.status == "completed"
    assert saved.attempts == 1
    assert saved.result == {
        "workflow": "two_step_stub",
        "version": 1,
        "output": {"text": "Hello agent studio", "word_count": 3},
    }


@pytest.mark.parametrize("fail_first", [False, True], ids=["first-attempt", "retry"])
async def test_worker_completion_outbox_publication(completion_pipeline_db, sqs, fail_first):
    store, job, conn, settings = completion_pipeline_db
    queue, stubber = sqs
    responses = SqsResponseQueue(stubber.client, RESPONSE_QUEUE_URL)
    run = build_yaml_job_runner(settings, [load_workflow(WORKFLOW)], store, include_stubs=True)
    _expect_one_delivery(stubber, QUEUE_URL, job.job_id)
    assert await publish_next(store, queue)
    assert await process_next(store, queue, run)

    saved = store.get(job.job_id)
    assert saved.status == "completed"
    assert saved.attempts == 1
    assert saved.result == {
        "workflow": "two_step_stub",
        "version": 1,
        "output": {"text": "Hello agent studio", "word_count": 3},
    }
    response_rows = """
        SELECT event_id, job_id, attempt, published_at
        FROM agent.outbox WHERE job_id = %s AND destination = 'response'
    """
    ((event_id, event_job_id, attempt, published_at),) = conn.execute(
        response_rows, (job.job_id,)
    ).fetchall()
    assert (event_job_id, attempt, published_at) == (job.job_id, 0, None)
    params = {
        "QueueUrl": RESPONSE_QUEUE_URL,
        "MessageBody": json.dumps(
            {"job_id": job.job_id, "type": "job.completed", "event_id": str(event_id)},
            separators=(",", ":"),
        ),
    }
    if fail_first:
        stubber.add_client_error("send_message", "ServiceUnavailable", expected_params=params)
        assert await publish_next(store, queue, responses=responses, outbox_lease_seconds=3600)
        assert store.get(job.job_id) == saved
        assert conn.execute(response_rows, (job.job_id,)).fetchall() == [
            (event_id, job.job_id, 1, None)
        ]
        assert not await publish_next(store, queue, responses=responses)
        conn.execute(
            "UPDATE agent.outbox SET available_at = now() WHERE event_id = %s", (event_id,)
        )
        conn.commit()

    stubber.add_response("send_message", {"MessageId": "completion"}, params)
    assert await publish_next(store, queue, responses=responses)
    ((published_id, published_job_id, attempt, published_at),) = conn.execute(
        response_rows, (job.job_id,)
    ).fetchall()
    assert (published_id, published_job_id, attempt) == (event_id, job.job_id, 1 + int(fail_first))
    assert published_at is not None
    assert not await publish_next(store, queue, responses=responses)
    assert store.get(job.job_id) == saved


def test_completion_outbox_insert_failure_rolls_back_job_result(completion_pipeline_db):
    from psycopg.errors import CheckViolation

    store, job, conn, _ = completion_pipeline_db
    claimed = store.claim(job.job_id, lease_seconds=60)
    assert claimed is not None
    # Only the dedicated test database sees this trigger. Verify the insert observes the update.
    conn.execute("""
        CREATE FUNCTION agent.test_reject_completion() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM agent.jobs
                WHERE job_id = NEW.job_id AND status = 'completed' AND result IS NOT NULL
            ) THEN
                RAISE EXCEPTION 'completion update was not visible at insert';
            END IF;
            RAISE EXCEPTION 'test-only completion insert failure' USING ERRCODE = '23514';
        END;
        $$
        """)
    conn.execute("""
        CREATE TRIGGER test_reject_completion
        BEFORE INSERT ON agent.outbox FOR EACH ROW
        WHEN (NEW.destination = 'response')
        EXECUTE FUNCTION agent.test_reject_completion()
        """)
    conn.commit()
    try:
        with pytest.raises(CheckViolation, match="test-only completion insert failure"):
            store.complete(claimed, {"output": {"text": "candidate result"}})

        saved = store.get(job.job_id)
        assert saved == claimed
        assert saved.status == "running" and saved.result is None
        assert conn.execute(
            "SELECT destination FROM agent.outbox WHERE job_id = %s", (job.job_id,)
        ).fetchall() == [("request",)]
    finally:
        conn.rollback()
        conn.execute("DROP TRIGGER test_reject_completion ON agent.outbox")
        conn.execute("DROP FUNCTION agent.test_reject_completion()")
        conn.commit()


async def test_concurrent_worker_claims_allow_only_one_attempt(completion_pipeline_db, monkeypatch):
    store, job, conn, settings = completion_pipeline_db
    stores = [store, build_job_store(settings)]
    barrier = Barrier(2, timeout=10)
    claim_pids = []

    def synchronize_claim_connection(connect):
        first = True

        def open_connection():
            nonlocal first
            connection = connect()
            if first:
                first = False
                claim_pids.append(connection.info.backend_pid)
                try:
                    barrier.wait()
                except BaseException:
                    connection.close()
                    raise
            return connection

        return open_connection

    # Keep the row locked until PostgreSQL has both claims waiting on it.
    conn.execute("SELECT job_id FROM agent.jobs WHERE job_id = %s FOR UPDATE", (job.job_id,))
    queues = [AsyncMock(spec=JobQueue) for _ in stores]
    for index, (claimant, queue) in enumerate(zip(stores, queues, strict=True)):
        monkeypatch.setattr(claimant, "_connect", synchronize_claim_connection(claimant._connect))
        queue.receive.return_value = JobDelivery(job.job_id, f"receipt-{index}")

    ran = []
    started = asyncio.Event()
    release = asyncio.Event()

    async def run(owner):
        ran.append(owner)
        started.set()
        await release.wait()
        return {"output": {"text": "only one owner"}}

    workers = [
        asyncio.create_task(process_next(claimant, queue, run))
        for claimant, queue in zip(stores, queues, strict=True)
    ]
    try:
        async with asyncio.timeout(10):
            while True:
                if len(claim_pids) == 2:
                    (blocked,) = conn.execute(
                        "SELECT count(*) FROM unnest(%s::int[]) AS claims(pid) "
                        "WHERE cardinality(pg_blocking_pids(pid)) > 0",
                        (claim_pids,),
                    ).fetchone()
                    if blocked == 2:
                        break
                await asyncio.sleep(0.01)
        assert len(set(claim_pids)) == 2
        conn.commit()
        done, pending = await asyncio.wait(workers, timeout=10, return_when=asyncio.FIRST_COMPLETED)
        assert len(done) == len(pending) == 1
        loser = workers.index(done.pop())
        assert workers[loser].result()
        await asyncio.wait_for(started.wait(), timeout=10)
        (owner,) = ran
        assert owner.status == "running" and owner.attempts == 1
        assert store.get(job.job_id) == owner
        assert conn.execute(
            "SELECT lease_expires_at > clock_timestamp() FROM agent.jobs WHERE job_id = %s",
            (job.job_id,),
        ).fetchone() == (True,)
        assert not stores[loser].renew(job, lease_seconds=60)
        assert not stores[loser].complete(job, {"stale": True})
    finally:
        conn.rollback()
        release.set()
        assert await asyncio.wait_for(asyncio.gather(*workers), timeout=10) == [True, True]

    assert len(ran) == 1
    saved = store.get(job.job_id)
    assert saved.status == "completed" and saved.attempts == 1
    assert saved.result == {"output": {"text": "only one owner"}}
    for queue in queues:
        queue.acknowledge.assert_awaited_once_with(queue.receive.return_value)


async def test_worker_heartbeat_extends_lease_until_completion(
    completion_pipeline_db, sqs, monkeypatch
):
    store, job, conn, settings = completion_pipeline_db
    queue, stubber = sqs
    monkeypatch.setattr(job_worker, "LEASE_SECONDS", 3)
    competitor = build_job_store(settings)
    run_workflow_job = build_yaml_job_runner(
        settings, [load_workflow(WORKFLOW)], store, include_stubs=True
    )
    original_lease = asyncio.get_running_loop().create_future()
    release = asyncio.Event()
    renewals = asyncio.Queue()
    loop = asyncio.get_running_loop()
    renew = store.renew
    lease_query = """
        SELECT lease_expires_at, clock_timestamp() FROM agent.jobs WHERE job_id = %s
    """

    def track_renew(owner, lease_seconds):
        renewed = renew(owner, lease_seconds)
        loop.call_soon_threadsafe(renewals.put_nowait, renewed)
        return renewed

    async def run(owner):
        expiry, _ = conn.execute(lease_query, (job.job_id,)).fetchone()
        original_lease.set_result(expiry)
        await release.wait()
        return await run_workflow_job(owner)

    monkeypatch.setattr(store, "renew", track_renew)
    _expect_one_delivery(stubber, QUEUE_URL, job.job_id)
    assert await publish_next(store, queue)
    existing_tasks = asyncio.all_tasks()
    worker = asyncio.create_task(process_next(store, queue, run))
    try:
        async with asyncio.timeout(12):
            initial_expiry = await original_lease
            assert await renewals.get()  # Pre-execution renewal.
            previous_expiry = initial_expiry
            heartbeats = 0
            while True:
                assert await renewals.get()
                heartbeats += 1
                expiry, now = conn.execute(lease_query, (job.job_id,)).fetchone()
                assert expiry > previous_expiry and expiry > now
                previous_expiry = expiry
                if now >= initial_expiry:
                    break
        assert heartbeats >= 2 and not worker.done()
        assert await asyncio.to_thread(competitor.recover_expired) == []
        assert await asyncio.to_thread(competitor.claim, job.job_id, 60) is None
    finally:
        release.set()
        assert await asyncio.wait_for(worker, timeout=10)

    saved = store.get(job.job_id)
    assert saved.status == "completed" and saved.attempts == 1
    assert saved.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert conn.execute(lease_query, (job.job_id,)).fetchone()[0] is None
    assert conn.execute(
        "SELECT attempt, published_at FROM agent.outbox "
        "WHERE job_id = %s AND destination = 'response'",
        (job.job_id,),
    ).fetchall() == [(0, None)]
    assert asyncio.all_tasks() <= existing_tasks


async def test_worker_cancels_after_lease_loss_and_replacement_restores_checkpoint(
    completion_pipeline_db, sqs, monkeypatch, caplog
):
    store, job, conn, settings = completion_pipeline_db
    queue, stubber = sqs
    monkeypatch.setattr(job_worker, "LEASE_SECONDS", 3)
    replacement_store = build_job_store(settings)
    old_started = asyncio.Event()
    old_cancelled = asyncio.Event()
    replacement_started = asyncio.Event()
    release_replacement = asyncio.Event()
    clean = CleanText.execute
    count = CountWords.execute
    calls = []

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def hold_count(self, inputs, context):
        calls.append("count")
        if not old_started.is_set():
            old_started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                old_cancelled.set()
                raise
        replacement_started.set()
        await release_replacement.wait()
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", hold_count)
    spec = load_workflow(WORKFLOW)
    run = build_yaml_job_runner(settings, [spec], store, include_stubs=True)
    _expect_one_delivery(stubber, QUEUE_URL, job.job_id)
    assert await publish_next(store, queue)
    worker = asyncio.create_task(process_next(store, queue, run))
    try:
        await asyncio.wait_for(old_started.wait(), timeout=10)
        old_owner = store.get(job.job_id)
        assert old_owner.status == "running" and old_owner.attempts == 1
        (digest, checkpoint) = conn.execute(
            "SELECT definition_digest, output FROM agent.step_checkpoints "
            "WHERE job_id = %s AND step_id = 'clean'",
            (job.job_id,),
        ).fetchone()
        assert checkpoint == {"text": "Hello agent studio"}
        conn.execute(
            "UPDATE agent.jobs SET lease_expires_at = clock_timestamp() WHERE job_id = %s",
            (job.job_id,),
        )
        conn.commit()
        assert await asyncio.wait_for(worker, timeout=10)
        assert old_cancelled.is_set()
        assert f"Worker lost the lease for job {job.job_id}" in caplog.messages
    finally:
        if not worker.done():
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

    replacement_run = build_yaml_job_runner(settings, [spec], replacement_store, include_stubs=True)
    _expect_one_delivery(stubber, QUEUE_URL, job.job_id)
    assert await publish_next(replacement_store, queue)
    replacement = asyncio.create_task(process_next(replacement_store, queue, replacement_run))
    response_rows = (
        "SELECT count(*) FROM agent.outbox WHERE job_id = %s AND destination = 'response'"
    )
    try:
        await asyncio.wait_for(replacement_started.wait(), timeout=10)
        current_owner = replacement_store.get(job.job_id)
        assert current_owner.status == "running" and current_owner.attempts == 2
        assert not store.save_checkpoint(old_owner, digest, "count", {"word_count": 99})
        assert not store.complete(old_owner, {"output": {"stale": True}})
        assert not store.schedule_retry(old_owner, 0)
        assert store.get(job.job_id) == current_owner
        assert conn.execute(response_rows, (job.job_id,)).fetchone() == (0,)
        assert replacement_store.load_checkpoints(current_owner, digest) == {"clean": checkpoint}
    finally:
        release_replacement.set()
        assert await asyncio.wait_for(replacement, timeout=10)

    assert calls == ["clean", "count", "count"]
    saved = store.get(job.job_id)
    assert saved.status == "completed" and saved.attempts == 2
    assert saved.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert conn.execute(response_rows, (job.job_id,)).fetchone() == (1,)


def test_recovery_requeues_expired_jobs_and_rejects_stale_writes(pipeline_db):
    store, job, conn = pipeline_db

    initial = store.claim_outbox()
    assert initial.job_id == job.job_id
    assert store.mark_published(initial)

    previous_claim = None
    max_attempts = 2
    for attempt in range(1, max_attempts + 1):
        claimed = store.claim(job.job_id, lease_seconds=60)
        assert claimed.attempts == attempt
        assert store.claim(job.job_id, lease_seconds=60) is None
        assert store.renew(claimed, lease_seconds=60)
        if attempt == 1:
            assert store.save_checkpoint(claimed, "definition", "clean", {"text": "original"})
            assert not store.save_checkpoint(claimed, "definition", "clean", {"text": "changed"})
            with pytest.raises(WorkflowSpecError, match="definition differs"):
                store.load_checkpoints(claimed, "edited-definition")
        assert store.load_checkpoints(claimed, "definition") == {"clean": {"text": "original"}}
        if previous_claim is not None:
            assert not store.complete(previous_claim, {"stale": True})
            assert not store.schedule_retry(previous_claim, 0)
            assert not store.save_checkpoint(
                previous_claim, "definition", "count", {"word_count": 9}
            )
        previous_claim = claimed

        conn.execute(
            "UPDATE agent.jobs SET lease_expires_at = now() - interval '1 second' "
            "WHERE job_id = %s",
            (job.job_id,),
        )
        conn.commit()
        assert not store.complete(claimed, {"expired": True})
        assert not store.schedule_retry(claimed, 0)
        (recovery,) = store.recover_expired(max_attempts)
        assert (recovery.job_id, recovery.attempt, recovery.attempt_in_run) == (
            job.job_id,
            attempt,
            attempt,
        )
        assert recovery.status == ("queued" if attempt < max_attempts else "failed")
        if attempt < max_attempts:
            assert store.get(job.job_id).status == "queued"
            delivery = store.claim_outbox()
            assert delivery.job_id == job.job_id
            assert store.mark_published(delivery)

    saved = store.get(job.job_id)
    assert saved.status == "failed"
    assert saved.error == "Worker lease expired"
    assert store.claim_outbox() is None
    dead_letter = store.claim_outbox(include_dead_letters=True)
    assert dead_letter.job_id == job.job_id and dead_letter.destination == "dead_letter"


async def test_replacement_worker_starts_after_committed_checkpoint(pipeline_db, sqs, tmp_path):
    store, job, conn = pipeline_db
    queue, stubber, queue_url = _pipeline_queue(sqs)
    if stubber is not None:
        publish_args = {"QueueUrl": queue_url, "MessageBody": f'{{"job_id":"{job.job_id}"}}'}
        for message_id in ("first", "replacement"):
            stubber.add_response("send_message", {"MessageId": message_id}, publish_args)

    trace = tmp_path / "calls.txt"
    command = [
        sys.executable,
        "-m",
        "tests.checkpoint_worker",
        job.job_id,
        queue_url,
        str(WORKFLOW),
        str(trace),
    ]
    assert await publish_next(store, queue)
    first = subprocess.Popen([*command, "pause"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        deadline = monotonic() + 60
        while not trace.with_suffix(".ready").exists():
            if first.poll() is not None:
                stdout, stderr = first.communicate()
                pytest.fail(f"Worker exited before checkpoint: {stdout!r}\n{stderr!r}")
            if monotonic() >= deadline:
                pytest.fail("Worker did not commit the checkpoint within 60 seconds")
            await asyncio.sleep(0.05)
        assert trace.read_text(encoding="utf-8").splitlines() == ["clean"]
    finally:
        if first.poll() is None:
            first.kill()
        first.communicate(timeout=10)
    assert first.returncode != 0

    rows = conn.execute(
        "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s", (job.job_id,)
    ).fetchall()
    assert rows == [("clean", {"text": "Hello agent studio"})]
    assert store.get(job.job_id).status == "running"

    # Age the dead worker's lease so the real recovery loop can run immediately.
    conn.execute("UPDATE agent.jobs SET lease_expires_at = now() WHERE job_id = %s", (job.job_id,))
    conn.commit()
    assert await publish_next(store, queue)

    replacement = await asyncio.to_thread(
        subprocess.run, [*command, "resume"], capture_output=True, text=True, timeout=60
    )
    assert replacement.returncode == 0, replacement.stderr
    assert trace.read_text(encoding="utf-8").splitlines() == ["clean", "count"]

    saved = store.get(job.job_id)
    assert saved.status == "completed"
    assert saved.attempts == 2
    assert saved.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    rows = conn.execute(
        "SELECT step_id FROM agent.step_checkpoints WHERE job_id = %s ORDER BY step_id",
        (job.job_id,),
    ).fetchall()
    assert rows == [("clean",), ("count",)]


@pytest.mark.parametrize("phase", ["claim", "renew", "complete"])
async def test_worker_database_fault_outcomes(completion_pipeline_db, monkeypatch, phase):
    from psycopg import OperationalError

    store, job, conn, settings = completion_pipeline_db
    spec = load_workflow(WORKFLOW)
    runner = build_yaml_job_runner(settings, [spec], store, include_stubs=True)
    queue = AsyncMock(spec=JobQueue)
    queue.receive.return_value = JobDelivery(job.job_id, "first-receipt")
    assert await publish_next(store, queue)
    monkeypatch.setattr(job_worker, "LEASE_SECONDS", 3)
    database_operation = getattr(store, phase)
    count = CountWords.execute
    count_started = Event()
    count_cancelled = asyncio.Event()

    async def count_during_renewal(self, inputs, context):
        count_started.set()
        try:
            await asyncio.Future()
        finally:
            count_cancelled.set()

    def unavailable(*args):
        if phase == "renew" and not count_started.is_set():
            return database_operation(*args)
        raise OperationalError("test database connection interrupted")

    if phase == "renew":
        monkeypatch.setattr(CountWords, "execute", count_during_renewal)
    with monkeypatch.context() as fault:
        fault.setattr(store, phase, unavailable)
        with pytest.raises(OperationalError, match="test database connection interrupted"):
            await asyncio.wait_for(
                _serve(lambda: process_next(store, queue, runner), once=False), timeout=10
            )
        assert queue.receive.await_count == 1

    saved = store.get(job.job_id)
    assert saved.result is None
    completion_rows = (
        "SELECT count(*) FROM agent.outbox WHERE job_id = %s AND destination = 'response'"
    )
    assert conn.execute(completion_rows, (job.job_id,)).fetchone() == (0,)
    checkpoint_rows = (
        "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s ORDER BY step_id"
    )
    clean_output = ("clean", {"text": "Hello agent studio"})
    count_output = ("count", {"word_count": 3})
    expected_rows = {
        "claim": [],
        "renew": [clean_output],
        "complete": [clean_output, count_output],
    }
    assert conn.execute(checkpoint_rows, (job.job_id,)).fetchall() == expected_rows[phase]

    if phase == "claim":
        assert (saved.status, saved.attempts, saved.error) == ("queued", 0, None)
        queue.acknowledge.assert_not_awaited()
        expected_attempts = 1
    else:
        if phase == "renew":
            assert count_cancelled.is_set()
            monkeypatch.setattr(CountWords, "execute", count)
        assert (saved.status, saved.attempts, saved.error) == ("running", 1, None)
        conn.execute(
            "UPDATE agent.jobs SET lease_expires_at = clock_timestamp() WHERE job_id = %s",
            (job.job_id,),
        )
        conn.commit()
        assert not store.complete(saved, {"stale": True})
        assert await publish_next(store, queue)
        expected_attempts = 2

    calls = []
    clean = CleanText.execute

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def track_count(self, inputs, context):
        calls.append("count")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)
    queue.receive.return_value = JobDelivery(job.job_id, "replacement-receipt")
    assert await process_next(store, queue, runner)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == expected_attempts
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert calls == {"claim": ["clean", "count"], "renew": ["count"], "complete": []}[phase]
    assert conn.execute(completion_rows, (job.job_id,)).fetchone() == (1,)


@pytest.mark.parametrize(
    ("phase", "outcome"),
    [("load", "retry"), ("save", "retry"), ("save", "write-unavailable"), ("save", "exhausted")],
)
async def test_transient_checkpoint_database_failure(
    completion_pipeline_db, monkeypatch, phase, outcome
):
    from psycopg import OperationalError
    from psycopg.errors import ConnectionFailure

    store, job, conn, settings = completion_pipeline_db
    checkpoint_store = build_job_store(settings)
    spec = load_workflow(WORKFLOW)
    definition = json.dumps(spec.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    digest = sha256(definition.encode("utf-8")).hexdigest()
    queue = AsyncMock(spec=JobQueue)
    queue.receive.return_value = JobDelivery(job.job_id, "checkpoint-fault")
    policy = WorkerRetryPolicy(
        max_attempts=1 if outcome == "exhausted" else 3, initial_seconds=120, max_seconds=150
    )
    checkpoint = {"text": "Hello agent studio"}
    attempt = 1
    if phase == "load":
        assert await publish_next(store, queue)
        previous = store.claim(job.job_id, lease_seconds=60)
        assert store.save_checkpoint(previous, digest, "clean", checkpoint)
        assert store.schedule_retry(previous, 0)
        attempt = 2
    assert await publish_next(store, queue)

    detail = "private connection detail"
    outage = (
        OperationalError(f"connection failed: Connection refused ({detail})")
        if phase == "load"
        else ConnectionFailure(detail)
    )
    save = checkpoint_store.save_checkpoint
    failures = []
    calls = []
    clean = CleanText.execute
    count = CountWords.execute
    runner = build_yaml_job_runner(settings, [spec], checkpoint_store, include_stubs=True)

    def unavailable(*args):
        raise outage

    def retry_write_unavailable(*args):
        raise OperationalError("test retry-state write interruption")

    def save_until_count(owner, definition_digest, step_id, output):
        if step_id == "clean":
            return save(owner, definition_digest, step_id, output)
        with monkeypatch.context() as fault:
            fault.setattr(checkpoint_store, "_connect", unavailable)
            return save(owner, definition_digest, step_id, output)

    async def run(owner):
        try:
            return await runner(owner)
        except Exception as exc:
            failures.append(exc)
            raise

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def track_count(self, inputs, context):
        calls.append("count")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)
    with monkeypatch.context() as fault:
        if phase == "load":
            fault.setattr(checkpoint_store, "_connect", unavailable)
        else:
            fault.setattr(checkpoint_store, "save_checkpoint", save_until_count)
        if outcome == "write-unavailable":
            fault.setattr(store, "schedule_retry", retry_write_unavailable)
            with pytest.raises(OperationalError, match="test retry-state write interruption"):
                await process_next(store, queue, run, retry_policy=policy)
        else:
            assert await process_next(store, queue, run, retry_policy=policy)

    (failure,) = failures
    assert isinstance(failure, RetryableError)
    assert failure.__cause__ is outage and detail not in str(failure)
    saved = store.get(job.job_id)
    assert saved.attempts == attempt and saved.result is None
    assert calls == ([] if phase == "load" else ["clean", "count"])
    assert store.load_checkpoints(saved, digest) == {"clean": checkpoint}
    destinations = (
        "SELECT destination FROM agent.outbox WHERE job_id = %s AND destination <> 'request'"
    )
    if outcome == "exhausted":
        assert (saved.status, saved.error) == ("failed", "RetryableError")
        assert conn.execute(destinations, (job.job_id,)).fetchall() == [("dead_letter",)]
        return

    assert conn.execute(destinations, (job.job_id,)).fetchall() == []
    if outcome == "write-unavailable":
        assert saved.status == "running" and saved.retry_at is None
        assert conn.execute(
            "SELECT count(*) FROM agent.outbox WHERE job_id = %s", (job.job_id,)
        ).fetchone() == (1,)
        conn.execute(
            "UPDATE agent.jobs SET lease_expires_at = clock_timestamp() WHERE job_id = %s",
            (job.job_id,),
        )
        conn.commit()
        assert not store.complete(saved, {"stale": True})
    else:
        assert saved.status == "queued" and saved.error is None and saved.retry_at is not None
        assert conn.execute(
            "SELECT count(*) FROM agent.outbox "
            "WHERE job_id = %s AND published_at IS NULL AND ready_at = %s",
            (job.job_id, saved.retry_at),
        ).fetchone() == (1,)
        assert not await publish_next(store, queue)
        conn.execute("UPDATE agent.jobs SET retry_at = now() WHERE job_id = %s", (job.job_id,))
        conn.execute(
            "UPDATE agent.outbox SET available_at = now() "
            "WHERE job_id = %s AND published_at IS NULL",
            (job.job_id,),
        )
        conn.commit()

    calls.clear()
    assert await publish_next(store, queue)
    queue.receive.return_value = JobDelivery(job.job_id, "replacement")
    assert await process_next(store, queue, runner, retry_policy=policy)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == attempt + 1
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}
    assert calls == ["count"]
    assert conn.execute(destinations, (job.job_id,)).fetchall() == [("response",)]


@pytest.mark.parametrize("failure", ["authentication", "missing-schema", "unknown-operational"])
def test_permanent_checkpoint_database_errors_are_not_retryable(pipeline_db, monkeypatch, failure):
    from psycopg import OperationalError
    from psycopg.errors import InvalidPassword, UndefinedTable

    store, job, _ = pipeline_db
    original = {
        "authentication": InvalidPassword("invalid test credential"),
        "missing-schema": UndefinedTable("missing checkpoint table"),
        "unknown-operational": OperationalError("invalid client connection options"),
    }[failure]

    def unavailable():
        raise original

    monkeypatch.setattr(store, "_connect", unavailable)
    with pytest.raises(type(original)) as exc:
        store.load_checkpoints(job, "test-definition")
    assert exc.value is original


@pytest.mark.parametrize("operation", ["receive_message", "delete_message"])
async def test_worker_queue_fault_exits_service_and_job_can_recover(
    completion_pipeline_db, sqs, operation
):
    from botocore.exceptions import ClientError

    store, job, conn, settings = completion_pipeline_db
    queue, stubber = sqs
    runner = build_yaml_job_runner(settings, [load_workflow(WORKFLOW)], store, include_stubs=True)
    body = f'{{"job_id":"{job.job_id}"}}'
    receive = {"QueueUrl": QUEUE_URL, "MaxNumberOfMessages": 1, "WaitTimeSeconds": 20}
    stubber.add_response(
        "send_message", {"MessageId": "dispatch"}, {"QueueUrl": QUEUE_URL, "MessageBody": body}
    )
    assert await publish_next(store, queue)
    if operation == "delete_message":
        stubber.add_response(
            "receive_message",
            {"Messages": [{"Body": body, "ReceiptHandle": "first-receipt"}]},
            receive,
        )
        params = {"QueueUrl": QUEUE_URL, "ReceiptHandle": "first-receipt"}
    else:
        params = receive
    stubber.add_client_error(operation, "ServiceUnavailable", expected_params=params)

    with pytest.raises(ClientError, match="ServiceUnavailable"):
        await asyncio.wait_for(
            _serve(lambda: process_next(store, queue, runner), once=False), timeout=10
        )
    saved = store.get(job.job_id)
    assert saved.result is None
    assert (
        conn.execute(
            "SELECT step_id FROM agent.step_checkpoints WHERE job_id = %s", (job.job_id,)
        ).fetchall()
        == []
    )
    if operation == "delete_message":
        assert (saved.status, saved.attempts) == ("running", 1)
        conn.execute(
            "UPDATE agent.jobs SET lease_expires_at = clock_timestamp() WHERE job_id = %s",
            (job.job_id,),
        )
        conn.commit()
        _expect_one_delivery(stubber, QUEUE_URL, job.job_id)
        assert await publish_next(store, queue)
    else:
        assert (saved.status, saved.attempts) == ("queued", 0)
        stubber.add_response(
            "receive_message",
            {"Messages": [{"Body": body, "ReceiptHandle": "redelivery"}]},
            receive,
        )
        stubber.add_response(
            "delete_message", {}, {"QueueUrl": QUEUE_URL, "ReceiptHandle": "redelivery"}
        )
    assert await process_next(store, queue, runner)
    completed = store.get(job.job_id)
    assert completed.status == "completed" and completed.attempts == saved.attempts + 1
    assert completed.result["output"] == {"text": "Hello agent studio", "word_count": 3}


@pytest.mark.parametrize("during_renewal", [False, True], ids=["active-workflow", "heartbeat"])
async def test_worker_shutdown_leaves_claim_recoverable(
    completion_pipeline_db, monkeypatch, during_renewal
):
    store, job, conn, settings = completion_pipeline_db
    queue = AsyncMock(spec=JobQueue)
    queue.receive.return_value = JobDelivery(job.job_id, "shutdown-receipt")
    assert await publish_next(store, queue)
    monkeypatch.setattr(job_worker, "LEASE_SECONDS", 3)
    loop = asyncio.get_running_loop()
    executing = asyncio.Event()
    cancelled = asyncio.Event()
    renewing = asyncio.Event()
    renewed = asyncio.Event()
    allow_renewal = Event()
    run = build_yaml_job_runner(settings, [load_workflow(WORKFLOW)], store, include_stubs=True)
    renew = store.renew

    async def wait_for_shutdown(self, inputs, context):
        executing.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    def hold_renewal(owner, lease_seconds):
        if not executing.is_set():
            return renew(owner, lease_seconds)
        loop.call_soon_threadsafe(renewing.set)
        try:
            if not allow_renewal.wait(10):
                raise TimeoutError("test did not release heartbeat")
            return renew(owner, lease_seconds)
        finally:
            loop.call_soon_threadsafe(renewed.set)

    monkeypatch.setattr(CountWords, "execute", wait_for_shutdown)
    if during_renewal:
        monkeypatch.setattr(store, "renew", hold_renewal)
    existing_tasks = asyncio.all_tasks()
    service = asyncio.create_task(_serve(lambda: process_next(store, queue, run), once=False))
    try:
        await asyncio.wait_for((renewing if during_renewal else executing).wait(), timeout=10)
        service.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(service, timeout=10)
        assert cancelled.is_set()
        assert not renewed.is_set()
        assert asyncio.all_tasks() <= existing_tasks
    finally:
        allow_renewal.set()
        if not service.done():
            service.cancel()
            await asyncio.gather(service, return_exceptions=True)
        if renewing.is_set():
            await asyncio.wait_for(renewed.wait(), timeout=10)

    queue.receive.assert_awaited_once()
    saved = store.get(job.job_id)
    assert (saved.status, saved.attempts, saved.result) == ("running", 1, None)
    assert conn.execute(
        "SELECT step_id, output FROM agent.step_checkpoints WHERE job_id = %s", (job.job_id,)
    ).fetchall() == [("clean", {"text": "Hello agent studio"})]
    conn.execute(
        "UPDATE agent.jobs SET lease_expires_at = clock_timestamp() WHERE job_id = %s",
        (job.job_id,),
    )
    conn.commit()
    (recovery,) = store.recover_expired()
    assert recovery.job_id == job.job_id and recovery.status == "queued"
