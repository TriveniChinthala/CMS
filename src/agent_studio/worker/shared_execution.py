"""Isolated CMS database composition for the agreed PDF v2 transport milestone."""

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from hashlib import sha256
from time import monotonic
from typing import Protocol
from uuid import UUID

from pydantic import ValidationError

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.application.harvest_batch import HARVEST_CANDIDATE_PINS, HarvestScope
from agent_studio.contracts.canonical_workflow import CanonicalWorkflowSpec
from agent_studio.contracts.document import DocumentRef
from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.contracts.shared_worker import SharedDelivery, SharedEvent, SharedJob
from agent_studio.contracts.workflow import StepOutput, WorkflowSuspended
from agent_studio.core.config import DEFAULT_WORKER_RETRY, WorkerRetryPolicy
from agent_studio.core.exceptions import (
    RetryableError,
    ToolConfigError,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.core.telemetry import log_event
from agent_studio.ports.llm import LLMPort
from agent_studio.ports.storage import StoragePort
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import validate_workflow_inputs
from agent_studio.runtime.workflow_runner import _restore_checkpoints, _should_run, run_workflow
from agent_studio.tools.catalog.human_approval.models import HumanApprovalOutput
from agent_studio.tools.catalog.human_approval.tool import HUMAN_APPROVAL
from agent_studio.tools.context import ToolContext
from agent_studio.worker.harvest_candidates import (
    FrozenHarvestProviders,
    HarvestSnapshot,
    trusted_harvest_documents,
)
from agent_studio.worker.job_worker import LEASE_SECONDS, execute_claimed
from agent_studio.worker.provider_binding_candidate import (
    BindingScope,
    ModelPin,
    PinnedProviderBinding,
    PromptPin,
    PromptRevision,
    StepProviderFactory,
)

type SharedRunner = Callable[[SharedJob], Awaitable[dict | WorkflowSuspended]]
logger = logging.getLogger(__name__)


class SharedQueue(Protocol):
    async def receive(self) -> SharedDelivery | None: ...
    async def acknowledge(self, delivery: SharedDelivery) -> None: ...


async def process_shared_next(
    store: SharedPostgresJobStore,
    queue: SharedQueue,
    run: SharedRunner,
    *,
    retry_policy: WorkerRetryPolicy = DEFAULT_WORKER_RETRY,
    lease_seconds: int = LEASE_SECONDS,
    heartbeat_seconds: float | None = None,
    stop: asyncio.Event | None = None,
) -> bool:
    if stop is not None and stop.is_set():
        return False
    delivery = await queue.receive()
    if delivery is None or (stop is not None and stop.is_set()):
        return False
    try:
        event = SharedEvent.from_wire(delivery.body)
    except ValueError:
        return True
    if event.type == "done":
        return True
    claim = await asyncio.to_thread(store.claim_event, event, lease_seconds)
    if claim.acknowledge:
        try:
            await queue.acknowledge(delivery)
        except RetryableError:
            # The committed claim is authoritative even if the receipt is redelivered.
            logger.warning("Shared request acknowledgment temporarily failed")
    if claim.job is not None:
        effective_policy = retry_policy.model_copy(
            update={"max_attempts": min(retry_policy.max_attempts, claim.job.max_attempts)}
        )
        await execute_claimed(
            store,
            claim.job,
            run,
            retry_policy=effective_policy,
            lease_seconds=lease_seconds,
            heartbeat_seconds=heartbeat_seconds,
            cancel=store.cancel if store.cancellation_enabled else None,
        )
    return True


def _canonical_json(value) -> str:
    """Match CMS spec/manifest hashing for the PDF milestone's JSON subset."""
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return (
            "{"
            + ",".join(f"{_canonical_json(key)}:{_canonical_json(value[key])}" for key in keys)
            + "}"
        )
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if (
        value is None
        or isinstance(value, (bool, str))
        or (isinstance(value, int) and abs(value) <= 2**53 - 1)
    ):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    raise WorkflowSpecError("Unsupported value in the isolated CMS spec or input manifest")


def cms_document_digest(value: dict) -> str:
    return sha256(_canonical_json(value).encode("utf-8")).hexdigest()


_MODEL_PIN_FIELDS = {
    "row_id",
    "tenant_id",
    "alias",
    "version",
    "provider",
    "model_id",
    "max_tokens_limit",
}
_PROMPT_PIN_FIELDS = {"row_id", "tenant_id", "key", "version", "prompt_sha256"}


def _provider_pins(job: SharedJob) -> tuple[dict[str, ModelPin], dict[str, PromptPin]]:
    """Parse the exact model and prompt row pins (decision 1) recorded by the CMS."""
    models, prompts = job.pinned.get("models"), job.pinned.get("prompts")
    if not isinstance(models, dict) or not isinstance(prompts, dict):
        raise WorkflowSpecError("Pinned model and prompt maps are invalid")

    def tenant(value):
        if value is not None and value != job.tenant_id:
            raise WorkflowSpecError("A pinned revision belongs to another tenant")
        return value

    try:
        model_pins = {}
        for alias, pin in models.items():
            if not isinstance(pin, dict) or pin.keys() != _MODEL_PIN_FIELDS:
                raise WorkflowSpecError("A pinned model revision is incomplete")
            limit = pin["max_tokens_limit"]
            if (
                pin["alias"] != alias
                or type(pin["version"]) is not int
                or not all(isinstance(pin[k], str) and pin[k] for k in ("provider", "model_id"))
                or not (limit is None or (type(limit) is int and limit > 0))
            ):
                raise WorkflowSpecError("A pinned model revision is invalid")
            model_pins[alias] = ModelPin(
                UUID(pin["row_id"]),
                tenant(pin["tenant_id"]),
                alias,
                pin["version"],
                pin["provider"],
                pin["model_id"],
                limit,
            )
        prompt_pins = {}
        for key, pin in prompts.items():
            if not isinstance(pin, dict) or pin.keys() != _PROMPT_PIN_FIELDS:
                raise WorkflowSpecError("A pinned prompt revision is incomplete")
            if (
                pin["key"] != key
                or type(pin["version"]) is not int
                or not isinstance(pin["prompt_sha256"], str)
                or len(pin["prompt_sha256"]) != 64
            ):
                raise WorkflowSpecError("A pinned prompt revision is invalid")
            prompt_pins[key] = PromptPin(
                UUID(pin["row_id"]),
                tenant(pin["tenant_id"]),
                key,
                pin["version"],
                pin["prompt_sha256"],
            )
    except (TypeError, ValueError, AttributeError):
        raise WorkflowSpecError("A pinned model or prompt revision is invalid") from None
    return model_pins, prompt_pins


def _validate_pins(
    job: SharedJob,
    row: dict,
    tools: dict,
    registry: ToolRegistry,
    *,
    allow_provider_pins: bool = False,
    allowed_tools: Mapping[str, str] | None = None,
):
    wire = row["spec_json"]
    manifest_sha = cms_document_digest(job.input_manifest)
    spec_sha = cms_document_digest(wire)
    try:
        spec = CanonicalWorkflowSpec.model_validate(wire)
    except ValidationError as exc:
        raise WorkflowSpecError("Pinned shared workflow violates the canonical schema") from exc
    pins = job.pinned
    if (
        job.inputs_ref is not None
        or pins.get("input_manifest_sha256") != manifest_sha
        or pins.get("spec_sha256") != spec_sha
        or row["spec_sha256"] != spec_sha
        or pins.get("agent_slug") != spec.id
        or spec.id != job.workflow_id
        or pins.get("agent_version") != spec.version
        or job.workflow_version != spec.version
        or row["version"] != spec.version
        or pins.get("document_version_id") != job.input_manifest.get("document_version_id")
        or job.document_version_id != job.input_manifest.get("document_version_id")
        or job.document_id != job.input_manifest.get("document_id")
        or not isinstance(pins.get("models"), dict)
        or not isinstance(pins.get("prompts"), dict)
        or (not allow_provider_pins and (pins["models"] or pins["prompts"]))
    ):
        raise WorkflowSpecError("Pinned shared workflow or manifest identity does not match")
    expected_tools = {}
    tool_steps = []
    for step in spec.steps:
        if step.tool == "for_each":
            tool_steps.extend(step.steps or ())
        elif step.tool != "collect":
            tool_steps.append(step)
    for step in tool_steps:
        key = f"{step.tool}@{step.version}"
        local = registry.describe_one(step.tool, step.version)
        if allowed_tools is not None and allowed_tools.get(key) != local.get("metadata_sha256"):
            raise WorkflowSpecError("Tool fingerprint is outside this Worker release")
        if "metadata_sha256" not in local:
            raise WorkflowSpecError("Shared execution requires canonical tool metadata")
        stored = tools.get(key)
        pin = {
            "version": step.version,
            "metadata_sha256": local["metadata_sha256"],
            "uses_llm": local["uses_llm"],
        }
        if stored is None or any(stored[k] != value for k, value in pin.items()):
            raise WorkflowSpecError("Registered shared tool metadata does not match the tool pin")
        expected_tools[key] = pin
    if pins.get("tools") != expected_tools:
        raise WorkflowSpecError("Pinned shared tool set does not match the workflow")
    return spec


class _PinnedFixtureStorage:
    def __init__(self, storage: LocalStorage, manifest: dict) -> None:
        self._storage = storage
        self._manifest = manifest

    async def read_document(self, ref: DocumentRef) -> bytes:
        inputs = self._manifest.get("inputs")
        references = self._manifest.get("references")
        if not isinstance(inputs, dict) or not isinstance(references, list):
            raise WorkflowSpecError("The frozen source manifest is invalid")
        if ref.model_dump(mode="json") not in inputs.values() or not any(
            self._matches(ref, record) for record in references
        ):
            raise WorkflowSpecError("Source does not match the frozen input manifest")
        data = await self._storage.read_document(ref)
        if ref.sha256 is None or sha256(data).hexdigest() != ref.sha256:
            raise WorkflowSpecError("Source bytes do not match the frozen source checksum")
        return data

    @staticmethod
    def _matches(ref: DocumentRef, record: dict) -> bool:
        if not isinstance(record, dict) or not isinstance(record.get("storage"), dict):
            return False
        if record["storage"].get("object_key") != ref.object_key:
            return False
        if record.get("kind") == "cms_asset":
            version = record.get("document_version_id")
            return (
                str(record.get("document_id")) == ref.document_id
                and (str(version) if version is not None else None) == ref.version_id
            )
        if record.get("kind") == "cms_pi_document":
            return str(record.get("pi_document_id")) == ref.document_id and (
                record.get("pi_version") == ref.version_id
            )
        return False

    async def write_artifact(
        self, execution_id: str, name: str, data: bytes, content_type: str
    ) -> str:
        raise WorkflowSpecError("The isolated PDF v2 transport does not materialize artifacts")


def build_shared_job_runner(
    store: SharedPostgresJobStore,
    registry: ToolRegistry,
    storage: LocalStorage | Callable[[SharedJob], StoragePort],
    *,
    providers: Mapping[tuple[int, str, str], LLMPort] | None = None,
    completion_for_job: Callable[[SharedJob], StepProviderFactory] | None = None,
    allowed_tools: Mapping[str, str] | None = None,
    harvest_snapshot_bytes: int | None = None,
) -> SharedRunner:
    async def bind_providers(job: SharedJob) -> PinnedProviderBinding | None:
        model_pins, prompt_pins = _provider_pins(job)
        if not model_pins and not prompt_pins:
            return None
        models, prompts = await asyncio.to_thread(
            store.provider_rows,
            job,
            [pin.row_id for pin in model_pins.values()],
            [pin.row_id for pin in prompt_pins.values()],
        )
        model_rows = {
            UUID(str(r["id"])): ModelPin(
                UUID(str(r["id"])),
                r["tenant_id"],
                r["alias"],
                r["version"],
                r["provider"],
                r["model_id"],
                r["max_tokens_limit"],
            )
            for r in models
        }
        prompt_rows = {
            UUID(str(r["id"])): PromptRevision(
                PromptPin(
                    UUID(str(r["id"])),
                    r["tenant_id"],
                    r["prompt_key"],
                    r["version"],
                    r["prompt_sha256"],
                ),
                r["system_prompt"],
            )
            for r in prompts
        }
        try:
            return PinnedProviderBinding(
                BindingScope(job.tenant_id, job.job_id, job.agent_version_id),
                model_pins,
                prompt_pins,
                model_rows,
                prompt_rows,
                providers or {},
                completion_for_job(job) if completion_for_job else None,
            )
        except ToolConfigError as exc:
            # Missing, disabled, changed or unauthorized bindings fail before any provider call.
            raise WorkflowSpecError(str(exc)) from None

    def bind_harvest(job: SharedJob, spec) -> tuple[tuple[DocumentRef, ...], object] | None:
        is_legacy_harvest = any((step.tool, step.version) in HARVEST_CANDIDATE_PINS for step in spec.steps)
        is_composable_harvest = (
            spec.trigger.get("feature") == "harvest_claims"
            and isinstance(job.inputs.get("documents"), list)
            and isinstance(job.input_manifest.get("evidence_snapshot"), dict)
        )
        if not is_legacy_harvest and not is_composable_harvest:
            return None
        if harvest_snapshot_bytes is None:
            raise WorkflowSpecError("Harvest execution is not activated for this Worker")
        try:
            scope = HarvestScope.model_validate(job.inputs.get("context"))
            documents = [DocumentRef.model_validate(d) for d in job.inputs.get("documents") or []]
            snapshot = HarvestSnapshot.model_validate(job.input_manifest.get("evidence_snapshot"))
        except ValidationError:
            raise WorkflowSpecError(
                "Harvest scope, documents or evidence snapshot is invalid"
            ) from None
        if scope.tenant_id != job.tenant_id:
            raise WorkflowSpecError("Harvest scope belongs to another tenant")
        trusted = trusted_harvest_documents(job.input_manifest, documents, scope)
        return trusted, FrozenHarvestProviders(snapshot, scope, max_bytes=harvest_snapshot_bytes)

    async def run(job: SharedJob) -> dict | WorkflowSuspended:
        async def check_cancellation() -> None:
            await asyncio.to_thread(store.check_cancellation, job)

        if store.cancellation_enabled:
            await check_cancellation()
        row, tools = await asyncio.to_thread(store.published_version, job)
        spec = _validate_pins(job, row, tools, registry,
                              allow_provider_pins=providers is not None or completion_for_job is not None,
                              allowed_tools=allowed_tools)
        provider_binding = await bind_providers(job)
        harvest = bind_harvest(job, spec)
        steps = {step.id: (index, step) for index, step in enumerate(spec.steps)}
        checkpoints: dict[str, StepOutput] = {}

        def checkpoint_binding(step) -> dict:
            if getattr(step, "tool", None) == "for_each":
                tool_hash = sha256(
                    json.dumps(
                        sorted(
                            f"{c.tool}@{c.version}:{job.pinned['tools'][f'{c.tool}@{c.version}']['metadata_sha256']}"
                            for c in (step.steps or ())
                        )
                    ).encode("utf-8")
                ).hexdigest()
            elif getattr(step, "tool", None) == "collect":
                tool_hash = "builtin:collect:v1"
            else:
                tool_hash = job.pinned["tools"][f"{step.tool}@{step.version}"]["metadata_sha256"]
            marker = {
                "version": 1,
                "spec_sha256": job.pinned["spec_sha256"],
                "input_manifest_sha256": job.pinned["input_manifest_sha256"],
                "tool_metadata_sha256": tool_hash,
            }
            if provider_binding is not None:
                # A resumed job must use exactly the model and prompt rows it started with.
                marker["provider_binding_sha256"] = provider_binding.fingerprint
            return {"_agent_worker_checkpoint": marker}

        entries = await asyncio.to_thread(store.load_checkpoints, job)
        for entry in entries:
            step_id = entry["step_id"]
            if step_id not in steps:
                raise WorkflowSpecError("Shared checkpoint has an unknown step")
            index, step = steps[step_id]
            output = entry["output_payload"]
            approval = (step.tool, step.version) == HUMAN_APPROVAL
            waiting = entry["status"] == "WAITING_APPROVAL"
            binding = entry["input_payload"]
            expected_binding = checkpoint_binding(step)
            if approval and entry["status"] != "SKIPPED" and isinstance(binding, dict):
                expected_binding["_agent_approval"] = binding.get("_agent_approval")
            if (
                entry["status"]
                != (
                    "WAITING_APPROVAL"
                    if waiting
                    else ("SKIPPED" if output is None else "COMPLETED")
                )
                or (waiting and (not approval or output is not None or index != len(entries) - 1))
                or entry["step_index"] != index
                or index != len(checkpoints)
                or entry["tool_name"] != step.tool
                or entry["tool_version"] != (step.version or "builtin")
                or binding != expected_binding
                or entry["output_artifact_key"] is not None
                or not 0 < entry["attempt"] < job.attempts
                or not 0 < entry["fencing_token"] < job.fencing_token
            ):
                raise WorkflowSpecError("Shared checkpoint identity or ordering does not match")
            if approval and entry["status"] != "SKIPPED":
                if waiting:
                    # Verify the prefix and the gate's condition before making approval durable.
                    state = {"input": validate_workflow_inputs(spec, job.inputs), "steps": {}}
                    _restore_checkpoints(spec, registry, state, checkpoints)
                    if not _should_run(step, state):
                        raise WorkflowSpecError(
                            "Approval checkpoint no longer matches its condition"
                        )
                output = await asyncio.to_thread(
                    store.restore_approval_checkpoint, job, entry, waiting=waiting
                )
            checkpoints[step_id] = output

        async def suspend(step_id: str, pending: HumanApprovalOutput) -> None:
            index, step = steps[step_id]
            if not await asyncio.to_thread(
                store.suspend_for_approval,
                job,
                step_id,
                index,
                checkpoint_binding(step),
                pending.approval_task_request,
            ):
                raise WorkflowExecutionError("Approval suspension lost its claim")

        # Steps run sequentially, so a step's duration is the time since the previous boundary.
        boundary = [monotonic()]

        async def save(step_id: str, output: StepOutput) -> None:
            index, step = steps[step_id]
            duration_seconds = max(0.0, monotonic() - boundary[0])
            if not await asyncio.to_thread(
                store.save_checkpoint,
                job,
                step_id,
                index,
                step.tool,
                step.version or "builtin",
                checkpoint_binding(step),
                output,
                duration_seconds,
            ):
                raise WorkflowExecutionError("Shared checkpoint could not be committed")
            boundary[0] = monotonic()
            log_event(
                logger,
                "step.checkpoint_committed",
                job_id=job.job_id,
                tenant_id=job.tenant_id,
                workflow_version=job.workflow_version,
                step_id=step_id,
                tool=step.tool,
                status="SKIPPED" if output is None else "COMPLETED",
                duration_ms=round(duration_seconds * 1000),
                attempt=job.attempts,
                fencing_token=job.fencing_token,
            )

        manifest_inputs = job.input_manifest.get("inputs")
        trusted_documents = ()
        if isinstance(manifest_inputs, dict):
            try:
                trusted_documents = tuple(
                    DocumentRef.model_validate(reference)
                    for name, reference in manifest_inputs.items()
                    if spec.inputs.get(name) in {"DocumentRef", "pdf"}
                    and reference == job.inputs.get(name)
                )
            except ValidationError:
                raise WorkflowSpecError("A pinned source reference is invalid") from None
        frozen_providers = None
        if harvest is not None:
            trusted_documents, frozen_providers = harvest
        async def write_pi_sections(
            step_id: str, extraction: SectionExtractionResult
        ) -> tuple[UUID, int]:
            return await asyncio.to_thread(store.write_pi_sections, job, step_id, extraction)

        async def write_harvest_claims(
            step_id: str, document_id: str | None, claims: list[dict], evidence: list[dict]
        ) -> tuple[UUID, int, int]:
            return await asyncio.to_thread(
                store.write_harvest_claims, job, step_id, document_id, claims, evidence
            )

        context = ToolContext(
            job_id=job.job_id,
            tenant_id=job.tenant_id,
            agent_version_id=str(job.agent_version_id),
            attempt=job.attempts,
            fencing_token=str(job.fencing_token),
            storage=(
                _PinnedFixtureStorage(storage, job.input_manifest)
                if isinstance(storage, LocalStorage)
                else storage(job)
            ),
            trusted_documents=trusted_documents,
            cancellation_check=check_cancellation if store.cancellation_enabled else None,
            llm=provider_binding,
            llm_for_step=provider_binding.for_step if provider_binding and completion_for_job else None,
            resolve_pinned_prompt=(
                (lambda key: provider_binding.prompt_text(provider_binding.scope, key))
                if provider_binding
                else None
            ),
            claims_provider=frozen_providers,
            evidence_provider=frozen_providers,
            write_pi_sections=write_pi_sections if registry.has("database_writer", "1.0.0") else None,
            write_harvest_claims=(
                write_harvest_claims if registry.has("database_writer", "2.0.0") else None
            ),
        )
        return await run_workflow(
            spec,
            registry,
            job.inputs,
            context,
            checkpoints=checkpoints,
            save_checkpoint=save,
            suspend_approval=suspend if store.human_approval_enabled else None,
        )

    return run
