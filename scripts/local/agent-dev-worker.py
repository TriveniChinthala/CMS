"""Run the actual shared Worker with the existing deterministic Harvest provider."""

import asyncio
import json
import sys
from contextlib import closing
from pathlib import Path

from agent_studio.adapters.aws_clients import build_isolated_aws_client
from agent_studio.core.config import SharedWorkerSettings
from agent_studio.ports.llm import LLMResponse
from agent_studio.worker.shared_service import build_shared_service, run_shared_service
from tests.workflows.test_harvest_batch_candidate import HarvestModel


class DevelopmentModel(HarvestModel):
    async def generate(self, request):
        try:
            body = json.loads(request.untrusted_data)
        except (ValueError, TypeError):
            body = None
        if isinstance(body, dict) and ("excerpts" in body or {"claim", "pi_sections"} <= body.keys()):
            return await super().generate(request)
        payload = {"fixture": True}
        return LLMResponse(text=json.dumps(payload), parsed=payload, model="deterministic-harvest")

settings = SharedWorkerSettings()
if not settings.isolated_test or settings.aws_endpoint_url != "http://127.0.0.1:55781":
    raise RuntimeError("The deterministic development Worker requires the registered loopback emulator")
providers = {(int(sys.argv[1]), "fixture", "deterministic-harvest"): DevelopmentModel()}
with build_shared_service(settings, providers=providers):
    with closing(build_isolated_aws_client("sqs", settings.aws_endpoint_url, settings.aws_region)) as sqs:
        for queue in (q for q in (settings.request_queue_url, settings.response_queue_url) if q):
            sqs.get_queue_attributes(QueueUrl=queue, AttributeNames=["QueueArn"])
    with closing(build_isolated_aws_client("s3", settings.aws_endpoint_url, settings.aws_region)) as s3:
        for bucket in (settings.source_bucket, settings.artifact_bucket):
            if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
                raise RuntimeError("A fixture bucket is not versioned")
Path("worker-ready").touch()
asyncio.run(run_shared_service(settings, providers=providers))
