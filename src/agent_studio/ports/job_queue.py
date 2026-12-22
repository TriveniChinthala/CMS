from dataclasses import dataclass
from typing import Literal, Protocol

from pydantic import Field

from agent_studio.contracts.base import ContractModel


class JobQueueMessage(ContractModel):
    job_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


@dataclass(frozen=True)
class JobDelivery:
    job_id: str
    receipt: str


class DeadLetterMessage(JobQueueMessage):
    event_id: int = Field(ge=1, le=9223372036854775807, strict=True)


@dataclass(frozen=True)
class DeadLetterDelivery:
    message: DeadLetterMessage
    receipt: str


class CompletionMessage(JobQueueMessage):
    type: Literal["job.completed"] = "job.completed"
    event_id: str = Field(pattern=r"^[1-9][0-9]{0,18}$")


class ResponseQueue(Protocol):
    async def publish(self, message: CompletionMessage) -> None: ...


class JobQueue(Protocol):
    async def publish(self, job_id: str) -> None: ...

    async def receive(self) -> JobDelivery | None:
        """Return one usable delivery, or None if there is no usable message."""
        ...

    async def acknowledge(self, delivery: JobDelivery) -> None: ...


class DeadLetterQueue(Protocol):
    async def publish(self, message: DeadLetterMessage) -> None: ...
    async def receive(self) -> DeadLetterDelivery | None: ...
    async def acknowledge(self, delivery: DeadLetterDelivery) -> None: ...
