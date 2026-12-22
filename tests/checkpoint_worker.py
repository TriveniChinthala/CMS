"""Subprocess harness for the integration test that terminates a real worker."""

import asyncio
import os
import sys
from contextlib import nullcontext
from pathlib import Path
from threading import Event
from unittest.mock import patch

import boto3
from botocore.stub import Stubber

from agent_studio.adapters.postgres_job_store import PostgresJobStore
from agent_studio.adapters.sqs_job_queue import SqsJobQueue
from agent_studio.bootstrap import build_yaml_job_runner
from agent_studio.core.config import Settings
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.tools.stub import CleanText, CountWords
from agent_studio.worker.job_worker import process_next


def main() -> None:
    job_id, queue_url, workflow_path, trace_path, pause = sys.argv[1:]
    trace = Path(trace_path)
    ready = trace.with_suffix(".ready")

    class TrackingStore(PostgresJobStore):
        def save_checkpoint(self, job, definition_digest, step_id, output):
            saved = super().save_checkpoint(job, definition_digest, step_id, output)
            if saved and pause == "pause" and step_id == "clean":
                ready.touch()
                Event().wait()
            return saved

    def record_execution(tool, step_id):
        original = tool.execute

        async def execute(self, inputs, context):
            with trace.open("a", encoding="utf-8") as log:
                log.write(f"{step_id}\n")
            return await original(self, inputs, context)

        return patch.object(tool, "execute", execute)

    endpoint = os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL")
    client = boto3.client(
        "sqs",
        region_name="us-east-1",
        endpoint_url=endpoint,
        aws_access_key_id="local-test",
        aws_secret_access_key="local-test",
    )
    request_context = nullcontext()
    if not endpoint:
        stubber = Stubber(client)
        stubber.add_response(
            "receive_message",
            {"Messages": [{"Body": f'{{"job_id":"{job_id}"}}', "ReceiptHandle": "receipt"}]},
            {"QueueUrl": queue_url, "MaxNumberOfMessages": 1, "WaitTimeSeconds": 20},
        )
        stubber.add_response(
            "delete_message", {}, {"QueueUrl": queue_url, "ReceiptHandle": "receipt"}
        )
        request_context = stubber

    store = TrackingStore(os.environ["AGENT_STUDIO_DATABASE_URL"])
    with (
        request_context,
        record_execution(CleanText, "clean"),
        record_execution(CountWords, "count"),
    ):
        runner = build_yaml_job_runner(
            Settings(env="local"), [load_workflow(Path(workflow_path))], store, include_stubs=True
        )
        assert asyncio.run(process_next(store, SqsJobQueue(client, queue_url), runner))


if __name__ == "__main__":
    main()
