"""Contract fixture for a CMS-owned completion service. No network client is wired here."""

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from uuid import UUID

from agent_studio.core.exceptions import ToolConfigError
from agent_studio.ports.llm import LLMPort, LLMRequest, LLMResponse
from agent_studio.worker.provider_binding_candidate import ModelPin, PromptPin


@dataclass(frozen=True)
class CmsCompletionIntent:
    job_id: UUID
    agent_version_id: UUID
    lease_token: UUID
    fencing_token: int
    step_id: str
    model: ModelPin
    prompt: PromptPin | None
    request: LLMRequest


class CmsCompletionCandidate(LLMPort):
    def __init__(
        self,
        *,
        tenant_id: int,
        job_id: UUID,
        agent_version_id: UUID,
        lease_token: UUID,
        fencing_token: int,
        step_id: str,
        models: Mapping[str, ModelPin],
        prompts: Mapping[str, PromptPin],
        complete: Callable[[CmsCompletionIntent], Awaitable[LLMResponse]],
    ):
        if tenant_id < 1 or fencing_token < 1 or not step_id:
            raise ToolConfigError("CMS completion requires a pinned execution and live claim identity")
        self._tenant = tenant_id
        self._claim = (job_id, agent_version_id, lease_token, fencing_token, step_id)
        self._models = dict(models)
        self._prompts = dict(prompts)
        self._complete = complete

    async def generate(self, request: LLMRequest) -> LLMResponse:
        model = self._models.get(request.model_alias)
        if (model is None or model.alias != request.model_alias or model.provider != "anthropic"
                or model.tenant_id not in {None, self._tenant} or model.version < 1
                or model.max_tokens_limit is None or request.max_tokens > model.max_tokens_limit):
            raise ToolConfigError("Completion must use its pinned Anthropic revision and token limit")
        prompt = self._prompts.get(request.prompt_ref) if request.prompt_ref else None
        if request.prompt_ref and (prompt is None or prompt.key != request.prompt_ref
                                   or prompt.tenant_id not in {None, self._tenant} or prompt.version < 1):
            raise ToolConfigError("Completion prompt must match the pinned revision")
        # The recipient must authenticate the service and re-resolve this claim and its
        # pins from CMS-owned records. None of these arguments authorizes tenant access.
        response = await self._complete(CmsCompletionIntent(*self._claim, model, prompt, request))
        if (response.model != model.model_id or not {"input_tokens", "output_tokens"} <= response.model_fields_set
                or response.input_tokens < 0
                or not 0 <= response.output_tokens <= request.max_tokens
                or (request.output_schema is not None and response.parsed is None)):
            raise ToolConfigError("CMS completion response does not match the pinned model or requested result")
        return response
