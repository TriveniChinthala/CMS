"""Tests for the provider-agnostic LLM client."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from mlr_backend.core.config import Settings
from mlr_backend.llm.client import (
    AzureOpenAIClient,
    OpenAIClient,
    build_llm_client,
    diff_token_usage,
    get_token_usage,
    reset_token_usage,
    snapshot_token_usage,
)


# --- build_llm_client selection -------------------------------------------


def _settings(**kw) -> Settings:
    base = dict(
        llm_provider="auto",
        openai_api_key=None,
        azure_openai_api_key=None,
        azure_openai_endpoint=None,
        azure_openai_deployment=None,
    )
    base.update(kw)
    return Settings(**base)


def test_build_selects_openai_when_only_openai_key() -> None:
    client = build_llm_client(_settings(openai_api_key="sk-test"))
    assert isinstance(client, OpenAIClient)


def test_build_selects_azure_when_azure_key_present() -> None:
    client = build_llm_client(
        _settings(
            azure_openai_api_key="ak",
            azure_openai_endpoint="https://x.openai.azure.com",
            azure_openai_deployment="gpt-4o",
        )
    )
    assert isinstance(client, AzureOpenAIClient)


def test_build_prefers_azure_when_both_configured() -> None:
    client = build_llm_client(
        _settings(
            openai_api_key="sk-test",
            azure_openai_api_key="ak",
            azure_openai_endpoint="https://x.openai.azure.com",
            azure_openai_deployment="gpt-4o",
        )
    )
    assert isinstance(client, AzureOpenAIClient)


def test_build_raises_when_nothing_configured() -> None:
    with pytest.raises(ValueError):
        build_llm_client(_settings())


# --- OpenAIClient.complete (fake SDK client) ------------------------------


class _FakeCompletions:
    def __init__(self, content: str) -> None:
        self.content = content
        self.calls: list[dict] = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        message = SimpleNamespace(content=self.content)
        return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _fake_sdk(content: str) -> SimpleNamespace:
    completions = _FakeCompletions(content)
    return SimpleNamespace(chat=SimpleNamespace(completions=completions))


async def test_complete_returns_message_content() -> None:
    sdk = _fake_sdk('{"status": "PASS"}')
    client = OpenAIClient(api_key="x", model="gpt-4o", client=sdk)

    out = await client.complete(system="sys", user="usr")

    assert out == '{"status": "PASS"}'
    call = sdk.chat.completions.calls[0]
    assert call["model"] == "gpt-4o"
    assert call["messages"][0] == {"role": "system", "content": "sys"}
    assert call["messages"][1] == {"role": "user", "content": "usr"}


async def test_complete_sets_json_response_format_when_requested() -> None:
    sdk = _fake_sdk("{}")
    client = OpenAIClient(api_key="x", model="gpt-4o", client=sdk)

    await client.complete(system="s", user="u", json_mode=True)

    assert sdk.chat.completions.calls[0]["response_format"] == {"type": "json_object"}


async def test_complete_omits_response_format_when_not_json() -> None:
    sdk = _fake_sdk("plain")
    client = OpenAIClient(api_key="x", model="gpt-4o", client=sdk)

    await client.complete(system="s", user="u")

    assert "response_format" not in sdk.chat.completions.calls[0]


# --- reasoning-model temperature handling (o-series / o4-mini) -------------


class _TempRejectingCompletions:
    """Fake SDK completions that reject any request carrying a temperature,
    mimicking OpenAI o-series models (o1/o3/o4-mini)."""

    def __init__(self, content: str) -> None:
        self.content = content
        self.calls: list[dict] = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        if "temperature" in kwargs:
            raise RuntimeError(
                "Unsupported value: 'temperature' does not support 0.0 with this "
                "model. Only the default (1) value is supported."
            )
        message = SimpleNamespace(content=self.content)
        return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _fake_temp_rejecting_sdk(content: str) -> SimpleNamespace:
    completions = _TempRejectingCompletions(content)
    return SimpleNamespace(chat=SimpleNamespace(completions=completions))


async def test_complete_retries_without_temperature_on_reasoning_model() -> None:
    sdk = _fake_temp_rejecting_sdk('{"ok": true}')
    client = OpenAIClient(api_key="x", model="o4-mini", client=sdk)

    out = await client.complete(system="s", user="u")

    assert out == '{"ok": true}'
    calls = sdk.chat.completions.calls
    # First attempt included temperature (and was rejected); retry omitted it.
    assert "temperature" in calls[0]
    assert "temperature" not in calls[1]


async def test_complete_skips_temperature_after_first_rejection() -> None:
    sdk = _fake_temp_rejecting_sdk("{}")
    client = OpenAIClient(api_key="x", model="o4-mini", client=sdk)

    await client.complete(system="s", user="u")  # triggers the fallback
    await client.complete(system="s", user="u")  # should skip temperature outright

    calls = sdk.chat.completions.calls
    assert "temperature" not in calls[-1]
    # Only one rejected attempt total: the client remembers to omit temperature.
    assert sum(1 for c in calls if "temperature" in c) == 1


def test_token_snapshot_and_diff() -> None:
    reset_token_usage()
    snap1 = snapshot_token_usage()
    assert snap1 == {"input": 0, "output": 0}

    # Simulate token consumption
    from mlr_backend.llm.client import _record_usage
    fake_resp = SimpleNamespace(
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=50)
    )
    _record_usage(fake_resp)

    diff = diff_token_usage(snap1)
    assert diff == {"input": 100, "output": 50, "total": 150}

    total_usage = get_token_usage()
    assert total_usage == {"input": 100, "output": 50, "total": 150}
