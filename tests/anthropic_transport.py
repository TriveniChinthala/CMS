"""Test-only HTTP transport for Anthropic's real async SDK."""

import json
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def messages_fixture() -> dict:
    return json.loads((FIXTURES / "anthropic_messages.json").read_text(encoding="utf-8"))


@contextmanager
def mock_messages_api(replies, api_key):
    from anthropic import AsyncAnthropic
    from httpx2 import AsyncClient, MockTransport, Response

    responses = iter(replies)
    requests = []

    def handle(request):
        assert request.method == "POST" and request.url.path == "/v1/messages"
        assert (
            request.headers.get("x-api-key") == api_key
            or request.headers.get("Authorization") == f"Bearer {api_key}"
        )
        requests.append(json.loads(request.content))
        status, payload = next(responses)
        return Response(status, json=payload)

    def client(**kwargs):
        return AsyncAnthropic(
            **kwargs,
            base_url="https://anthropic.test",
            http_client=AsyncClient(transport=MockTransport(handle), trust_env=False),
        )

    with patch("agent_studio.adapters.anthropic_llm.AsyncAnthropic", side_effect=client):
        yield requests
