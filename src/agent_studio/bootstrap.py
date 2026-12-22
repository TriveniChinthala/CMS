"""The only place where concrete implementations are chosen and tools are registered."""

import asyncio
import json
from collections.abc import Callable
from contextlib import closing
from dataclasses import replace
from hashlib import sha256

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.adapters.postgres_errors import _retry_postgres_connection_errors
from agent_studio.adapters.sqs_job_queue import (
    SqsDeadLetterQueue,
    SqsJobQueue,
    SqsResponseQueue,
    read_queue_depth,
)
from agent_studio.contracts.canonical_workflow import CanonicalWorkflowSpec, WorkflowDefinition
from agent_studio.contracts.workflow import StepOutput
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import AgentStudioError, WorkflowExecutionError, WorkflowSpecError
from agent_studio.ports.job_queue import DeadLetterQueue, JobQueue, ResponseQueue
from agent_studio.ports.job_store import Job, JobStore, WorkflowRunner
from agent_studio.ports.llm import LLMPort
from agent_studio.ports.storage import StoragePort
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_runner import _run_validated_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.normalization.tool import DocumentNormalize
from agent_studio.tools.document.pdf_extraction.canonical_v2_tool import (
    CanonicalPdfV2_1Tool,
    CanonicalPdfV2Tool,
)
from agent_studio.tools.document.pdf_extraction.tool import PdfExtract, PdfExtractWithLayout
from agent_studio.tools.pharma.claim_extraction.tool import ClaimExtract
from agent_studio.tools.pharma.coverage_validation.canonical_tool import CoverageValidatorTool
from agent_studio.tools.pharma.coverage_validation.tool import CoverageValidate
from agent_studio.tools.pharma.duplicate_check.tool import DuplicateCheck
from agent_studio.tools.pharma.evidence_mapping.tool import EvidenceMap
from agent_studio.tools.pharma.output_validation.tool import OutputValidate
from agent_studio.tools.pharma.section_extraction.layout_tool import SectionExtractWithLayout
from agent_studio.tools.pharma.section_extraction.tool import SectionExtract
from agent_studio.tools.stub import CleanText, CountWords


def build_registry(
    *,
    include_stubs: bool = False,
    include_transport_pdf_v2: bool = False,
    include_catalog: bool = False,
    include_pi_validation_candidate: bool = False,
    include_human_approval_candidate: bool = False,
    include_rich_pi_candidate: bool = False,
    include_harvest_candidate: bool = False,
    include_review_only_pi: bool = False,
    include_pi_writer_candidate: bool = False,
    include_harvest_writer_candidate: bool = False,
) -> ToolRegistry:
    if include_harvest_candidate and not include_catalog:
        raise WorkflowSpecError("The Harvest candidate requires the existing canonical catalog")
    registry = ToolRegistry(
        enforce_approved_names=True,
        include_catalog=include_catalog,
        include_pi_validation_candidate=include_pi_validation_candidate,
        include_human_approval_candidate=include_human_approval_candidate,
        include_rich_pi_candidate=include_rich_pi_candidate,
        include_harvest_candidate=include_harvest_candidate,
        include_review_only_pi=include_review_only_pi,
        include_pi_writer_candidate=include_pi_writer_candidate,
        include_harvest_writer_candidate=include_harvest_writer_candidate,
    )
    registry.register(PdfExtract())
    registry.register(PdfExtractWithLayout())
    registry.register(DocumentNormalize())
    registry.register(ClaimExtract())
    registry.register(CoverageValidate())
    registry.register(DuplicateCheck())
    registry.register(EvidenceMap())
    registry.register(OutputValidate())
    registry.register(SectionExtract())
    registry.register(SectionExtractWithLayout())
    registry.register(CoverageValidatorTool())
    if include_transport_pdf_v2 or include_catalog:
        registry.register(CanonicalPdfV2Tool())
        registry.register(CanonicalPdfV2_1Tool())
    if include_review_only_pi and not include_catalog:
        from agent_studio.tools.catalog.pi_section_extract.tool import PiSectionExtractTool

        registry.register(PiSectionExtractTool())
    if include_catalog:
        from agent_studio.tools.catalog.chunker.tool import ChunkerTool, ChunkerV1_1Tool
        from agent_studio.tools.catalog.claim_finder.tool import (
            ClaimFinderTool,
            ClaimFinderV1_1Tool,
            ClaimFinderV1_2Tool,
        )
        from agent_studio.tools.catalog.duplicate_check.tool import (
            DuplicateCheckTool,
            DuplicateCheckV1_1Tool,
        )
        from agent_studio.tools.catalog.evidence_evaluator.tool import (
            EvidenceEvaluatorTool,
            EvidenceEvaluatorV1_1Tool,
            EvidenceEvaluatorV1_2Tool,
        )
        from agent_studio.tools.catalog.llm_task.tool import LlmTaskTool
        from agent_studio.tools.catalog.output_formatter.tool import (
            OutputFormatterTool,
            OutputFormatterV1_1Tool,
        )
        from agent_studio.tools.catalog.pi_section_extract.tool import PiSectionExtractTool
        from agent_studio.tools.catalog.safety_check.tool import SafetyCheckTool
        from agent_studio.tools.catalog.source_verifier.tool import (
            SourceVerifierTool,
            SourceVerifierV1_1Tool,
        )

        for tool in (
            ChunkerTool(),
            ChunkerV1_1Tool(),
            ClaimFinderTool(),
            ClaimFinderV1_1Tool(),
            ClaimFinderV1_2Tool(),
            DuplicateCheckTool(),
            DuplicateCheckV1_1Tool(),
            EvidenceEvaluatorTool(),
            EvidenceEvaluatorV1_1Tool(),
            EvidenceEvaluatorV1_2Tool(),
            LlmTaskTool(),
            OutputFormatterTool(),
            OutputFormatterV1_1Tool(),
            PiSectionExtractTool(),
            SafetyCheckTool(),
            SourceVerifierTool(),
            SourceVerifierV1_1Tool(),
        ):
            registry.register(tool)
    if include_stubs:
        registry.register(CleanText())
        registry.register(CountWords())
    if include_pi_validation_candidate:
        from agent_studio.tools.pharma.output_validation.pi_result import PiResultValidatorTool

        registry.register(PiResultValidatorTool(registry))
    if include_human_approval_candidate:
        from agent_studio.tools.catalog.human_approval.tool import HumanApprovalTool

        registry.register(HumanApprovalTool())
    if include_rich_pi_candidate:
        from agent_studio.tools.document.pdf_extraction.pi_compatible import (
            PiLayoutProjectionTool,
            RichPdfPiCaptureTool,
        )

        registry.register(RichPdfPiCaptureTool())
        registry.register(PiLayoutProjectionTool())
    if include_harvest_candidate:
        from agent_studio.application.harvest_batch import (
            GroundHarvestClaims,
            PrepareHarvestReview,
            ReadHarvestDocuments,
        )

        registry.register(ReadHarvestDocuments(registry))
        registry.register(GroundHarvestClaims(registry))
        registry.register(PrepareHarvestReview(registry))
    if include_pi_writer_candidate:
        from agent_studio.tools.database_writer import DatabaseWriter

        registry.register(DatabaseWriter())
    if include_harvest_writer_candidate:
        from agent_studio.tools.database_writer import HarvestDatabaseWriter

        registry.register(HarvestDatabaseWriter())
    return registry


def build_storage(settings: Settings) -> StoragePort:
    if settings.storage_backend == "local":
        return LocalStorage(settings.local_storage_root)
    if not settings.s3_bucket or not settings.s3_bucket.strip():
        raise AgentStudioError("Set AGENT_STUDIO_S3_BUCKET to use S3 storage")
    try:
        import boto3

        from agent_studio.adapters.s3_storage import S3Storage
    except ImportError as exc:
        raise AgentStudioError("Install cms-agent[infra] to use S3 storage") from exc
    return S3Storage(boto3.client("s3"), settings.s3_bucket, settings.s3_prefix)


def build_llm(settings: Settings) -> LLMPort | None:
    key = settings.anthropic_api_key
    if key is None or not key.get_secret_value().strip():
        return None
    try:
        from agent_studio.adapters.anthropic_llm import AnthropicLLM
    except ImportError as exc:
        raise AgentStudioError("Install cms-agent[llm] to use the Anthropic adapter") from exc
    return AnthropicLLM(key, settings.anthropic_model_aliases)


def build_job_queue(settings: Settings) -> JobQueue:
    queue_url = settings.sqs_request_queue_url
    if not queue_url:
        raise AgentStudioError("Set AGENT_STUDIO_SQS_REQUEST_QUEUE_URL to use the job queue")
    return SqsJobQueue(_build_sqs_client(), queue_url)


def build_dead_letter_queue(settings: Settings) -> DeadLetterQueue:
    queue_url = settings.sqs_dead_letter_queue_url
    if not queue_url:
        raise AgentStudioError(
            "Set AGENT_STUDIO_SQS_DEAD_LETTER_QUEUE_URL to use the dead-letter queue"
        )
    if queue_url == settings.sqs_request_queue_url:
        raise AgentStudioError("Use a distinct SQS queue for exhausted jobs")
    return SqsDeadLetterQueue(_build_sqs_client(), queue_url)


def build_dlq_depth_probe(settings: Settings) -> Callable[[], int] | None:
    return _queue_depth_probe(settings.sqs_dead_letter_queue_url)


def build_completion_dlq_depth_probe(settings: Settings) -> Callable[[], int] | None:
    return _queue_depth_probe(settings.sqs_response_dead_letter_queue_url)


def _queue_depth_probe(queue_url: str | None) -> Callable[[], int] | None:
    if not queue_url:
        return None

    def depth() -> int:
        from boto3.session import Session
        from botocore.config import Config

        config = Config(connect_timeout=2, read_timeout=3, retries={"total_max_attempts": 2})
        with closing(Session().client("sqs", config=config)) as client:
            return read_queue_depth(client, queue_url)

    return depth


def build_response_queue(settings: Settings) -> ResponseQueue | None:
    queue_url = settings.sqs_response_queue_url
    if not queue_url:
        return None
    return SqsResponseQueue(_build_sqs_client(), queue_url)


def _build_sqs_client():
    try:
        import boto3
    except ImportError as exc:
        raise AgentStudioError("Install cms-agent[infra] to use the SQS job queue") from exc

    return boto3.client("sqs")


def build_job_store(settings: Settings) -> JobStore:
    if settings.database_url is None:
        raise AgentStudioError("Set AGENT_STUDIO_DATABASE_URL to use job storage")
    try:
        from agent_studio.adapters.postgres_job_store import PostgresJobStore
    except ImportError as exc:
        raise AgentStudioError("Install cms-agent[infra] to use PostgreSQL job storage") from exc
    response_url = settings.sqs_response_queue_url
    if response_url and response_url in {
        settings.sqs_request_queue_url,
        settings.sqs_dead_letter_queue_url,
    }:
        raise AgentStudioError("Use a distinct SQS queue for completion events")
    return PostgresJobStore(
        settings.database_url.get_secret_value(), completion_events=bool(response_url)
    )


def build_yaml_job_runner(
    settings: Settings,
    workflows: list[WorkflowDefinition],
    store: JobStore,
    *,
    include_stubs: bool = False,
) -> WorkflowRunner:
    if include_stubs and settings.env != "local":
        raise WorkflowSpecError("Stub tools require AGENT_STUDIO_ENV=local")

    registry = build_registry(include_stubs=include_stubs)
    catalog = {}

    def workflow_entry(spec: WorkflowDefinition) -> tuple[WorkflowDefinition, str]:
        spec = spec.model_copy(deep=True)
        validate_workflow_definition(spec, registry)
        if isinstance(spec, CanonicalWorkflowSpec):
            wire_data = spec.model_dump(mode="json", by_alias=True, exclude_unset=True)
        else:
            # Legacy checkpoint digests depend on this exact serialized model.
            wire_data = spec.model_dump(mode="json")
        definition = json.dumps(wire_data, sort_keys=True, separators=(",", ":"))
        return spec, sha256(definition.encode("utf-8")).hexdigest()

    for spec in workflows:
        catalog[spec.id, spec.version] = workflow_entry(spec)
    if len(catalog) != len(workflows):
        raise WorkflowSpecError("The worker received duplicate workflow IDs and versions")

    async def run(job: Job) -> dict:
        if job.published_workflow_version is None:
            entry = catalog.get((job.workflow_id, job.workflow_version))
        else:
            with _retry_postgres_connection_errors(
                "Temporary PostgreSQL published workflow lookup failure"
            ):
                published = await asyncio.to_thread(
                    store.get_workflow, job.workflow_id, job.published_workflow_version
                )
            entry = workflow_entry(published) if published is not None else None
        if entry is None:
            raise WorkflowSpecError(
                f"The worker does not have {job.workflow_id}@{job.workflow_version}"
            )
        spec, digest = entry
        checkpoints = await asyncio.to_thread(store.load_checkpoints, job, digest)

        async def save_checkpoint(step_id: str, output: StepOutput) -> None:
            if not await asyncio.to_thread(store.save_checkpoint, job, digest, step_id, output):
                raise WorkflowExecutionError(f"Could not commit checkpoint for step '{step_id}'")

        context = replace(build_context(settings, execution_id=job.job_id), attempt=job.attempts)
        output = await _run_validated_workflow(
            spec,
            registry,
            job.inputs,
            context,
            checkpoints=checkpoints,
            save_checkpoint=save_checkpoint,
        )
        return {"workflow": spec.id, "version": spec.version, "output": output}

    return run


def build_context(settings: Settings, execution_id: str, config: dict | None = None) -> ToolContext:
    return ToolContext(
        execution_id=execution_id,
        storage=build_storage(settings),
        llm=build_llm(settings),
        config=config or {},
    )
