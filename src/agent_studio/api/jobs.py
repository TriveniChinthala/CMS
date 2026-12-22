from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import Field, ValidationError
from starlette.concurrency import run_in_threadpool

from agent_studio.api.common import cms_authorization, read_json_body
from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.workflow import WorkflowSpec
from agent_studio.core.exceptions import JobSubmissionConflict, WorkflowSpecError
from agent_studio.ports.job_store import Job, JobStore
from agent_studio.runtime.workflow_runner import validate_workflow_inputs

IdempotencyKey = Annotated[
    str,
    Header(alias="Idempotency-Key", min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.:-]+$"),
]


class JobSubmission(ContractModel):
    workflow_id: str = Field(min_length=1, max_length=128)
    workflow_version: int = Field(ge=1, le=2_147_483_647, strict=True)
    inputs: dict[str, Any]


class JobStatus(ContractModel):
    job_id: str
    workflow_id: str
    workflow_version: int
    status: Literal["queued", "running", "completed", "failed"]
    attempts: int
    error: str | None


async def _read_submission(request: Request, max_body_bytes: int) -> JobSubmission:
    body = await read_json_body(request, max_body_bytes)
    try:
        return JobSubmission.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(422, "Invalid job submission") from exc


def create_job_router(
    store: JobStore | None,
    token: str | None,
    workflows: dict[tuple[str, int], WorkflowSpec],
    max_body_bytes: int,
) -> APIRouter:
    authorize = cms_authorization(token, enabled=store is not None, service="Job")
    router = APIRouter(prefix="/v1/jobs", tags=["jobs"], dependencies=[Depends(authorize)])

    @router.post(
        "",
        status_code=202,
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {
                    "application/json": {
                        "schema": JobSubmission.model_json_schema(),
                    }
                },
            }
        },
    )
    async def submit(
        request: Request,
        response: Response,
        idempotency_key: IdempotencyKey,
    ) -> JobStatus:
        assert store is not None
        submission = await _read_submission(request, max_body_bytes)
        key = (submission.workflow_id, submission.workflow_version)
        published = await run_in_threadpool(store.get_workflow, *key)
        spec = published or workflows.get(key)
        if spec is None:
            raise HTTPException(422, "Unknown workflow or workflow version")
        try:
            inputs = validate_workflow_inputs(spec, submission.inputs)
        except WorkflowSpecError as exc:
            raise HTTPException(422, str(exc)) from exc
        try:
            job = await run_in_threadpool(
                store.submit,
                spec.id,
                spec.version,
                inputs,
                idempotency_key=idempotency_key,
                published=published is not None,
            )
        except JobSubmissionConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        response.headers["Location"] = f"/v1/jobs/{job.job_id}"
        return JobStatus.model_validate(job, from_attributes=True)

    def find_job(job_id: UUID) -> Job:
        assert store is not None
        job = store.get(str(job_id))
        if job is None:
            raise HTTPException(404, "Job not found")
        return job

    @router.get("/{job_id}")
    def get_status(job: Annotated[Job, Depends(find_job)]) -> JobStatus:
        return JobStatus.model_validate(job, from_attributes=True)

    @router.get("/{job_id}/result")
    def get_result(job: Annotated[Job, Depends(find_job)]) -> dict[str, Any]:
        if job.status != "completed" or job.result is None:
            raise HTTPException(409, {"message": "Result is unavailable", "status": job.status})
        return job.result

    return router
