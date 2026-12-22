import json
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from pydantic import Field, ValidationError
from starlette.concurrency import run_in_threadpool

from agent_studio.api.common import cms_authorization, read_json_body
from agent_studio.contracts.workflow import WorkflowSpec
from agent_studio.core.exceptions import WorkflowPublishConflict, WorkflowSpecError
from agent_studio.ports.job_store import WorkflowStore
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_runner import workflow_input_schemas

_WORKFLOW_ID = r"^[a-z][a-z0-9_]*$"
_MAX_VERSION = 2_147_483_647


class WorkflowDefinition(WorkflowSpec):
    id: str = Field(max_length=128, pattern=_WORKFLOW_ID)
    version: int = Field(ge=1, le=_MAX_VERSION, strict=True)


def create_workflow_router(
    store: WorkflowStore | None,
    token: str | None,
    registry: ToolRegistry,
    yaml_versions: set[tuple[str, int]],
    max_body_bytes: int,
) -> APIRouter:
    authorize = cms_authorization(token, enabled=store is not None, service="Workflow")
    router = APIRouter(
        prefix="/v1/workflows", tags=["workflows"], dependencies=[Depends(authorize)]
    )

    async def checked_definition(request: Request) -> WorkflowDefinition:
        body = await read_json_body(request, max_body_bytes)
        try:
            spec = WorkflowDefinition.model_validate_json(body)
        except ValidationError as exc:
            raise HTTPException(
                422, exc.errors(include_input=False, include_context=False)
            ) from exc
        try:
            serialized = json.dumps(spec.model_dump(mode="json"), allow_nan=False)
        except ValueError as exc:
            raise HTTPException(422, "Workflow definitions require finite JSON values") from exc
        if r"\u0000" in serialized.replace("\\\\", ""):
            raise HTTPException(422, "NUL characters are not supported in workflow definitions")
        try:
            validate_workflow_definition(spec, registry)
        except WorkflowSpecError as exc:
            raise HTTPException(422, str(exc)) from exc
        return spec

    @router.get("/tools")
    def tools() -> dict:
        return {"tools": registry.describe(), "workflow_input_types": workflow_input_schemas()}

    definition_body = {
        "requestBody": {
            "required": True,
            "content": {
                "application/json": {"schema": {"$ref": "#/components/schemas/WorkflowDefinition"}},
            },
        },
    }

    @router.post("/validate", openapi_extra=definition_body)
    async def validate(spec: Annotated[WorkflowDefinition, Depends(checked_definition)]) -> dict:
        return {"valid": True, "workflow_id": spec.id, "workflow_version": spec.version}

    @router.post(
        "",
        status_code=201,
        responses={200: {"description": "Identical version exists"}},
        openapi_extra=definition_body,
    )
    async def publish(
        spec: Annotated[WorkflowDefinition, Depends(checked_definition)], response: Response
    ) -> WorkflowDefinition:
        assert store is not None
        if (spec.id, spec.version) in yaml_versions:
            raise HTTPException(409, "Workflow version is reserved by a configured YAML file")
        try:
            created = await run_in_threadpool(store.publish_workflow, spec)
        except WorkflowPublishConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        if not created:
            response.status_code = 200
        response.headers["Location"] = f"/v1/workflows/{spec.id}/versions/{spec.version}"
        return spec

    @router.get("/{workflow_id}/versions/{version}")
    def get_version(
        workflow_id: Annotated[str, Path(max_length=128, pattern=_WORKFLOW_ID)],
        version: Annotated[int, Path(ge=1, le=_MAX_VERSION)],
    ) -> WorkflowSpec:
        assert store is not None
        spec = store.get_workflow(workflow_id, version)
        if spec is None:
            raise HTTPException(404, "Published workflow version not found")
        return spec

    return router
