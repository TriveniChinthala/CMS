import asyncio
import json

from pydantic import BaseModel

from agent_studio.core.exceptions import ToolTimeoutError
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import BaseTool, ToolContext


def validate_tool_output(
    tool: BaseTool, output: dict, *, from_checkpoint: bool = False
) -> BaseModel:
    if from_checkpoint:
        # JSON mode accepts the serialized forms of tuples, enums, and other contract types.
        return tool.output_type().model_validate_json(
            json.dumps(output, allow_nan=False), strict=True
        )
    return tool.validate_output(output)


async def execute_tool(
    registry: ToolRegistry, name: str, version: str, inputs: dict, context: ToolContext
) -> BaseModel:
    """Run one tool: validate input, enforce timeout, validate output."""
    tool = registry.get(name, version)
    try:
        return await asyncio.wait_for(
            tool.invoke(context.config, inputs, context), tool.timeout_seconds
        )
    except TimeoutError:
        raise ToolTimeoutError(f"{name}@{version} exceeded {tool.timeout_seconds}s") from None
