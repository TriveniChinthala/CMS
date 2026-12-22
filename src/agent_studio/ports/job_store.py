from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, Protocol

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.workflow import StepOutput, WorkflowSpec
from agent_studio.core.config import DEFAULT_DISPATCH, DEFAULT_WORKER_RETRY
from agent_studio.ports.job_queue import DeadLetterMessage


class Job(ContractModel):
    job_id: str
    workflow_id: str
    workflow_version: int
    published_workflow_version: int | None = None
    inputs: dict[str, Any]
    status: Literal["queued", "running", "completed", "failed"]
    attempts: int
    retry_attempt_offset: int = Field(default=0, exclude=True)
    retry_at: datetime | None = Field(default=None, exclude=True)
    result: dict[str, Any] | None
    error: str | None

    @property
    def attempts_since_replay(self) -> int:
        return self.attempts - self.retry_attempt_offset


type WorkflowRunner = Callable[[Job], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class OutboxDelivery:
    event_id: int
    job_id: str
    attempt: int
    destination: Literal["request", "dead_letter", "response"] = "request"


@dataclass(frozen=True)
class ReconciledDispatch:
    event_id: int
    job_id: str
    replaces_event_id: int


@dataclass(frozen=True)
class PipelineBacklog:
    old_queued_jobs: int
    oldest_queued_seconds: float
    stuck_outbox_events: int
    oldest_outbox_seconds: float


type ReplayResult = Literal["replayed", "already_replayed", "unavailable"]


@dataclass(frozen=True)
class LeaseRecovery:
    job_id: str
    workflow_id: str
    workflow_version: int
    attempt: int
    attempt_in_run: int
    status: Literal["queued", "failed"]


class WorkflowStore(Protocol):
    def get_workflow(self, workflow_id: str, version: int) -> WorkflowSpec | None: ...
    def publish_workflow(self, spec: WorkflowSpec) -> bool: ...


class JobStore(WorkflowStore, Protocol):
    def submit(
        self,
        workflow_id: str,
        workflow_version: int,
        inputs: dict,
        *,
        idempotency_key: str | None = None,
        published: bool = False,
    ) -> Job: ...
    def get(self, job_id: str) -> Job | None: ...
    def claim(self, job_id: str, lease_seconds: int) -> Job | None: ...
    def renew(self, job: Job, lease_seconds: int) -> bool: ...
    def complete(self, job: Job, result: dict) -> bool: ...
    def fail(self, job: Job, error: str, *, dead_letter: bool = False) -> bool: ...
    def schedule_retry(self, job: Job, delay_seconds: float) -> bool: ...
    def load_checkpoints(self, job: Job, definition_digest: str) -> dict[str, StepOutput]: ...
    def save_checkpoint(
        self, job: Job, definition_digest: str, step_id: str, output: StepOutput
    ) -> bool: ...
    def recover_expired(
        self, max_attempts: int = DEFAULT_WORKER_RETRY.max_attempts
    ) -> list[LeaseRecovery]: ...
    def claim_outbox(
        self,
        *,
        include_dead_letters: bool = False,
        include_responses: bool = False,
        lease_seconds: int = DEFAULT_DISPATCH.outbox_lease_seconds,
    ) -> OutboxDelivery | None: ...
    def mark_published(self, delivery: OutboxDelivery) -> bool: ...
    def replay_dead_letter(self, message: DeadLetterMessage) -> ReplayResult: ...
    def reconcile_dispatches(self, pickup_timeout_seconds: int) -> list[ReconciledDispatch]: ...
    def pipeline_backlog(
        self, queued_age_seconds: int, outbox_age_seconds: int
    ) -> PipelineBacklog: ...
