from typing import Any, Protocol, runtime_checkable

from pydantic import Field

from agent_studio.contracts.base import ContractModel


class LLMRequest(ContractModel):
    """`instructions` are trusted prompt text. `untrusted_data` is document content.

    Adapters must pass `untrusted_data` clearly delimited as data, never as instructions.
    `model_alias` is a logical name (for example "default-large"), not a provider model id.
    """

    model_alias: str
    instructions: str
    untrusted_data: str = ""
    output_schema: dict[str, Any] | None = None
    max_tokens: int = Field(default=2000, ge=1)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)
    prompt_ref: str | None = None
    prompt_variables: dict[str, str] | None = None
    strict_structured_retry: bool = False


class LLMResponse(ContractModel):
    text: str
    parsed: dict[str, Any] | list[Any] | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    model: str | None = None
    stop_reason: str | None = None


@runtime_checkable
class LLMPort(Protocol):
    async def generate(self, request: LLMRequest) -> LLMResponse: ...
