import json
import secrets

import pytest

from agent_studio.bootstrap import build_llm
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import RetryableToolOutputError, ToolInputError, ToolOutputError
from agent_studio.ports.llm import LLMRequest
from tests.anthropic_transport import messages_fixture, mock_messages_api


@pytest.fixture
def sample(monkeypatch):
    pytest.importorskip("anthropic")
    fixture = messages_fixture()
    api_key = secrets.token_urlsafe(32)
    monkeypatch.setenv("AGENT_STUDIO_ANTHROPIC_API_KEY", api_key)
    monkeypatch.setenv(
        "AGENT_STUDIO_ANTHROPIC_MODEL_ALIASES",
        json.dumps({fixture["request"]["model_alias"]: fixture["message"]["model"]}),
    )
    return fixture, api_key


def test_anthropic_is_disabled_without_an_api_key():
    assert build_llm(Settings(anthropic_api_key=None, _env_file=None)) is None


async def test_http_request_uses_environment_key_alias_and_structured_output(sample):
    fixture, api_key = sample
    adapter = build_llm(Settings(_env_file=None))
    assert adapter is not None
    request = LLMRequest.model_validate(fixture["request"])
    with mock_messages_api([(200, fixture["message"])], api_key) as sent:
        reply = await adapter.generate(request)

    (body,) = sent
    assert body["model"] == fixture["message"]["model"]
    assert body["max_tokens"] == request.max_tokens
    assert body["system"] == request.instructions
    assert request.untrusted_data not in body["system"]
    (user_message,) = body["messages"]
    assert user_message["role"] == "user"
    assert json.loads(user_message["content"]) == {"untrusted_data": request.untrusted_data}
    output_format = body["output_config"]["format"]
    assert output_format["type"] == "json_schema"
    assert output_format["schema"]["properties"]["label"]["type"] == "string"
    assert output_format["schema"]["additionalProperties"] is False
    assert request.output_schema == fixture["request"]["output_schema"]
    assert "temperature" not in body
    assert reply.parsed == json.loads(fixture["message"]["content"][0]["text"])
    assert reply.model == fixture["message"]["model"]
    assert (reply.input_tokens, reply.output_tokens) == (
        fixture["message"]["usage"]["input_tokens"],
        fixture["message"]["usage"]["output_tokens"],
    )


async def test_unstructured_request_returns_plain_text(sample):
    fixture, api_key = sample
    request = LLMRequest.model_validate({**fixture["request"], "output_schema": None})
    with mock_messages_api([(200, fixture["message"])], api_key) as sent:
        reply = await build_llm(Settings(_env_file=None)).generate(request)

    assert "output_config" not in sent[0]
    assert reply.parsed is None
    assert reply.text == fixture["message"]["content"][0]["text"]


@pytest.mark.parametrize(
    ("variant", "expected_error"),
    [
        ("max_tokens", "truncated"),
        ("refusal", "refused"),
        ("invalid_json", "invalid structured JSON"),
        ("array_json", "must be a JSON object"),
    ],
)
async def test_unusable_anthropic_responses_fail(sample, variant, expected_error):
    fixture, api_key = sample
    message = fixture["message"]
    if variant in {"max_tokens", "refusal"}:
        message["stop_reason"] = variant
    else:
        message["content"][0]["text"] = fixture[variant]
    with mock_messages_api([(200, message)], api_key):
        with pytest.raises(ToolOutputError, match=expected_error):
            await build_llm(Settings(_env_file=None)).generate(
                LLMRequest.model_validate(fixture["request"])
            )


async def test_provider_error_does_not_expose_body_or_key(sample):
    fixture, api_key = sample
    with mock_messages_api([(401, fixture["error"])], api_key):
        with pytest.raises(ToolOutputError, match="HTTP 401") as error:
            await build_llm(Settings(_env_file=None)).generate(
                LLMRequest.model_validate(fixture["request"])
            )
    assert fixture["error"]["error"]["message"] not in str(error.value)
    assert api_key not in str(error.value)


async def test_exhausted_provider_rate_limit_is_retryable_by_the_worker(sample):
    fixture, api_key = sample
    with mock_messages_api([(429, fixture["error"])] * 3, api_key) as requests:
        with pytest.raises(RetryableToolOutputError, match="HTTP 429"):
            await build_llm(Settings(_env_file=None)).generate(
                LLMRequest.model_validate(fixture["request"])
            )
    assert len(requests) == 3


async def test_unknown_alias_cannot_make_a_provider_request(sample):
    fixture, api_key = sample
    request = LLMRequest.model_validate({**fixture["request"], "model_alias": "missing-alias"})
    with mock_messages_api([], api_key) as requests:
        with pytest.raises(ToolInputError, match="Unknown Anthropic model alias"):
            await build_llm(Settings(_env_file=None)).generate(request)
    assert requests == []
