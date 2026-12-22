from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import pytest
import yaml
from fastapi.testclient import TestClient

from agent_studio.api.main import create_app
from agent_studio.bootstrap import build_registry, build_yaml_job_runner
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.ports.job_store import Job, JobStore
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.stub import CleanText, CountWords
from tests.runtime.test_registry_executor import Echo

TOKEN = "local-test-cms-token-at-least-32-characters"
WORKFLOW = Path(__file__).resolve().parents[1] / "workflows/examples/two_step_stub.yaml"
PI_WORKFLOW = WORKFLOW.parent.parent / "pi_from_normalized.yaml"


def test_health():
    assert TestClient(create_app()).get("/health").json() == {"status": "ok"}


def test_tool_catalogue():
    registry = ToolRegistry()
    registry.register(Echo())
    client = TestClient(create_app(registry))
    assert client.get("/v1/tools").json()[0]["name"] == "test.echo"
    assert client.get("/v1/tools/test.echo/1.0.0").status_code == 200
    assert client.get("/v1/tools/test.echo/9.9.9").status_code == 404


def test_job_api_fails_closed_when_disabled():
    app = create_app(settings=Settings(cms_api_token=None))
    assert TestClient(app).post("/v1/jobs", json={}).status_code == 503


def test_all_job_routes_require_cms_credentials():
    settings = Settings(
        cms_api_token=TOKEN, job_api_workflow_files=[WORKFLOW], job_api_allow_stub_tools=True
    )
    store = Mock(spec=JobStore)
    client = TestClient(create_app(settings=settings, job_store=store))
    path = f"/v1/jobs/{uuid4()}"
    for method, url in [("POST", "/v1/jobs"), ("GET", path), ("GET", f"{path}/result")]:
        response = client.request(method, url, headers={"Authorization": "Bearer wrong"})
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"] == "Bearer"
    assert not store.mock_calls


def test_job_submission_checks_key_workflow_and_body_size():
    settings = Settings(
        cms_api_token=TOKEN,
        job_api_workflow_files=[WORKFLOW],
        job_api_allow_stub_tools=True,
        job_api_max_body_bytes=128,
    )
    store = Mock(spec=JobStore)
    store.get_workflow.return_value = None
    client = TestClient(create_app(settings=settings, job_store=store))
    auth = {"Authorization": f"Bearer {TOKEN}"}
    assert client.post("/v1/jobs", headers=auth, json={}).status_code == 422

    headers = {**auth, "Idempotency-Key": "test-job"}
    assert client.post("/v1/jobs", headers=headers, json={"text": "x" * 128}).status_code == 413
    submission = {
        "workflow_id": "two_step_stub",
        "workflow_version": 9,
        "inputs": {"text": "hello"},
    }
    assert client.post("/v1/jobs", headers=headers, json=submission).status_code == 422

    submission.update(workflow_version=1, inputs={"text": []})
    assert client.post("/v1/jobs", headers=headers, json=submission).status_code == 422
    assert not store.submit.called


def test_workflow_catalog_for_cms_includes_supported_input_and_tool_schemas():
    store = Mock(spec=JobStore)
    client = TestClient(create_app(settings=Settings(cms_api_token=TOKEN), job_store=store))
    assert client.get("/v1/workflows/tools").status_code == 401
    assert client.post("/v1/workflows", json={}).status_code == 401
    assert not store.mock_calls
    headers = {"Authorization": f"Bearer {TOKEN}"}
    reply = client.get("/v1/workflows/tools", headers=headers)
    assert reply.headers["Cache-Control"] == "no-store"
    catalog = reply.json()
    assert "NormalizedDocument" in catalog["workflow_input_types"]
    tools = {tool["name"]: tool for tool in catalog["tools"]}
    assert "model_alias" in tools["claim.extract"]["config_schema"]["properties"]
    assert "sections" in tools["section.extract"]["output_schema"]["properties"]
    schema = client.get("/openapi.json").json()
    assert "WorkflowDefinition" in schema["components"]["schemas"]


@pytest.mark.parametrize("allow_stubs", [True, False])
def test_local_stub_flag_controls_workflow_publication(allow_stubs):
    store = Mock(spec=JobStore)
    store.publish_workflow.return_value = True
    settings = Settings(env="local", cms_api_token=TOKEN, job_api_allow_stub_tools=allow_stubs)
    client = TestClient(create_app(settings=settings, job_store=store))
    headers = {"Authorization": f"Bearer {TOKEN}"}
    spec = load_workflow(WORKFLOW).model_dump(mode="json")

    catalog = client.get("/v1/workflows/tools", headers=headers).json()["tools"]
    assert any(tool["name"] == "stub.clean_text" for tool in catalog) == allow_stubs
    assert client.get("/v1/tools/stub.clean_text/1.0.0").status_code == 404
    validated = client.post("/v1/workflows/validate", headers=headers, json=spec)
    published = client.post("/v1/workflows", headers=headers, json=spec)

    assert validated.status_code == (200 if allow_stubs else 422), validated.text
    assert published.status_code == (201 if allow_stubs else 422), published.text
    assert store.publish_workflow.call_count == int(allow_stubs)


@pytest.mark.parametrize(
    "failure", ["unknown_tool", "missing_field", "bad_type", "bad_config", "partial"]
)
def test_invalid_configuration_cannot_be_published(failure):
    store = Mock(spec=JobStore)
    client = TestClient(create_app(settings=Settings(cms_api_token=TOKEN), job_store=store))
    headers = {"Authorization": f"Bearer {TOKEN}"}
    spec = load_workflow(PI_WORKFLOW).model_dump(mode="json")
    first, second = spec["steps"]
    match failure:
        case "unknown_tool":
            first["tool"] = "other.missing"
        case "missing_field":
            second["inputs"]["sections"] = "${steps.sections.output.invalid}"
        case "bad_type":
            first["inputs"]["document"] = "${input.taxonomy}"
        case "bad_config":
            first["config"] = {"arbitrary": True}
        case "partial":
            first["inputs"]["document"] = "prefix ${input.document}"
    for path in ("/v1/workflows/validate", "/v1/workflows"):
        assert client.post(path, headers=headers, json=spec).status_code == 422
    assert not store.mock_calls


@pytest.mark.parametrize("invalid", ["config", "list-to-scalar", "object-to-scalar"])
@pytest.mark.parametrize(
    "entry", ["publication", "configured-api", "catalog", "published", "direct"]
)
async def test_semantic_validation_rejects_same_definition_at_each_entry(
    invalid, entry, tmp_path, monkeypatch
):
    definition = load_workflow(WORKFLOW).model_dump(mode="json")
    step = definition["steps"][1]
    if invalid == "config":
        step["config"] = {"unexpected": True}
        message = "no configurable options"
    else:
        ref = step["inputs"]["text"]
        step["inputs"]["text"] = [ref] if invalid == "list-to-scalar" else {"value": ref}
        message = "incompatible container shape"
    path = tmp_path / "workflow.yaml"
    path.write_text(yaml.safe_dump(definition), encoding="utf-8")
    spec = load_workflow(path)
    settings = Settings(
        env="local", cms_api_token=TOKEN, job_api_allow_stub_tools=True, _env_file=None
    )
    store = Mock(spec=JobStore)
    calls = []
    registry = build_registry(include_stubs=True)

    async def unexpected_tool(self, inputs, context):
        calls.append(self.name)
        if self.name == CleanText.name:
            return CleanText.output_schema(text="hello")
        return CountWords.output_schema(word_count=1)

    async def save_checkpoint(step_id, output):
        calls.append(step_id)

    monkeypatch.setattr(CleanText, "execute", unexpected_tool)
    monkeypatch.setattr(CountWords, "execute", unexpected_tool)

    match entry:
        case "publication":
            client = TestClient(create_app(settings=settings, job_store=store))
            for endpoint in ("/v1/workflows/validate", "/v1/workflows"):
                response = client.post(
                    endpoint, headers={"Authorization": f"Bearer {TOKEN}"}, json=definition
                )
                assert response.status_code == 422, response.text
                assert message in response.json()["detail"]
            store.publish_workflow.assert_not_called()
        case "configured-api":
            settings.job_api_workflow_files = [path]
            with pytest.raises(WorkflowSpecError, match=message):
                create_app(settings=settings, job_store=store)
        case "catalog":
            with pytest.raises(WorkflowSpecError, match=message):
                build_yaml_job_runner(settings, [spec], store, include_stubs=True)
        case "published":
            store.get_workflow.return_value = spec
            store.load_checkpoints.return_value = {}
            store.save_checkpoint.return_value = True
            run = build_yaml_job_runner(settings, [], store, include_stubs=True)
            job = Job(
                job_id="test",
                workflow_id=spec.id,
                workflow_version=spec.version,
                published_workflow_version=spec.version,
                inputs={"text": "hello"},
                status="running",
                attempts=1,
                result=None,
                error=None,
            )
            with pytest.raises(WorkflowSpecError, match=message):
                await run(job)
            store.load_checkpoints.assert_not_called()
            store.save_checkpoint.assert_not_called()
        case "direct":
            with pytest.raises(WorkflowSpecError, match=message):
                await run_workflow(
                    spec,
                    registry,
                    {"text": "hello"},
                    ToolContext("test"),
                    save_checkpoint=save_checkpoint,
                )
    assert not calls
