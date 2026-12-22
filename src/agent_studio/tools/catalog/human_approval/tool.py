"""Adapt the delivered approval request contract to the existing BaseTool."""

from datetime import UTC, datetime, timedelta

from agent_studio.core.exceptions import ToolConfigError, ToolInputError
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.catalog.human_approval.models import (
    ApprovalTaskRequest,
    HumanApprovalConfig,
    HumanApprovalInput,
    HumanApprovalOutput,
)

HUMAN_APPROVAL = ("human_approval", "1.0.0")


class HumanApprovalTool(BaseTool):
    name, version = HUMAN_APPROVAL
    description = "Prepare human approval task requests and validate recorded reviewer decisions"
    input_model = HumanApprovalInput
    output_model = HumanApprovalOutput
    config_model = HumanApprovalConfig
    production_ready = False
    registration_status = "integration_pending"

    @classmethod
    def validate_config(cls, config):
        if isinstance(config, dict):
            ids = config.get("eligible_user_ids", [])
            if isinstance(ids, list) and any(type(value) is not int for value in ids):
                raise ToolConfigError("Approval reviewer IDs must be integers")
        validated = super().validate_config(config)
        roles, users = validated.eligible_roles, validated.eligible_user_ids
        if (
            not (roles or users)
            or any(not role.strip() or role != role.strip() for role in roles)
            or any(user < 1 for user in users)
            or len(set(roles)) != len(roles)
            or len(set(users)) != len(users)
        ):
            raise ToolConfigError("Approval requires valid, distinct reviewer criteria")
        if validated.on_rejection != "unresolved" or validated.on_expiry != "unresolved":
            raise ToolConfigError("Approval rejection and expiry continuation policies are pending")
        return validated

    async def run(
        self, config: HumanApprovalConfig, data: HumanApprovalInput, ctx: ToolContext
    ) -> HumanApprovalOutput:
        if data.recorded_decision is not None:
            raise ToolInputError("A workflow cannot supply its own approval decision")
        if ctx.tenant_id is None or ctx.tenant_id < 1 or not ctx.job_id or not ctx.step_id:
            raise ToolInputError("Approval requires a tenant, job and step")
        now = datetime.now(UTC)
        expires = data.expires_at or now + timedelta(seconds=config.ttl_seconds)
        if expires.utcoffset() is None or expires <= now:
            raise ToolInputError("Approval expiry must be a future timezone-aware timestamp")
        request = ApprovalTaskRequest(
            **data.model_dump(exclude={"recorded_decision", "expires_at"}),
            job_id=ctx.job_id,
            tenant_id=ctx.tenant_id,
            step_id=ctx.step_id,
            eligible_roles=config.eligible_roles,
            eligible_user_ids=config.eligible_user_ids,
            expires_at=expires,
        )
        return HumanApprovalOutput(
            status="pause_requested",
            outcome="pending",
            approved=False,
            next_job_status="WAITING_APPROVAL",
            approval_task_request=request,
        )
