"""Provider-agnostic async LLM client.

The concrete provider is chosen by :func:`build_llm_client` based on which API
key is present in the environment: Azure OpenAI if its key (and endpoint) are
set, else OpenAI. Both implementations satisfy the :class:`LLMClient` protocol
so callers (the classifier and every agent) are provider-blind.

The underlying SDK client is created lazily on first use and may be injected for
testing, so constructing a client never performs network I/O.
"""

from __future__ import annotations

import contextvars
import logging
from typing import Any, Protocol, runtime_checkable

from mlr_backend.core.config import Settings

log = logging.getLogger(__name__)

_DEFAULT_MAX_RETRIES = 2

# Per-review token tally. A ContextVar (not a client attribute) so concurrent
# reviews don't mix; asyncio.gather child tasks inherit the same dict reference.
_token_usage: contextvars.ContextVar[dict[str, int] | None] = contextvars.ContextVar(
    "llm_token_usage", default=None
)


def reset_token_usage() -> None:
    """Start a fresh token tally for the current review (call once per run)."""
    _token_usage.set({"input": 0, "output": 0})


def get_token_usage() -> dict[str, int]:
    """Return the current review's input/output/total token counts."""
    usage = _token_usage.get() or {"input": 0, "output": 0}
    return {**usage, "total": usage["input"] + usage["output"]}


def snapshot_token_usage() -> dict[str, int]:
    """Return a snapshot copy of current cumulative token counts."""
    usage = _token_usage.get() or {"input": 0, "output": 0}
    return dict(usage)


def diff_token_usage(before: dict[str, int]) -> dict[str, int]:
    """Return the token usage delta since the snapshot."""
    after = snapshot_token_usage()
    inp = max(0, after.get("input", 0) - before.get("input", 0))
    out = max(0, after.get("output", 0) - before.get("output", 0))
    return {"input": inp, "output": out, "total": inp + out}


def _record_usage(response: Any) -> None:
    """Add one response's prompt/completion tokens to the active tally (if any)."""
    usage = _token_usage.get()
    api_usage = getattr(response, "usage", None)
    if usage is None or api_usage is None:
        return
    usage["input"] += getattr(api_usage, "prompt_tokens", 0) or 0
    usage["output"] += getattr(api_usage, "completion_tokens", 0) or 0


@runtime_checkable
class LLMClient(Protocol):
    """Minimal async chat interface used across the backend."""

    async def complete(
        self,
        system: str,
        user: str,
        *,
        json_mode: bool = False,
        temperature: float = 0.0,
        seed: int | None = None,
    ) -> str:
        """Return the model's text completion for the given messages."""
        ...


async def _chat(
    client: Any,
    model: str,
    system: str,
    user: str,
    json_mode: bool,
    temperature: float | None,
    seed: int | None,
) -> str:
    """Issue one chat completion and return the message content.

    ``temperature`` is omitted entirely when ``None`` - required for OpenAI
    o-series reasoning models (o1/o3/o4-mini), which only accept the default.
    ``seed`` is passed through when set (best-effort reproducibility).
    """
    kwargs: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
    }
    if temperature is not None:
        kwargs["temperature"] = temperature
    if seed is not None:
        kwargs["seed"] = seed
    if json_mode:
        kwargs["response_format"] = {"type": "json_object"}

    response = await client.chat.completions.create(**kwargs)
    _record_usage(response)
    return response.choices[0].message.content or ""


def _is_temperature_unsupported_error(exc: Exception) -> bool:
    """True if an API error indicates the model rejects a custom temperature."""
    msg = str(exc).lower()
    return "temperature" in msg and (
        "does not support" in msg or "unsupported" in msg
    )


async def _complete_with_temperature_fallback(
    holder: Any,
    sdk_client: Any,
    model: str,
    system: str,
    user: str,
    json_mode: bool,
    temperature: float,
    seed: int | None,
) -> str:
    """Call ``_chat``; if the model rejects ``temperature``, retry without it.

    Reasoning models (o-series) only allow the default temperature. On the first
    such rejection we drop the parameter and remember it on ``holder`` so later
    calls skip it outright - no fragile model-name matching required.
    """
    temp = None if getattr(holder, "_omit_temperature", False) else temperature
    try:
        return await _chat(sdk_client, model, system, user, json_mode, temp, seed)
    except Exception as exc:  # noqa: BLE001 - inspect + selectively retry
        already_omitting = getattr(holder, "_omit_temperature", False)
        if not already_omitting and _is_temperature_unsupported_error(exc):
            holder._omit_temperature = True
            log.warning(
                "Model %r rejects a custom temperature; retrying without it.", model
            )
            return await _chat(sdk_client, model, system, user, json_mode, None, seed)
        raise


class OpenAIClient:
    """:class:`LLMClient` backed by the OpenAI API."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        max_retries: int = _DEFAULT_MAX_RETRIES,
        client: Any | None = None,
    ) -> None:
        self._api_key = api_key
        self._model = model
        self._max_retries = max_retries
        self._client = client
        self._omit_temperature = False

    def _ensure_client(self) -> Any:
        if self._client is None:
            from openai import AsyncOpenAI

            # The SDK handles retries (with exponential backoff).
            self._client = AsyncOpenAI(
                api_key=self._api_key, max_retries=self._max_retries
            )
        return self._client

    async def complete(
        self,
        system: str,
        user: str,
        *,
        json_mode: bool = False,
        temperature: float = 0.0,
        seed: int | None = None,
    ) -> str:
        return await _complete_with_temperature_fallback(
            self, self._ensure_client(), self._model, system, user,
            json_mode, temperature, seed,
        )


class AzureOpenAIClient:
    """:class:`LLMClient` backed by Azure OpenAI."""

    def __init__(
        self,
        api_key: str,
        endpoint: str,
        deployment: str,
        *,
        api_version: str = "2024-06-01",
        max_retries: int = _DEFAULT_MAX_RETRIES,
        client: Any | None = None,
    ) -> None:
        self._api_key = api_key
        self._endpoint = endpoint
        self._deployment = deployment
        self._api_version = api_version
        self._max_retries = max_retries
        self._client = client
        self._omit_temperature = False

    def _ensure_client(self) -> Any:
        if self._client is None:
            from openai import AsyncAzureOpenAI

            # The SDK handles retries (with exponential backoff).
            self._client = AsyncAzureOpenAI(
                api_key=self._api_key,
                azure_endpoint=self._endpoint,
                api_version=self._api_version,
                max_retries=self._max_retries,
            )
        return self._client

    async def complete(
        self,
        system: str,
        user: str,
        *,
        json_mode: bool = False,
        temperature: float = 0.0,
        seed: int | None = None,
    ) -> str:
        # For Azure the "model" is the deployment name.
        return await _complete_with_temperature_fallback(
            self,
            self._ensure_client(),
            self._deployment,
            system,
            user,
            json_mode,
            temperature,
            seed,
        )


def build_llm_client(settings: Settings, model: str | None = None) -> LLMClient:
    """Select and construct the LLM client from ``settings``.

    Azure is used when ``azure_openai_api_key`` (+ endpoint) are set; otherwise
    OpenAI. ``llm_provider`` may force a specific provider ("azure"/"openai") or
    "auto" (default). Raises ``ValueError`` if the chosen provider is not
    configured.
    """
    provider = (settings.llm_provider or "auto").lower()
    has_azure = bool(settings.azure_openai_api_key and settings.azure_openai_endpoint)
    has_openai = bool(settings.openai_api_key)

    use_azure = provider == "azure" or (provider == "auto" and has_azure)
    use_openai = provider == "openai" or (
        provider == "auto" and has_openai and not use_azure
    )

    if use_azure:
        if not has_azure:
            raise ValueError(
                "Azure OpenAI selected but AZURE_OPENAI_API_KEY and "
                "AZURE_OPENAI_ENDPOINT are not both set."
            )
        deployment = model or settings.azure_openai_deployment or settings.llm_model
        log.info("LLM client: Azure OpenAI (deployment=%s)", deployment)
        return AzureOpenAIClient(
            api_key=settings.azure_openai_api_key,
            endpoint=settings.azure_openai_endpoint,
            deployment=deployment,
            api_version=settings.azure_openai_api_version,
            max_retries=settings.llm_max_retries,
        )

    if use_openai:
        if not has_openai:
            raise ValueError("OpenAI selected but OPENAI_API_KEY is not set.")
        chosen = model or settings.llm_model
        log.info("LLM client: OpenAI (model=%s)", chosen)
        return OpenAIClient(
            api_key=settings.openai_api_key,
            model=chosen,
            max_retries=settings.llm_max_retries,
        )

    raise ValueError(
        "No LLM provider configured: set OPENAI_API_KEY, or "
        "AZURE_OPENAI_API_KEY + AZURE_OPENAI_ENDPOINT."
    )
