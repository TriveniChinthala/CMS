"""Asynchronous BaseTool contract shared across all CMS Agent Studio tools."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import replace
from typing import Any, ClassVar

from pydantic import BaseModel, ValidationError

from agent_studio.contracts.base import ContractModel
from agent_studio.core.exceptions import ToolConfigError, ToolInputError, ToolOutputError
from agent_studio.tools.context import ToolContext as ToolContext


class EmptyConfig(ContractModel):
    """Default empty config model for tools without configuration options."""


class BaseTool(ABC):
    """Base interface implemented by every reusable Python tool."""

    name: ClassVar[str]
    version: ClassVar[str]
    description: ClassVar[str]
    input_model: ClassVar[type[BaseModel]]
    output_model: ClassVar[type[BaseModel]]
    config_model: ClassVar[type[BaseModel] | None] = None
    uses_llm: ClassVar[bool] = False
    timeout_seconds: ClassVar[float] = 300.0
    production_ready: ClassVar[bool] = True
    registration_status: ClassVar[str] = "production_ready"

    @classmethod
    def input_type(cls) -> type[BaseModel]:
        return cls.input_model

    @classmethod
    def output_type(cls) -> type[BaseModel]:
        return cls.output_model

    @classmethod
    def config_type(cls) -> type[BaseModel] | None:
        return cls.config_model

    @classmethod
    def input_schema(cls) -> dict[str, Any]:
        return cls.input_type().model_json_schema()

    @classmethod
    def output_schema(cls) -> dict[str, Any]:
        return cls.output_type().model_json_schema()

    @classmethod
    def config_schema(cls) -> dict[str, Any] | None:
        model = cls.config_type()
        return model.model_json_schema() if model is not None else None

    @classmethod
    def validate_config(
        cls, config: dict[str, Any] | BaseModel | None
    ) -> BaseModel | dict[str, Any] | None:
        model = cls.config_type()
        if model is None:
            if config is not None and config != {}:
                raise ToolConfigError(f"Tool '{cls.name}' does not accept configuration options")
            return None
        raw = {} if config is None else config
        try:
            if isinstance(raw, model):
                return raw
            return model.model_validate(raw)
        except ValidationError:
            raise ToolConfigError(f"Invalid config for {cls.name}@{cls.version}") from None

    @classmethod
    def validate_input(cls, data: dict[str, Any] | BaseModel) -> BaseModel:
        model = cls.input_type()
        try:
            if isinstance(data, model):
                return data
            return model.model_validate(data)
        except ValidationError as exc:
            raise ToolInputError(cls._validation_message("input", exc)) from None

    @classmethod
    def validate_output(cls, result: Any) -> BaseModel:
        try:
            if isinstance(result, BaseModel):
                result = result.model_dump(exclude=set(type(result).model_computed_fields))
            return cls.output_type().model_validate(result)
        except (ValidationError, AttributeError, TypeError) as exc:
            raise ToolOutputError(cls._validation_message("output", exc)) from None

    @classmethod
    def _validation_message(cls, direction: str, error: Exception) -> str:
        return f"Invalid {direction} for {cls.name}@{cls.version}"

    @abstractmethod
    async def run(self, config: Any, data: Any, ctx: ToolContext) -> BaseModel:
        """Execute the tool asynchronously given validated or dict config and input data."""
        raise NotImplementedError

    async def invoke(
        self,
        raw_config: dict[str, Any] | BaseModel | None,
        raw_data: dict[str, Any] | BaseModel,
        ctx: ToolContext,
    ) -> BaseModel:
        """Validate config and input, execute run(), and validate output."""
        validated_config = self.validate_config(raw_config)
        validated_input = self.validate_input(raw_data)
        result = await self.run(validated_config, validated_input, ctx)
        return self.validate_output(result)


class Tool(BaseTool):
    """Compatibility adapter for existing dotted tools and their execute method."""

    input_schema: ClassVar[type[ContractModel]]
    output_schema: ClassVar[type[ContractModel]]
    config_schema: ClassVar[type[ContractModel] | None] = None

    @classmethod
    def input_type(cls) -> type[BaseModel]:
        return cls.input_schema

    @classmethod
    def output_type(cls) -> type[BaseModel]:
        return cls.output_schema

    @classmethod
    def config_type(cls) -> type[BaseModel] | None:
        return cls.config_schema

    @classmethod
    def _validation_message(cls, direction: str, error: Exception) -> str:
        # Preserve the diagnostics existing dotted-tool callers receive.
        return f"{cls.name}@{cls.version} {direction} invalid: {error}"

    @classmethod
    def validate_config(cls, config: dict[str, Any] | BaseModel | None) -> dict[str, Any]:
        # Legacy tools own their direct-call config defaults and parsing.
        if isinstance(config, BaseModel):
            return config.model_dump()
        return {} if config is None else config

    async def run(self, config: dict[str, Any], data: BaseModel, ctx: ToolContext) -> BaseModel:
        result = await self.execute(data, replace(ctx, config=config))
        if not isinstance(result, BaseModel):
            raise ToolOutputError(f"Invalid output from {self.name}@{self.version}")
        return result

    @abstractmethod
    async def execute(self, inputs, context: ToolContext) -> ContractModel:
        """Receive a validated `input_schema` instance, return an `output_schema` instance."""
        raise NotImplementedError
