"""Bounded C07 SDK configuration for the isolated shared transport."""

from urllib.parse import urlsplit

from boto3 import client
from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    ConnectionClosedError,
    ConnectionError,
    IncompleteReadError,
    ReadTimeoutError,
)

from agent_studio.core.exceptions import AgentStudioError


def is_aws_transient(exc: BotoCoreError | ClientError) -> bool:
    if isinstance(exc, ClientError):
        metadata = exc.response.get("ResponseMetadata", {})
        status = metadata.get("HTTPStatusCode", 0)
        return (
            status in {408, 429}
            or 500 <= status <= 599
            or exc.response.get("Error", {}).get("Code")
            in {
                "RequestTimeout",
                "RequestTimeoutException",
                "SlowDown",
                "Throttling",
                "ThrottlingException",
                "RequestThrottled",
                "ConditionalRequestConflict",
            }
        )
    return isinstance(
        exc, (ConnectionClosedError, ConnectionError, IncompleteReadError, ReadTimeoutError)
    )


def validate_loopback_urls(endpoint: str, *queue_urls: str) -> None:
    try:
        base = urlsplit(endpoint)
        if (
            base.scheme != "http"
            or base.hostname != "127.0.0.1"
            or not base.port
            or base.netloc != f"127.0.0.1:{base.port}"
            or base.path
            or base.query
            or base.fragment
        ):
            raise ValueError
        for url in queue_urls:
            queue = urlsplit(url)
            if (
                queue.scheme != base.scheme
                or queue.netloc != base.netloc
                or not queue.path.strip("/")
                or queue.query
                or queue.fragment
            ):
                raise ValueError
    except ValueError:
        raise AgentStudioError(
            "Shared SQS and S3 must use the same explicit loopback endpoint"
        ) from None


def build_isolated_aws_client(service: str, endpoint: str, region: str):
    validate_loopback_urls(endpoint)
    return client(
        service,
        region_name=region,
        endpoint_url=endpoint,
        aws_access_key_id="isolated-local",
        aws_secret_access_key="isolated-local",
        config=Config(
            connect_timeout=2,
            read_timeout=8,
            retries={"mode": "standard", "total_max_attempts": 2},
            ignore_configured_endpoint_urls=True,
            proxies={},
            s3={"addressing_style": "path"},
        ),
    )


def regular_queue_arn(queue_url: str, region: str, account: str) -> str:
    import re

    # The shared protocol uses standard queues in the commercial AWS partition.
    match = re.fullmatch(
        rf"https://sqs\.{re.escape(region)}\.amazonaws\.com/{re.escape(account)}/([A-Za-z0-9_-]{{1,80}})",
        queue_url,
    )
    if not match or region.startswith(("cn-", "us-gov-", "us-iso")) or not re.fullmatch(r"[0-9]{12}", account):
        raise AgentStudioError("Use a standard AWS SQS queue URL in the configured account and region")
    return f"arn:aws:sqs:{region}:{account}:{match.group(1)}"


def build_regular_aws_client(service: str, region: str):
    return client(
        service,
        region_name=region,
        config=Config(
            connect_timeout=3,
            read_timeout=10,
            retries={"mode": "standard", "total_max_attempts": 2},
            ignore_configured_endpoint_urls=True,
        ),
    )
