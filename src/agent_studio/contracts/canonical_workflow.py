"""Serialized CMS workflow format, kept separate from published legacy definitions."""

import json
from functools import cache
from importlib.resources import files
from typing import Any, Literal

from jsonschema import Draft202012Validator
from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.workflow import StepSpec, WorkflowSpec


@cache
def _validator() -> Draft202012Validator:
    schema = files("agent_studio.contracts").joinpath("agent-spec.schema.json")
    return Draft202012Validator(json.loads(schema.read_text(encoding="utf-8")))


FOR_EACH_MAX_ITEMS = 100
CONTROL_STEP_TYPES = frozenset({"for_each", "collect"})


class CanonicalStepSpec(ContractModel):
    id: str
    tool: str = Field(alias="type")
    version: str | None = Field(default=None, alias="tool_version")
    inputs: dict[str, Any] | str = Field(default_factory=dict, alias="input")
    config: dict[str, Any] = Field(default_factory=dict)
    when: bool | str | None = None
    for_each: str | None = None
    steps: list["CanonicalStepSpec"] | None = None
    output: dict[str, Any] | str | None = None
    on_error: Literal["fail", "skip_item"] = "fail"

    @model_validator(mode="after")
    def _validate_control_step(self) -> "CanonicalStepSpec":
        if self.tool == "for_each":
            if not self.for_each:
                raise ValueError("for_each step requires a 'for_each' array binding")
            if not self.steps:
                raise ValueError("for_each step requires at least one child step")
            if len({child.id for child in self.steps}) != len(self.steps):
                raise ValueError("duplicate child step id inside for_each")
            if any(child.tool == "for_each" for child in self.steps):
                raise ValueError("nested for_each groups are not supported")
            if self.output is None:
                raise ValueError("for_each step requires an 'output' mapping or reference")
        elif self.tool == "collect":
            if self.for_each is not None or self.steps is not None:
                raise ValueError("collect step cannot declare for_each or steps")
        else:
            if not self.version:
                raise ValueError(f"tool step '{self.id}' requires 'tool_version'")
            if self.for_each is not None or self.steps is not None or self.output is not None:
                raise ValueError(f"tool step '{self.id}' cannot declare for_each/steps/output")
        return self


class CanonicalWorkflowSpec(ContractModel):
    id: str = Field(alias="agent")
    schema_version: Literal[1]
    version: int
    description: str | None = None
    trigger: dict[str, Any]
    inputs: dict[str, str]
    steps: list[CanonicalStepSpec]
    output: dict[str, Any] | str = Field(alias="outputs")

    @model_validator(mode="before")
    @classmethod
    def _validate_wire_format(cls, value: Any) -> Any:
        try:
            json.dumps(value, allow_nan=False)
        except (ValueError, TypeError, RecursionError):
            raise ValueError("Workflow must use finite JSON-compatible data") from None
        if error := next(_validator().iter_errors(value), None):
            path = ".".join(map(str, error.absolute_path)) or "<root>"
            raise ValueError(f"{path}: violates the canonical workflow schema ({error.validator})")
        return value

    @model_validator(mode="after")
    def _unique_steps(self) -> "CanonicalWorkflowSpec":
        if len({step.id for step in self.steps}) != len(self.steps):
            raise ValueError("duplicate step id")
        return self


type WorkflowDefinition = WorkflowSpec | CanonicalWorkflowSpec
type WorkflowStep = StepSpec | CanonicalStepSpec
