"""Explicit configuration/factory seam; no clients or AWS calls at import time."""

import os
from collections.abc import Mapping
from urllib.parse import urlsplit

from agent_studio.adapters.sqs_job_queue import SqsJobQueue, SqsResponseQueue
from agent_studio.core.exceptions import AgentStudioError
from botocore.config import Config


def build_cms_queues(environ: Mapping[str, str] | None = None, *, client_factory=None):
    env = os.environ if environ is None else environ
    request = env.get("AGENT_REQUESTS_QUEUE_URL", "").strip()
    response = env.get("AGENT_RESPONSES_QUEUE_URL", "").strip()
    region = (env.get("AGENT_SQS_REGION") or env.get("AWS_REGION") or "").strip()
    if not request or not response or not region or request == response:
        raise AgentStudioError(
            "Distinct CMS request/response queue URLs and an AWS region are required"
        )
    for value in (request, response):
        parsed = urlsplit(value)
        if (
            parsed.scheme != "https"
            or not parsed.netloc
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
        ):
            raise AgentStudioError("Invalid configured SQS queue URL")
    if client_factory is None:
        from boto3 import client as client_factory
    client = client_factory(
        "sqs",
        region_name=region,
        config=Config(
            connect_timeout=3,
            read_timeout=25,
            retries={"mode": "standard", "total_max_attempts": 3},
        ),
    )
    return SqsJobQueue(client, request), SqsResponseQueue(client, response)


def build_cms_s3_client(region: str, *, client_factory=None):
    """The worker chooses a client for the trusted frozen bucket region."""
    if not isinstance(region, str) or not region.strip():
        raise AgentStudioError("An explicit frozen storage region is required")
    if client_factory is None:
        from boto3 import client as client_factory
    return client_factory(
        "s3",
        region_name=region,
        config=Config(
            connect_timeout=3,
            read_timeout=30,
            retries={"mode": "standard", "total_max_attempts": 3},
        ),
    )
