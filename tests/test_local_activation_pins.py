"""Exact model and prompt row pins (decision 1) as recorded by the CMS."""

from types import SimpleNamespace
from uuid import UUID

import pytest

from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.worker.provider_binding_candidate import ModelPin, PromptPin
from agent_studio.worker.shared_execution import _provider_pins

TENANT = 7
MODEL = {
    "row_id": str(UUID(int=1)),
    "tenant_id": None,
    "alias": "default-large",
    "version": 2,
    "provider": "fixture",
    "model_id": "deterministic",
    "max_tokens_limit": 4096,
}
PROMPT = {
    "row_id": str(UUID(int=2)),
    "tenant_id": TENANT,
    "key": "summary",
    "version": 1,
    "prompt_sha256": "a" * 64,
}


def job(models, prompts):
    return SimpleNamespace(tenant_id=TENANT, pinned={"models": models, "prompts": prompts})


def test_exact_row_pins_are_parsed():
    models, prompts = _provider_pins(job({"default-large": MODEL}, {"summary": PROMPT}))
    assert models == {
        "default-large": ModelPin(
            UUID(int=1), None, "default-large", 2, "fixture", "deterministic", 4096
        )
    }
    assert prompts == {"summary": PromptPin(UUID(int=2), TENANT, "summary", 1, "a" * 64)}


def test_empty_pins_mean_no_provider_binding():
    assert _provider_pins(job({}, {})) == ({}, {})


@pytest.mark.parametrize(
    ("models", "prompts"),
    [
        ({"default-large": MODEL | {"tenant_id": TENANT + 1}}, {}),
        ({"default-large": MODEL | {"alias": "other"}}, {}),
        ({"default-large": {k: v for k, v in MODEL.items() if k != "row_id"}}, {}),
        ({"default-large": MODEL | {"extra": 1}}, {}),
        ({"default-large": MODEL | {"row_id": "not-a-uuid"}}, {}),
        ({"default-large": MODEL | {"max_tokens_limit": 0}}, {}),
        ({"default-large": MODEL | {"version": "2"}}, {}),
        ({}, {"summary": PROMPT | {"prompt_sha256": "short"}}),
        ({}, {"summary": PROMPT | {"key": "other"}}),
        ({}, {"summary": PROMPT | {"tenant_id": TENANT + 1}}),
        # The legacy CMS payload without row identity is refused.
        ({"default-large": {"version": 2, "provider": "fixture", "model_id": "m"}}, {}),
        ([], {}),
    ],
)
def test_incomplete_foreign_or_legacy_pins_fail_closed(models, prompts):
    with pytest.raises(WorkflowSpecError):
        _provider_pins(job(models, prompts))
