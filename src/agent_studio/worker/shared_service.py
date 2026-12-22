"""Canonical shared Worker composition with isolated D01 and D02 gates."""

import asyncio
import json
import signal
from collections.abc import Callable, Iterator, Mapping
from contextlib import ExitStack, closing, contextmanager
from dataclasses import asdict

from botocore.exceptions import BotoCoreError, ClientError

from agent_studio.adapters.aws_clients import (
    build_isolated_aws_client, build_regular_aws_client, regular_queue_arn, validate_loopback_urls,
)
from agent_studio.adapters.s3_storage import CmsS3Storage, validate_cms_s3_scope
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.adapters.shared_sqs import SharedSqsRequests, SharedSqsResponses
from agent_studio.application.harvest_batch import HARVEST_RELEASE_PINS
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.shared_worker import SharedJob
from agent_studio.core.async_io import finish_blocking_call
from agent_studio.core.config import SharedWorkerDatabaseSettings, SharedWorkerSettings
from agent_studio.core.exceptions import AgentStudioError
from agent_studio.ports.llm import LLMPort
from agent_studio.worker.cms_completion_client import CmsHttpCompletionPort
from agent_studio.worker.result_persistence_candidate import IsolatedResultHashStore, RegularHarvestResultStore, RegularValidatedPiResultStore
from agent_studio.worker.service import serve
from agent_studio.worker.shared_execution import build_shared_job_runner, process_shared_next



@contextmanager
def _shutdown_handlers(stop: asyncio.Event) -> Iterator[None]:
    loop = asyncio.get_running_loop()
    handlers = {}

    def request_shutdown(*_):
        loop.call_soon_threadsafe(stop.set)

    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            handlers[sig] = signal.signal(sig, request_shutdown)
        yield
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)


type ProviderMap = Mapping[tuple[int, str, str], LLMPort]


def shared_registry(settings: SharedWorkerSettings):
    if settings.regular_enabled:
        return _regular_registry(settings)
    return build_registry(
        include_transport_pdf_v2=True,
        include_catalog=settings.isolated_test,
        include_pi_validation_candidate=settings.isolated_pi_validation_candidate,
        include_rich_pi_candidate=settings.isolated_rich_pi_candidate,
        include_human_approval_candidate=settings.isolated_human_approval,
        include_harvest_candidate=settings.isolated_harvest_candidate,
        include_pi_writer_candidate=(
            settings.isolated_test and settings.isolated_pi_validation_candidate
        ),
        include_harvest_writer_candidate=settings.isolated_test and settings.isolated_harvest_candidate,
    )


def _regular_registry(settings: SharedWorkerDatabaseSettings):
    return build_registry(include_transport_pdf_v2=True, include_review_only_pi=settings.regular_review_only_pi_approved,
                          include_pi_validation_candidate=settings.regular_validated_pi_approved,
                          include_catalog=bool(settings.cms_completion_url),
                          include_human_approval_candidate=settings.regular_harvest_approved,
                          include_harvest_candidate=settings.regular_harvest_approved)


def regular_tool_pins(settings: SharedWorkerDatabaseSettings) -> dict[str, str]:
    release = {("coverage_validator", "1.0.0"), ("pdf_extract", "2.0.0")}
    if settings.regular_review_only_pi_approved:
        release.add(("pi_section_extract", "2.0.0"))
    if settings.regular_validated_pi_approved:
        release.add(("pi_result_validator", "1.0.0"))
    if settings.cms_completion_url:
        release.add(("llm_task", "1.0.0"))
    if settings.regular_harvest_approved:
        release.update(HARVEST_RELEASE_PINS)
    return {
        f"{tool['name']}@{tool['version']}": tool["metadata_sha256"]
        for tool in _regular_registry(settings).describe()
        if (tool["name"], tool["version"]) in release
    }


def verify_regular_database(settings: SharedWorkerDatabaseSettings) -> SharedPostgresJobStore:
    if settings.regular_tenant_id is None or settings.regular_new_jobs_since is None:
        raise AgentStudioError("Regular database preflight requires a tenant and UTC new-job boundary")
    if settings.regular_validated_pi_approved and not settings.regular_review_only_pi_approved:
        raise AgentStudioError("Validated PI requires the approved PI extractor release")
    try:
        store_type = RegularHarvestResultStore if settings.regular_harvest_approved else (
            RegularValidatedPiResultStore if settings.regular_validated_pi_approved else SharedPostgresJobStore
        )
        release = {}
        if settings.regular_harvest_approved:
            release["regular_harvest"] = True
        if settings.cms_completion_url:
            release["regular_completion"] = True
        store = store_type(
            settings.database_url.get_secret_value(), settings.worker_id,
            regular_tenant=settings.regular_tenant_id, regular_new_jobs_since=settings.regular_new_jobs_since,
            **release,
        )
    except ValueError:
        raise AgentStudioError("Regular database preflight requires a valid restricted TLS database connection") from None
    store.verify_restricted_runtime()
    store.verify_tool_pins(regular_tool_pins(settings))
    return store


def _queue_urls(settings: SharedWorkerSettings) -> tuple[str, ...]:
    if settings.response_queue_url:
        return settings.request_queue_url, settings.response_queue_url
    return (settings.request_queue_url,)


def _verify_regular_cloud(settings: SharedWorkerSettings, sqs, s3) -> None:
    assert settings.aws_account_id is not None
    expected = {
        regular_queue_arn(url, settings.aws_region, settings.aws_account_id)
        for url in _queue_urls(settings)
    }
    try:
        for url in _queue_urls(settings):
            arn = regular_queue_arn(url, settings.aws_region, settings.aws_account_id)
            actual = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["QueueArn", "RedrivePolicy"])["Attributes"]
            policy = json.loads(actual.get("RedrivePolicy", "{}"))
            target = policy.get("deadLetterTargetArn", "")
            if (actual.get("QueueArn") != arn or not target.startswith(arn.rsplit(":", 1)[0] + ":")
                    or target in expected or not 1 <= int(policy.get("maxReceiveCount", 0)) <= 1000):
                raise AgentStudioError("Regular queues require matching account identity and configured dead-letter redrive")
        for bucket in (settings.source_bucket, settings.artifact_bucket):
            version = s3.get_bucket_versioning(Bucket=bucket, ExpectedBucketOwner=settings.aws_account_id)
            if version.get("Status") != "Enabled":
                raise AgentStudioError("Regular Worker requires versioning on source and artifact buckets")
    except (ClientError, BotoCoreError, KeyError, TypeError, ValueError, AttributeError):
        raise AgentStudioError("Regular Worker could not verify queue and bucket access with its workload identity") from None


@contextmanager
def build_shared_service(
    settings: SharedWorkerSettings, *, providers: ProviderMap | None = None,
    regular_aws_client: Callable | None = None,
):
    """Compose the shared Worker.

    ``providers`` maps ``(tenant_id, provider, model_id)`` to an operator-configured
    LLM adapter. It never comes from jobs, workflows or prompts.
    """
    regular = settings.regular_enabled
    regular_aws_client = regular_aws_client or build_regular_aws_client
    if not settings.isolated_test and not regular:
        raise AgentStudioError("Shared startup requires an explicitly approved regular or isolated runtime")
    if settings.isolated_provider_binding and providers is None:
        raise AgentStudioError("Provider binding requires operator-configured providers")
    if settings.isolated_rich_pi_candidate and not (
        settings.isolated_artifacts and settings.isolated_pi_validation_candidate
    ):
        raise AgentStudioError("Rich PI candidate requires isolated artifacts and PI validation")
    if regular:
        assert settings.aws_account_id is not None
        for url in _queue_urls(settings):
            regular_queue_arn(url, settings.aws_region, settings.aws_account_id)
        if settings.source_bucket == settings.artifact_bucket or providers is not None:
            raise AgentStudioError("Regular Worker requires separate buckets and CMS-owned provider execution")
    else:
        assert settings.aws_endpoint_url is not None
        validate_loopback_urls(settings.aws_endpoint_url, *_queue_urls(settings))

    def prefixes(tenant_id: int) -> tuple[str, ...]:
        return tuple(
            prefix.replace("{tenant}", str(tenant_id))
            for prefix in settings.source_prefix_templates
        )

    tenant = settings.regular_tenant_id if regular else 1
    assert tenant is not None
    validate_cms_s3_scope(tenant, settings.source_bucket, prefixes(tenant), settings.artifact_bucket, settings.artifact_prefix)
    if regular:
        store = verify_regular_database(settings)
    else:
        store_type = IsolatedResultHashStore if settings.isolated_result_hash else SharedPostgresJobStore
        try:
            store = store_type(
                settings.database_url.get_secret_value(), settings.worker_id,
                isolated_test=True, isolated_human_approval=settings.isolated_human_approval,
                isolated_active_cancellation=settings.isolated_active_cancellation,
            )
        except ValueError:
            raise AgentStudioError("Shared transport requires an isolated database connection") from None
        store.verify_restricted_runtime()

    with ExitStack() as clients:
        if regular:
            sqs = clients.enter_context(closing(regular_aws_client("sqs", settings.aws_region)))
            s3 = clients.enter_context(closing(regular_aws_client("s3", settings.aws_region)))
            _verify_regular_cloud(settings, sqs, s3)
        else:
            assert settings.aws_endpoint_url is not None
            sqs = clients.enter_context(closing(build_isolated_aws_client("sqs", settings.aws_endpoint_url, settings.aws_region)))
            s3 = clients.enter_context(closing(build_isolated_aws_client("s3", settings.aws_endpoint_url, settings.aws_region)))
        requests = SharedSqsRequests(
            sqs,
            settings.request_queue_url,
            wait_seconds=settings.wait_seconds,
            visibility_seconds=settings.visibility_seconds,
        )
        responses = (
            SharedSqsResponses(sqs, settings.response_queue_url)
            if settings.response_queue_url else None
        )

        def job_storage(job: SharedJob) -> CmsS3Storage:
            return CmsS3Storage(
                s3,
                tenant_id=job.tenant_id,
                job_id=job.job_id,
                manifest=job.input_manifest,
                source_bucket=settings.source_bucket,
                source_prefixes=prefixes(job.tenant_id),
                artifact_bucket=settings.artifact_bucket,
                artifact_prefix=settings.artifact_prefix,
                max_input_bytes=settings.max_input_bytes,
                max_artifact_bytes=settings.max_artifact_bytes,
                artifact_claim=(lambda: store.has_live_claim(job))
                if settings.isolated_artifacts
                else None,
                expected_bucket_owner=settings.aws_account_id if regular else None,
            )

        registry = shared_registry(settings)

        def completion_for_job(job: SharedJob):
            def for_step(step_id, model, prompt):
                if settings.cms_completion_url is None or settings.cms_completion_secret is None:
                    raise AgentStudioError("CMS completion connection is unavailable")
                model_pin = asdict(model) | {"row_id": str(model.row_id)}
                prompt_pin = asdict(prompt) | {"row_id": str(prompt.row_id)} if prompt else None
                return CmsHttpCompletionPort(
                    base_url=settings.cms_completion_url, secret=settings.cms_completion_secret.get_secret_value(),
                    tenant_id=job.tenant_id, worker_id=settings.worker_id, job_id=job.job_id,
                    agent_version_id=str(job.agent_version_id), lease_token=str(job.lease_token),
                    fencing_token=job.fencing_token, step_id=step_id, model_pin=model_pin, prompt_pin=prompt_pin,
                )
            return for_step

        runner = build_shared_job_runner(
            store,
            registry,
            job_storage,
            providers=providers if settings.isolated_provider_binding else None,
            completion_for_job=completion_for_job if settings.cms_completion_url and (regular or settings.isolated_test) else None,
            allowed_tools=regular_tool_pins(settings) if regular else None,
            harvest_snapshot_bytes=(
                settings.max_snapshot_bytes if settings.isolated_harvest_candidate or settings.regular_harvest_approved else None
            ),
        )
        yield store, requests, responses, runner


async def run_shared_service(
    settings: SharedWorkerSettings,
    *,
    once: bool = False,
    stop: asyncio.Event | None = None,
    providers: ProviderMap | None = None,
    regular_aws_client=None,
) -> None:
    if stop is None:
        stop = asyncio.Event()
        with _shutdown_handlers(stop):
            await run_shared_service(settings, once=once, stop=stop, providers=providers, regular_aws_client=regular_aws_client)
        return

    with build_shared_service(settings, providers=providers, regular_aws_client=regular_aws_client) as (
        store,
        requests,
        responses,
        runner,
    ):

        async def consume() -> bool:
            return await process_shared_next(
                store,
                requests,
                runner,
                retry_policy=settings.retry,
                lease_seconds=settings.lease_seconds,
                heartbeat_seconds=settings.heartbeat_seconds,
                stop=stop,
            )

        async def recover() -> bool:
            return bool(await finish_blocking_call(store.recover_expired))

        async def publish() -> bool:
            assert responses is not None
            return await finish_blocking_call(
                store.publish_response, responses.publish, retry_policy=settings.response_retry
            )

        if once:
            await recover()
            await consume()
            if responses is not None:
                await publish()
            return

        operations = (
            (consume, 1, False),
            (recover, settings.recovery_seconds, True),
            *(((publish, settings.response_seconds, False),) if responses is not None else ()),
        )
        tasks = [
            asyncio.create_task(
                serve(
                    operation, stop=stop, interval=interval, periodic=periodic, retry=settings.retry
                )
            )
            for operation, interval, periodic in operations
        ]
        shutdown = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait([*tasks, shutdown], return_when=asyncio.FIRST_COMPLETED)
            if stop.is_set():
                await asyncio.wait(tasks, timeout=settings.shutdown_seconds)
            for task in tasks:
                if task.done():
                    task.result()
        finally:
            shutdown.cancel()
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, shutdown, return_exceptions=True)
