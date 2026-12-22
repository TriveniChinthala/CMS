"""Pydantic request, decision, config, and output models for `human_approval`."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel


class HumanApprovalConfig(ContractModel):
    eligible_roles: list[str] = Field(default_factory=lambda: ["medical-reviewer", "tenant-admin"])
    eligible_user_ids: list[int] = Field(default_factory=list)
    ttl_seconds: int = Field(default=72 * 3600, ge=60, le=30 * 24 * 3600)
    require_comment_on_reject: bool = True
    on_rejection: Literal["unresolved", "halt_job", "continue_with_flag"] = "unresolved"
    on_expiry: Literal["unresolved", "halt_job"] = "unresolved"


class HumanApprovalDecision(ContractModel):
    """Recorded decision fixture or persisted CMS approval decision."""

    decision: Literal["approved", "rejected", "expired"]
    decided_by: int | None = Field(default=None, ge=1)
    decided_by_roles: list[str] = Field(default_factory=list)
    decided_at: datetime | None = None
    comment: str | None = None
    decision_id: str | None = None


class HumanApprovalInput(ContractModel):
    summary: str = Field(min_length=1, max_length=2000)
    review_items: list[dict[str, Any]] = Field(default_factory=list)
    source_references: list[dict[str, Any]] = Field(default_factory=list)
    evidence_references: list[dict[str, Any]] = Field(default_factory=list)
    validation_references: dict[str, Any] = Field(default_factory=dict)
    expires_at: datetime | None = None
    recorded_decision: HumanApprovalDecision | None = None


class ApprovalTaskRequest(ContractModel):
    """Payload contract persisted by the worker into `agent.approval_tasks`."""

    job_id: str
    tenant_id: int
    step_id: str
    eligible_roles: list[str]
    eligible_user_ids: list[int]
    expires_at: datetime
    summary: str
    review_items: list[dict[str, Any]] = Field(default_factory=list)
    source_references: list[dict[str, Any]] = Field(default_factory=list)
    evidence_references: list[dict[str, Any]] = Field(default_factory=list)
    validation_references: dict[str, Any] = Field(default_factory=dict)


class HumanApprovalOutput(ContractModel):
    status: Literal["pause_requested", "decided"]
    outcome: Literal["pending", "approved", "rejected", "expired"]
    approved: bool
    approval_required: bool = True
    next_job_status: Literal[
        "WAITING_APPROVAL", "RESUME_ALLOWED", "REJECTED_POLICY_PENDING", "EXPIRED_POLICY_PENDING"
    ]
    integration_status: Literal["integration_pending"] = "integration_pending"
    policy_note: str | None = None
    decided_by: int | None = None
    decided_at: datetime | None = None
    comment: str | None = None
    approval_task_request: ApprovalTaskRequest
