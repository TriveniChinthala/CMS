"""Workflow specification: the format of workflows/*.yaml.

References use `${input.<name>}` and `${steps.<step_id>.output[.<field>]}`.
The spec can only name registered tools. It never contains code, URLs or file paths.
"""

import re
from typing import Any

from pydantic import Field, field_validator, model_validator

from agent_studio.contracts.base import ContractModel

REF_PATTERN = re.compile(r"\$\{([^}]*)\}")
_ID = re.compile(r"^[a-z][a-z0-9_]*$")
_TOOL = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
_SEMVER = re.compile(r"^\d+\.\d+\.\d+$")

type StepOutput = dict[str, Any] | None  # None is a checkpoint for a skipped step.


def extract_refs(value: Any) -> list[str]:
    """Return every `${...}` reference (without the wrapper) found in a value."""
    if isinstance(value, str):
        return [m.strip() for m in REF_PATTERN.findall(value)]
    if isinstance(value, dict):
        return [r for v in value.values() for r in extract_refs(v)]
    if isinstance(value, list):
        return [r for v in value for r in extract_refs(v)]
    return []


class RetryPolicy(ContractModel):
    max_attempts: int = Field(default=1, ge=1, le=5)


class StepSpec(ContractModel):
    id: str
    tool: str
    version: str
    inputs: dict[str, Any] = Field(default_factory=dict)
    config: dict[str, Any] = Field(default_factory=dict)
    when: bool | str | None = None
    retry: RetryPolicy = Field(default_factory=RetryPolicy)

    @field_validator("id")
    @classmethod
    def _valid_id(cls, v: str) -> str:
        if not _ID.match(v):
            raise ValueError("step id must be lowercase letters, digits and underscores")
        return v

    @field_validator("tool")
    @classmethod
    def _valid_tool(cls, v: str) -> str:
        if not _TOOL.match(v):
            raise ValueError("tool must look like 'group.name'")
        return v

    @field_validator("version")
    @classmethod
    def _valid_version(cls, v: str) -> str:
        if not _SEMVER.match(v):
            raise ValueError("tool version must be exact, like 1.0.0")
        return v


class WorkflowSpec(ContractModel):
    id: str
    version: int = Field(ge=1)
    description: str | None = None
    inputs: dict[str, str] = Field(description="input name -> contract type name")
    steps: list[StepSpec] = Field(min_length=1)
    output: Any

    @model_validator(mode="after")
    def _check_references(self) -> "WorkflowSpec":
        step_ids = [s.id for s in self.steps]
        if len(set(step_ids)) != len(step_ids):
            raise ValueError("duplicate step id")
        earlier: set[str] = set()
        for step in self.steps:
            for ref in extract_refs(step.inputs) + extract_refs(step.when):
                self._check_ref(ref, earlier, f"step '{step.id}'")
            earlier.add(step.id)
        for ref in extract_refs(self.output):
            self._check_ref(ref, earlier, "output")
        return self

    def _check_ref(self, ref: str, earlier: set[str], where: str) -> None:
        parts = ref.split(".")
        if parts[0] == "input" and len(parts) >= 2 and parts[1] in self.inputs:
            return
        if parts[0] == "steps" and len(parts) >= 3 and parts[2] == "output" and parts[1] in earlier:
            return
        raise ValueError(f"{where}: invalid or forward reference '${{{ref}}}'")


class WorkflowSuspended:
    """The workflow persisted a waiting state and produced no terminal result."""
