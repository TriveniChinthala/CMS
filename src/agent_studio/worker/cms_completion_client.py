"""Authenticated HTTP transport from the shared Python Worker to the CMS completion endpoint."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlsplit

from agent_studio.core.exceptions import ToolConfigError, WorkflowExecutionError
from agent_studio.ports.llm import LLMPort, LLMRequest, LLMResponse


def sign_worker_completion_token(
    *,
    tenant_id: int,
    worker_id: str,
    secret: str,
    ttl_seconds: int = 120,
    now_epoch: int | None = None,
) -> str:
    """Create an HS256 workload token matching CMS verifyWorkerCompletionToken."""
    if len(secret) < 32:
        raise ToolConfigError("Worker completion secret must be at least 32 characters")
    exp = (int(time.time()) if now_epoch is None else now_epoch) + ttl_seconds
    payload = json.dumps(
        {"tenantId": tenant_id, "workerId": worker_id.strip(), "exp": exp},
        separators=(",", ":"),
    ).encode("utf-8")
    payload_b64 = base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")
    sig = hmac.new(secret.encode("utf-8"), payload_b64.encode("utf-8"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
    return f"{payload_b64}.{sig_b64}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def completion_endpoint(origin: str, secret: str) -> str:
    url = urlsplit(origin)
    if (len(secret) < 32 or not url.hostname or url.username or url.password or url.query
            or url.fragment or url.path.rstrip("/")
            or (url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"}))):
        raise ToolConfigError("CMS completion requires an HTTPS origin and a strong scoped key")
    return origin.rstrip("/") + "/api/agent-runtime/completions"


class CmsHttpCompletionPort(LLMPort):
    """Calls CMS POST /api/agent-runtime/completions with pinned model/prompt & replay key."""

    def __init__(
        self,
        *,
        base_url: str,
        secret: str,
        tenant_id: int,
        worker_id: str,
        job_id: str,
        agent_version_id: str,
        lease_token: str,
        fencing_token: int,
        step_id: str,
        model_pin: dict[str, Any],
        prompt_pin: dict[str, Any] | None = None,
        timeout_seconds: float = 60.0,
    ) -> None:
        self._endpoint = completion_endpoint(base_url, secret)
        self._secret = secret
        self._tenant_id = tenant_id
        self._worker_id = worker_id
        self._job_id = job_id
        self._agent_version_id = agent_version_id
        self._lease_token = lease_token
        self._fencing_token = fencing_token
        self._step_id = step_id
        self._model_pin = model_pin
        self._prompt_pin = prompt_pin
        self._timeout = timeout_seconds
        self._sequence = 0
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    async def generate(self, request: LLMRequest) -> LLMResponse:
        limit = self._model_pin.get("max_tokens_limit")
        if (request.model_alias != self._model_pin.get("alias") or
                type(limit) is not int or not 1 <= request.max_tokens <= limit or
                request.prompt_ref != (self._prompt_pin or {}).get("key")):
            raise ToolConfigError("CMS completion requires the exact model and prompt pins")
        payload_sha = hashlib.sha256(
            json.dumps(
                {
                    "instructions": request.instructions,
                    "untrusted_data": request.untrusted_data,
                    "output_schema": request.output_schema,
                    "max_tokens": request.max_tokens,
                    "temperature": request.temperature,
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()
        identity = [self._step_id, request.model_alias, request.prompt_ref, payload_sha]
        operation_id = hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
        return await asyncio.to_thread(self._generate, request, operation_id)

    def _generate(self, request: LLMRequest, operation_id: str) -> LLMResponse:
        token = sign_worker_completion_token(
            tenant_id=self._tenant_id,
            worker_id=self._worker_id,
            secret=self._secret,
        )
        body = {
            "operation_id": operation_id,
            "job_id": self._job_id,
            "agent_version_id": self._agent_version_id,
            "lease_token": self._lease_token,
            "fencing_token": self._fencing_token,
            "step_id": self._step_id,
            "model": self._model_pin,
            "prompt": self._prompt_pin,
            "request": {
                "model_alias": request.model_alias,
                "instructions": request.instructions,
                "untrusted_data": request.untrusted_data,
                "output_schema": request.output_schema,
                "max_tokens": request.max_tokens,
                "temperature": request.temperature,
                "prompt_ref": request.prompt_ref,
                **({"prompt_variables": request.prompt_variables} if request.prompt_variables is not None else {}),
                **({"strict_structured_retry": True} if request.strict_structured_retry else {}),
            },
        }
        req = urllib.request.Request(
            self._endpoint,
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        try:
            with self._opener.open(req, timeout=self._timeout) as resp:
                payload = resp.read(2_000_001)
                if len(payload) > 2_000_000:
                    raise WorkflowExecutionError("CMS completion response exceeds the size limit")
                data = json.loads(payload.decode("utf-8"))
        except urllib.error.HTTPError as exc:
            exc.close()
            raise WorkflowExecutionError(f"CMS completion failed ({exc.code})") from None
        except (urllib.error.URLError, OSError, ValueError):
            raise WorkflowExecutionError("CMS completion transport failed") from None

        comp = data.get("completion") if isinstance(data, dict) else None
        if (not isinstance(comp, dict) or comp.get("model") != self._model_pin["model_id"]
                or not isinstance(comp.get("text"), str)
                or type(comp.get("input_tokens")) is not int or comp["input_tokens"] < 0
                or type(comp.get("output_tokens")) is not int or not 0 <= comp["output_tokens"] <= request.max_tokens
                or (request.output_schema is not None and not isinstance(comp.get("parsed"), (dict, list)))):
            raise WorkflowExecutionError("CMS completion response did not match the pinned model and usage contract")
        return LLMResponse(
            text=comp["text"],
            model=comp["model"],
            input_tokens=comp["input_tokens"],
            output_tokens=comp["output_tokens"],
            parsed=comp.get("parsed"),
            stop_reason=comp.get("stop_reason"),
        )
