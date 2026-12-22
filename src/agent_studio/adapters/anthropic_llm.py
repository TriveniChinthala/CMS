import json
from collections.abc import Mapping
from copy import deepcopy

from anthropic import (
    APIConnectionError,
    APIError,
    APIStatusError,
    APITimeoutError,
    AsyncAnthropic,
    transform_schema,
)
from pydantic import SecretStr

from agent_studio.core.exceptions import (
    RetryableToolOutputError,
    ToolInputError,
    ToolOutputError,
    ToolTimeoutError,
)
from agent_studio.ports.llm import LLMRequest, LLMResponse


class AnthropicLLM:
    def __init__(self, api_key: SecretStr, model_aliases: Mapping[str, str]) -> None:
        self._api_key = api_key
        self._model_aliases = dict(model_aliases)

    async def generate(self, request: LLMRequest) -> LLMResponse:
        model = self._model_aliases.get(request.model_alias, "").strip()
        if not model:
            raise ToolInputError(
                f"Unknown Anthropic model alias {request.model_alias!r}. "
                "Configure AGENT_STUDIO_ANTHROPIC_MODEL_ALIASES."
            )
        if request.temperature != 0:
            raise ToolInputError("Anthropic Messages does not accept a temperature override")

        params = {}
        if request.output_schema is not None:
            params["output_config"] = {
                "format": {
                    "type": "json_schema",
                    "schema": transform_schema(deepcopy(request.output_schema)),
                }
            }

        try:
            async with AsyncAnthropic(
                api_key=self._api_key.get_secret_value(), timeout=60.0, max_retries=2
            ) as client:
                response = await client.messages.create(
                    model=model,
                    max_tokens=request.max_tokens,
                    system=request.instructions,
                    messages=[
                        {
                            "role": "user",
                            "content": json.dumps(
                                {"untrusted_data": request.untrusted_data}, ensure_ascii=False
                            ),
                        }
                    ],
                    **params,
                )
        except APITimeoutError:
            raise ToolTimeoutError("Anthropic request timed out") from None
        except APIConnectionError:
            raise RetryableToolOutputError("Anthropic connection failed") from None
        except APIStatusError as exc:
            if exc.status_code in {408, 409, 429} or 500 <= exc.status_code <= 599:
                raise RetryableToolOutputError(
                    f"Anthropic request failed with HTTP {exc.status_code}"
                ) from None
            raise ToolOutputError(f"Anthropic request failed with HTTP {exc.status_code}") from None
        except APIError:
            raise ToolOutputError("Anthropic request failed") from None

        if response.stop_reason == "max_tokens":
            raise ToolOutputError("Anthropic response was truncated at the output token limit")
        if response.stop_reason == "refusal":
            raise ToolOutputError("Anthropic refused the request")
        if response.stop_reason != "end_turn":
            raise ToolOutputError("Anthropic did not complete the response")

        text = "".join(block.text for block in response.content if block.type == "text")
        if not text.strip():
            raise ToolOutputError("Anthropic returned no text")
        parsed = None
        if request.output_schema is not None:
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                raise ToolOutputError("Anthropic returned invalid structured JSON") from None
            if not isinstance(parsed, dict):
                raise ToolOutputError("Anthropic structured output must be a JSON object")

        return LLMResponse(
            text=text,
            parsed=parsed,
            input_tokens=response.usage.input_tokens,
            output_tokens=response.usage.output_tokens,
            model=response.model,
        )
