"""Pydantic models for the `llm_task` reusable tool."""

from __future__ import annotations

from typing import Any

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel


class LlmTaskConfig(ContractModel):
    """Configuration for `llm_task`."""

    model_alias: str = Field(default="default-large", min_length=1)
    prompt_ref: str | None = None
    system_prompt: str | None = None
    prompt_registry: dict[str, str] = Field(default_factory=dict)
    output_schema: dict[str, Any] | None = None
    max_tokens: int = Field(default=2000, ge=1, le=16384)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)
    max_retries: int = Field(default=2, ge=0, le=5)
    retry_on_invalid_json: bool = True
    retry_backoff_seconds: float = Field(default=0.0, ge=0.0, le=10.0)

    @model_validator(mode="after")
    def _check_prompt_source(self) -> LlmTaskConfig:
        if not (self.system_prompt and self.system_prompt.strip()) and not (
            self.prompt_ref and self.prompt_ref.strip()
        ):
            raise ValueError("Provide either `system_prompt` or `prompt_ref`")
        return self


class LlmTaskInput(ContractModel):
    """Input payload for `llm_task`. `data` is always framed as untrusted data."""

    data: Any
    variables: dict[str, Any] = Field(default_factory=dict)


class LlmTaskOutput(ContractModel):
    """Validated structured output and token telemetry from `llm_task`."""

    text: str
    parsed: dict[str, Any] | list[Any] | None = None
    model: str | None = None
    model_alias: str
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    attempts: int = Field(default=1, ge=1)
