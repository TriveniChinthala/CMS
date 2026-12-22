"""Resolve and validate provider bindings against a shared job's exact pins."""

import json
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass
from hashlib import sha256
from uuid import UUID

from agent_studio.core.exceptions import ToolConfigError
from agent_studio.ports.llm import LLMPort, LLMRequest, LLMResponse


@dataclass(frozen=True)
class ModelPin:
    row_id: UUID
    tenant_id: int | None
    alias: str
    version: int
    provider: str
    model_id: str
    max_tokens_limit: int | None


@dataclass(frozen=True)
class PromptPin:
    row_id: UUID
    tenant_id: int | None
    key: str
    version: int
    prompt_sha256: str


@dataclass(frozen=True)
class PromptRevision:
    pin: PromptPin
    text: str


@dataclass(frozen=True)
class BindingScope:
    tenant_id: int
    job_id: str
    agent_version_id: UUID


type StepProviderFactory = Callable[[str, ModelPin, PromptPin | None], LLMPort]


class PinnedProviderBinding(LLMPort):
    """Use exact revisions and the provider authorized for each workflow step."""

    def __init__(
        self,
        scope: BindingScope,
        model_pins: Mapping[str, ModelPin],
        prompt_pins: Mapping[str, PromptPin],
        model_rows: Mapping[UUID, ModelPin],
        prompt_rows: Mapping[UUID, PromptRevision],
        providers: Mapping[tuple[int, str, str], LLMPort],
        step_provider_factory: StepProviderFactory | None = None,
    ) -> None:
        if not scope.job_id or scope.tenant_id < 1:
            raise ToolConfigError("Invalid pinned job scope")
        self.scope = scope
        self._step_provider_factory = step_provider_factory
        self._models = {}
        for alias, pin in model_pins.items():
            if (
                alias != pin.alias
                or pin.version < 1
                or pin.tenant_id not in {None, scope.tenant_id}
                or model_rows.get(pin.row_id) != pin
            ):
                raise ToolConfigError("Pinned model is unavailable or does not match")
            provider = providers.get((scope.tenant_id, pin.provider, pin.model_id))
            if provider is None and step_provider_factory is None:
                raise ToolConfigError("Pinned provider is unavailable for this tenant")
            self._models[alias] = (pin, provider)

        self._prompts = {}
        self._prompt_pins = dict(prompt_pins)
        for key, pin in prompt_pins.items():
            row = prompt_rows.get(pin.row_id)
            if (
                key != pin.key
                or pin.version < 1
                or pin.tenant_id not in {None, scope.tenant_id}
                or row is None
                or row.pin != pin
                or sha256(row.text.encode("utf-8")).hexdigest() != pin.prompt_sha256
            ):
                raise ToolConfigError("Pinned prompt is unavailable or does not match")
            self._prompts[key] = row.text
        pins = {
            "scope": asdict(scope),
            "models": {alias: asdict(pin) for alias, pin in model_pins.items()},
            "prompts": {key: asdict(pin) for key, pin in prompt_pins.items()},
        }
        encoded = json.dumps(pins, sort_keys=True, separators=(",", ":"), default=str)
        self.fingerprint = sha256(encoded.encode("utf-8")).hexdigest()

    def prompt_text(self, scope: BindingScope, key: str) -> str:
        if scope != self.scope or key not in self._prompts:
            raise ToolConfigError("Prompt unavailable for this job")
        return self._prompts[key]

    async def generate(self, request: LLMRequest) -> LLMResponse:
        return await self._generate(request, None)

    def for_step(self, step_id: str) -> LLMPort:
        if self._step_provider_factory is None:
            return self
        return _StepProvider(self, step_id, self._step_provider_factory)

    async def _generate(self, request: LLMRequest, get_provider: Callable[[ModelPin, PromptPin | None], LLMPort] | None) -> LLMResponse:
        binding = self._models.get(request.model_alias)
        if binding is None:
            raise ToolConfigError("Model alias was not pinned")
        pin, provider = binding
        if request.prompt_ref and request.prompt_ref not in self._prompts:
            raise ToolConfigError("Prompt reference was not pinned")
        if pin.max_tokens_limit is not None and request.max_tokens > pin.max_tokens_limit:
            raise ToolConfigError("Request exceeds the pinned model token limit")
        if get_provider is not None:
            provider = get_provider(pin, self._prompt_pins.get(request.prompt_ref or ""))
        if provider is None:
            raise ToolConfigError("CMS completion requires a bound workflow step")
        return await provider.generate(request)


class _StepProvider(LLMPort):
    def __init__(self, binding: PinnedProviderBinding, step_id: str, factory: StepProviderFactory) -> None:
        self._binding = binding
        self._step_id = step_id
        self._factory = factory
        self._ports: dict[tuple[ModelPin, PromptPin | None], LLMPort] = {}

    def _port(self, model: ModelPin, prompt: PromptPin | None) -> LLMPort:
        key = (model, prompt)
        if key not in self._ports:
            self._ports[key] = self._factory(self._step_id, model, prompt)
        return self._ports[key]

    async def generate(self, request: LLMRequest) -> LLMResponse:
        return await self._binding._generate(request, self._port)
