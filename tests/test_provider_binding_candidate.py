from dataclasses import replace
from hashlib import sha256
from uuid import UUID

import pytest

from agent_studio.core.exceptions import ToolConfigError
from agent_studio.ports.llm import LLMResponse
from agent_studio.tools.catalog.llm_task.models import LlmTaskConfig, LlmTaskInput
from agent_studio.tools.catalog.llm_task.tool import LlmTaskTool
from agent_studio.tools.context import ToolContext
from agent_studio.worker.provider_binding_candidate import (
    BindingScope,
    ModelPin,
    PinnedProviderBinding,
    PromptPin,
    PromptRevision,
)


class DeterministicProvider:
    def __init__(self):
        self.requests = []

    async def generate(self, request):
        self.requests.append(request)
        text = "invalid response" if len(self.requests) == 1 else '{"answer":"fixture"}'
        return LLMResponse(text=text, model="test-model", input_tokens=5, output_tokens=3)


async def test_llm_task_uses_the_pinned_prompt_and_counts_schema_retries():
    scope = BindingScope(17, "synthetic-test-job", UUID(int=12))
    model = ModelPin(UUID(int=13), 17, "registered", 1, "test", "test-model", 20)
    text = "Trusted template {{subject}}"
    prompt = PromptPin(UUID(int=14), None, "verdict", 2, sha256(text.encode()).hexdigest())
    models = {model.row_id: model}
    prompts = {prompt.row_id: PromptRevision(prompt, text)}
    provider = DeterministicProvider()
    adapters = {(17, "test", "test-model"): provider}

    def bind(rows=models, revisions=prompts):
        return PinnedProviderBinding(
            scope, {model.alias: model}, {prompt.key: prompt}, rows, revisions, adapters
        )

    binding = bind()
    assert (
        binding.fingerprint
        == bind(models | {UUID(int=15): replace(model, row_id=UUID(int=15), version=3)}).fingerprint
    )
    with pytest.raises(ToolConfigError):
        bind(revisions={prompt.row_id: PromptRevision(prompt, "changed template")})
    with pytest.raises(ToolConfigError):
        bind(rows={})

    result = await LlmTaskTool().run(
        LlmTaskConfig(
            model_alias=model.alias,
            prompt_ref=prompt.key,
            system_prompt="Unpinned prompt supplied by workflow",
            prompt_registry={prompt.key: "Unpinned registry supplied by workflow"},
            max_tokens=20,
            output_schema={
                "type": "object",
                "required": ["answer"],
                "properties": {"answer": {"type": "string"}},
            },
        ),
        LlmTaskInput(data="synthetic input", variables={"subject": "fixture"}),
        ToolContext(
            job_id=scope.job_id,
            tenant_id=scope.tenant_id,
            llm=binding,
            resolve_pinned_prompt=lambda key: binding.prompt_text(scope, key),
        ),
    )
    assert result.parsed == {"answer": "fixture"}
    assert (result.attempts, result.input_tokens, result.output_tokens, result.model) == (
        2,
        10,
        6,
        "test-model",
    )
    for request in provider.requests:
        assert request.instructions.startswith("Trusted template fixture")
        assert request.untrusted_data == "synthetic input"
        assert "Unpinned" not in request.instructions
    with pytest.raises(ToolConfigError):
        binding.prompt_text(replace(scope, tenant_id=18), prompt.key)
