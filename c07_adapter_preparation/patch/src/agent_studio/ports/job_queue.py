from dataclasses import dataclass
from typing import Literal, Protocol
from uuid import UUID

from agent_studio.contracts.base import ContractModel
from pydantic import Field


class JobQueueMessage(ContractModel):
    """Canonical CMS envelope. The durable outbox supplies both stable UUIDs."""

    event_id: UUID
    job_id: UUID
    type: Literal["start", "resume", "done"]


@dataclass(frozen=True)
class JobDelivery:
    job_id: str
    receipt: str
    event_id: str
    type: Literal["start", "resume"]


class CompletionMessage(JobQueueMessage):
    type: Literal["done"] = "done"


# Existing branch-specific DLQ types are retained, not adopted as the CMS contract.
class DeadLetterMessage(ContractModel):
    job_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
    event_id: int = Field(ge=1, le=9223372036854775807, strict=True)


@dataclass(frozen=True)
class DeadLetterDelivery:
    message: DeadLetterMessage
    receipt: str


class ResponseQueue(Protocol):
    async def publish(self, message: CompletionMessage) -> None: ...


class JobQueue(Protocol):
    async def publish(self, message: JobQueueMessage) -> None: ...
    async def receive(self) -> JobDelivery | None: ...
    async def acknowledge(
        self, delivery: JobDelivery, *, durable_processing_confirmed: bool
    ) -> None: ...
    async def extend_visibility(self, delivery: JobDelivery, seconds: int) -> None: ...


class DeadLetterQueue(Protocol):
    async def publish(self, message: DeadLetterMessage) -> None: ...
    async def receive(self) -> DeadLetterDelivery | None: ...
    async def acknowledge(self, delivery: DeadLetterDelivery) -> None: ...
