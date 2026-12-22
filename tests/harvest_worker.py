"""Test-only harness for running the normal worker CLI with fixture model responses."""

import json
import os
import secrets
from contextlib import contextmanager
from unittest.mock import patch

from agent_studio.worker.__main__ import main as worker_main
from tests.anthropic_transport import FIXTURES, messages_fixture, mock_messages_api


def harvest_inputs() -> dict:
    fixture = json.loads((FIXTURES / "harvest_validation.json").read_text(encoding="utf-8"))[
        "input"
    ]
    return {"document": fixture["source"], "reference_sections": fixture["sections"]}


@contextmanager
def harvest_anthropic_api(fixture_name: str = "harvest_workflow_responses.json"):
    fixture = json.loads((FIXTURES / fixture_name).read_text(encoding="utf-8"))
    responses = [*fixture["extraction"], *fixture["mapping"]]
    envelope = messages_fixture()["message"]
    replies = [
        (200, {**envelope, "content": [{"type": "text", "text": json.dumps(response)}]})
        for response in responses
    ]
    api_key = secrets.token_urlsafe(32)
    environment = {
        "AGENT_STUDIO_ANTHROPIC_API_KEY": api_key,
        "AGENT_STUDIO_ANTHROPIC_MODEL_ALIASES": json.dumps({"default-large": envelope["model"]}),
    }
    with patch.dict(os.environ, environment), mock_messages_api(replies, api_key) as requests:
        yield requests, len(responses)


if __name__ == "__main__":
    with harvest_anthropic_api() as (requests, expected_calls):
        worker_main()
        assert len(requests) == expected_calls
