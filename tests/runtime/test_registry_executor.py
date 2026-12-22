import asyncio

import pytest

from agent_studio.contracts.base import ContractModel
from agent_studio.core.exceptions import (
    DuplicateToolError,
    InvalidToolError,
    ToolInputError,
    ToolNotFoundError,
    ToolOutputError,
    ToolTimeoutError,
)
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import Tool, ToolContext


class Payload(ContractModel):
    text: str


class Echo(Tool):
    name = "test.echo"
    version = "1.0.0"
    description = "Returns its input"
    input_schema = Payload
    output_schema = Payload

    async def execute(self, inputs, context):
        return inputs


class Slow(Echo):
    name = "test.slow"
    timeout_seconds = 0.05

    async def execute(self, inputs, context):
        await asyncio.sleep(1)
        return inputs


class Wrong(Echo):
    name = "test.wrong"

    async def execute(self, inputs, context):
        return Payload.model_construct(other=1)  # wrong shape on purpose


class BadName(Echo):
    name = "NotAGroupName"


ctx = ToolContext(execution_id="t")


def registry_with(*tools):
    registry = ToolRegistry()
    for tool in tools:
        registry.register(tool)
    return registry


def test_registry_basics():
    registry = registry_with(Echo())
    assert registry.keys() == ["test.echo@1.0.0"]
    assert registry.describe()[0]["input_schema"]["properties"]["text"]
    with pytest.raises(DuplicateToolError):
        registry.register(Echo())
    with pytest.raises(ToolNotFoundError):
        registry.get("test.echo", "2.0.0")
    with pytest.raises(InvalidToolError):
        registry.register(BadName())


async def test_executor_success_and_input_validation():
    registry = registry_with(Echo())
    out = await execute_tool(registry, "test.echo", "1.0.0", {"text": "ok"}, ctx)
    assert out.text == "ok"
    with pytest.raises(ToolInputError):
        await execute_tool(registry, "test.echo", "1.0.0", {}, ctx)
    with pytest.raises(ToolInputError):
        await execute_tool(registry, "test.echo", "1.0.0", {"text": "x", "extra": 1}, ctx)


async def test_executor_timeout_and_output_validation():
    registry = registry_with(Slow(), Wrong())
    with pytest.raises(ToolTimeoutError):
        await execute_tool(registry, "test.slow", "1.0.0", {"text": "x"}, ctx)
    with pytest.raises(ToolOutputError):
        await execute_tool(registry, "test.wrong", "1.0.0", {"text": "x"}, ctx)


def test_context_requires_ports():
    with pytest.raises(Exception, match="LLM"):
        ctx.require_llm()
