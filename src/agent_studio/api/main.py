from fastapi import Depends, FastAPI, HTTPException, Response

from agent_studio import __version__
from agent_studio.api.common import cms_authorization
from agent_studio.api.jobs import create_job_router
from agent_studio.api.workflows import create_workflow_router
from agent_studio.application.health import PipelineHealth, check_pipeline
from agent_studio.bootstrap import (
    build_completion_dlq_depth_probe,
    build_dlq_depth_probe,
    build_job_store,
    build_registry,
)
from agent_studio.core.config import Settings, get_settings
from agent_studio.core.exceptions import ToolNotFoundError, WorkflowSpecError
from agent_studio.ports.job_store import JobStore
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow


def create_app(
    registry: ToolRegistry | None = None,
    *,
    settings: Settings | None = None,
    job_store: JobStore | None = None,
) -> FastAPI:
    app = FastAPI(title="Agent Studio", version=__version__)
    app.state.registry = registry or build_registry()
    settings = settings or get_settings()
    token = settings.cms_api_token.get_secret_value() if settings.cms_api_token else None
    workflows = {}
    workflow_registry = app.state.registry
    if token:
        if settings.job_api_allow_stub_tools and settings.env != "local":
            raise WorkflowSpecError("Stub tools require AGENT_STUDIO_ENV=local")
        if settings.job_api_allow_stub_tools:
            workflow_registry = build_registry(include_stubs=True)
        for path in settings.job_api_workflow_files:
            spec = load_workflow(path)
            key = (spec.id, spec.version)
            if key in workflows:
                raise WorkflowSpecError(f"Duplicate job API workflow: {spec.id}@{spec.version}")
            validate_workflow_definition(spec, workflow_registry)
            workflows[key] = spec
        if job_store is None:
            job_store = build_job_store(settings)
    app.include_router(
        create_job_router(job_store, token, workflows, settings.job_api_max_body_bytes)
    )
    app.include_router(
        create_workflow_router(
            job_store, token, workflow_registry, set(workflows), settings.job_api_max_body_bytes
        )
    )

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    authorize_ops = cms_authorization(token, enabled=job_store is not None, service="Operations")
    dlq_depth = build_dlq_depth_probe(settings)
    completion_dlq_depth = build_completion_dlq_depth_probe(settings)

    @app.get(
        "/v1/ops/health",
        dependencies=[Depends(authorize_ops)],
        responses={503: {"model": PipelineHealth}},
    )
    async def pipeline_health(response: Response) -> PipelineHealth:
        assert job_store is not None
        report = await check_pipeline(
            job_store, settings.worker_health, dlq_depth, completion_dlq_depth=completion_dlq_depth
        )
        if report.status == "degraded":
            response.status_code = 503
        return report

    # Read-only catalogue for tool discovery.
    @app.get("/v1/tools")
    def list_tools() -> list[dict]:
        return app.state.registry.describe()

    @app.get("/v1/tools/{name}/{version}")
    def get_tool(name: str, version: str) -> dict:
        try:
            return app.state.registry.describe_one(name, version)
        except ToolNotFoundError:
            raise HTTPException(status_code=404, detail="Tool not found") from None

    return app


app = create_app()
