"""Tests for authenticated Python Worker -> CMS completion HTTP transport."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from uuid import uuid4

import pytest

from agent_studio.core.exceptions import WorkflowExecutionError
from agent_studio.ports.llm import LLMRequest
from agent_studio.worker.cms_completion_client import (
    CmsHttpCompletionPort,
    sign_worker_completion_token,
)

SECRET = "test-worker-completion-secret-minimum-32-chars"


def _verify_bearer(auth: str | None) -> dict:
    assert auth and auth.startswith("Bearer ")
    token = auth[len("Bearer "):]
    payload_b64, sig_b64 = token.split(".", 1)
    expected = hmac.new(SECRET.encode(), payload_b64.encode(), hashlib.sha256).digest()
    expected_b64 = base64.urlsafe_b64encode(expected).rstrip(b"=").decode("ascii")
    assert hmac.compare_digest(sig_b64, expected_b64)
    padded = payload_b64 + "=" * (-len(payload_b64) % 4)
    return json.loads(base64.urlsafe_b64decode(padded))


async def test_cms_http_completion_port_signs_and_parses() -> None:
    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/api/agent-runtime/completions"
            claims = _verify_bearer(self.headers.get("Authorization"))
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            seen.append({"claims": claims, "body": payload})
            resp = json.dumps({
                "replayed": False,
                "completion": {
                    "text": "",
                    "model": "claude-pinned-test",
                    "input_tokens": 17,
                    "output_tokens": 9,
                    "parsed": {"fixture": True},
                    "stop_reason": "tool_use",
                },
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

        def log_message(self, format, *args):
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = CmsHttpCompletionPort(
            base_url=f"http://127.0.0.1:{server.server_port}",
            secret=SECRET,
            tenant_id=2,
            worker_id="worker-01",
            job_id=str(uuid4()),
            agent_version_id=str(uuid4()),
            lease_token=str(uuid4()),
            fencing_token=3,
            step_id="llm_step",
            model_pin={
                "row_id": str(uuid4()),
                "tenant_id": 2,
                "alias": "default-large",
                "version": 1,
                "provider": "anthropic",
                "model_id": "claude-pinned-test",
                "max_tokens_limit": 2048,
            },
        )
        out = await port.generate(
            LLMRequest(
                model_alias="default-large",
                instructions="Classify",
                untrusted_data="hello",
                output_schema={"type": "object", "properties": {"fixture": {"type": "boolean"}}},
                max_tokens=128,
                temperature=0.0,
            )
        )
        assert out.model == "claude-pinned-test"
        assert out.input_tokens == 17
        assert out.output_tokens == 9
        assert out.parsed == {"fixture": True}
        assert len(seen) == 1
        assert seen[0]["claims"]["tenantId"] == 2
        assert seen[0]["claims"]["workerId"] == "worker-01"
        assert seen[0]["body"]["fencing_token"] == 3
        assert seen[0]["body"]["operation_id"]
    finally:
        server.shutdown()
        server.server_close()


async def test_cms_http_completion_port_surfaces_http_errors() -> None:
    class RejectHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            msg = b'{"error":"completion_binding_rejected"}'
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)

        def log_message(self, format, *args):
            return

    server = HTTPServer(("127.0.0.1", 0), RejectHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = CmsHttpCompletionPort(
            base_url=f"http://127.0.0.1:{server.server_port}",
            secret=SECRET,
            tenant_id=2,
            worker_id="worker-01",
            job_id=str(uuid4()),
            agent_version_id=str(uuid4()),
            lease_token=str(uuid4()),
            fencing_token=1,
            step_id="llm_step",
            model_pin={"row_id": str(uuid4()), "tenant_id": 2, "alias": "a", "version": 1, "provider": "anthropic", "model_id": "m", "max_tokens_limit": 10},
        )
        with pytest.raises(WorkflowExecutionError, match="403"):
            await port.generate(LLMRequest(model_alias="a", instructions="i", untrusted_data="d", max_tokens=10))
    finally:
        server.shutdown()
        server.server_close()


def test_sign_worker_completion_token_requires_strong_secret() -> None:
    with pytest.raises(Exception):
        sign_worker_completion_token(tenant_id=1, worker_id="w", secret="short")
