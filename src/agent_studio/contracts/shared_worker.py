"""Shared CMS worker transport and claim records."""

import json
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

from pydantic import Field, field_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.ports.job_store import Job


class SharedEvent(ContractModel):
    event_id: UUID
    job_id: UUID
    type: Literal["start", "resume", "done"]

    @field_validator("event_id", "job_id", mode="before")
    @classmethod
    def _canonical_uuid(cls, value):
        if isinstance(value, UUID):
            return value
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError("Event identifiers must be canonical UUID strings")
        return value

    @classmethod
    def from_wire(cls, body: str) -> "SharedEvent":
        if len(body) > 512:
            raise ValueError("Event envelope is too large")

        def unique(pairs):
            fields = dict(pairs)
            if len(fields) != len(pairs):
                raise ValueError("Event envelope contains duplicate fields")
            return fields

        return cls.model_validate(json.loads(body, object_pairs_hook=unique))


@dataclass(frozen=True)
class SharedDelivery:
    body: str
    receipt: str


class SharedJob(Job):
    tenant_id: int = Field(gt=0)
    agent_id: UUID
    agent_version_id: UUID
    document_id: int | None
    document_version_id: int | None
    lease_token: UUID
    fencing_token: int = Field(gt=0)
    max_attempts: int = Field(ge=1)
    input_manifest: dict[str, Any]
    inputs_ref: str | None
    pinned: dict[str, Any]
