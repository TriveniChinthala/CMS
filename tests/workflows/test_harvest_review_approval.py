"""Harvest review consumes a recorded Human Approval decision (policies C3/C4).

Without a decided approval every draft stays pending; an approved decision makes
otherwise clean drafts eligible; rejection or expiry blocks them. Nothing here
imports: the CMS still requires its own APPROVED task and reviewer confirmation.
"""

from hashlib import sha256

import pytest

from agent_studio import bootstrap
from agent_studio.contracts.document import DocumentRef
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from tests.workflows.test_harvest_batch_candidate import (
    DOSE,
    TENANT,
    YAML,
    _context,
    _pdf,
    _scope,
)


@pytest.fixture
def registry():
    return bootstrap.build_registry(include_catalog=True, include_harvest_candidate=True)


STAGED_OUTPUTS = """outputs:
  grounding: ${ground.output}
  evidence: ${evidence.output}
  duplicates: ${duplicates.output}
"""


def _approval(outcome: str) -> dict:
    return {
        "status": "decided",
        "outcome": outcome,
        "approved": outcome == "approved",
        "next_job_status": {
            "approved": "RESUME_ALLOWED",
            "rejected": "REJECTED_POLICY_PENDING",
            "expired": "EXPIRED_POLICY_PENDING",
        }[outcome],
        "decided_by": 7,
        "decided_at": "2026-12-15T00:00:00Z",
        "comment": "Synthetic decision",
        "approval_task_request": {
            "job_id": "harvest-test",
            "tenant_id": TENANT,
            "step_id": "approve",
            "eligible_roles": ["medical-reviewer"],
            "eligible_user_ids": [],
            "expires_at": "2026-12-18T00:00:00Z",
            "summary": "Synthetic review",
        },
    }


@pytest.fixture
async def staged(tmp_path, registry):
    _pdf(tmp_path / "dose.pdf", [DOSE])
    ref = DocumentRef(
        document_id="99",
        object_key="dose.pdf",
        version_id="101",
        sha256=sha256((tmp_path / "dose.pdf").read_bytes()).hexdigest(),
    )
    text = YAML.read_text(encoding="utf-8")
    head = text[: text.index("  - id: review")]
    spec = tmp_path / "staged.yaml"
    spec.write_text(head + STAGED_OUTPUTS, encoding="utf-8")
    ctx = _context(tmp_path, (ref,))
    inputs = {"documents": [ref.model_dump(mode="json")], "context": _scope()}
    return await run_workflow(load_workflow(spec), registry, inputs, ctx), ctx


async def _review(registry, ctx, staged_out, approval=None):
    data = dict(staged_out)
    if approval is not None:
        data["approval"] = approval
    out = await execute_tool(registry, "harvest_review_drafts", "0.1.0", data, ctx)
    return out.model_dump(mode="json") if hasattr(out, "model_dump") else out


async def test_without_a_decision_every_draft_stays_pending(staged, registry):
    staged_out, ctx = staged
    out = await _review(registry, ctx, staged_out)
    assert out["drafts"], "the synthetic dose claim must be proposed"
    assert out["overall_eligibility"] == "pending"
    assert all("human_approval_pending" in d["pending_reasons"] for d in out["drafts"])
    assert out["import_executed"] is False and out["status"] == "draft_payload_only"


async def test_an_approved_decision_makes_clean_drafts_eligible(staged, registry):
    staged_out, ctx = staged
    out = await _review(registry, ctx, staged_out, _approval("approved"))
    assert out["overall_eligibility"] == "eligible"
    for draft in out["drafts"]:
        assert draft["import_eligibility"] == "eligible"
        assert draft["pending_reasons"] == [] and draft["blocking_reasons"] == []
        assert draft["approval_decision"]["outcome"] == "approved"
    assert out["import_executed"] is False


@pytest.mark.parametrize("outcome", ["rejected", "expired"])
async def test_rejection_or_expiry_blocks_every_draft(staged, registry, outcome):
    staged_out, ctx = staged
    out = await _review(registry, ctx, staged_out, _approval(outcome))
    assert out["overall_eligibility"] == "blocked"
    assert all(f"approval_{outcome}" in d["blocking_reasons"] for d in out["drafts"])


async def test_a_pending_approval_output_is_not_a_decision(staged, registry):
    staged_out, ctx = staged
    pending = _approval("approved") | {
        "status": "pause_requested",
        "outcome": "pending",
        "approved": False,
        "next_job_status": "WAITING_APPROVAL",
    }
    out = await _review(registry, ctx, staged_out, pending)
    assert out["overall_eligibility"] == "pending"


def test_the_approval_workflow_pins_published_tools_and_orders_approval_before_review():
    path = YAML.parent / "harvest_claims_approval_candidate.yaml"
    spec = load_workflow(path)
    catalog = bootstrap.build_registry(
        include_catalog=True,
        include_harvest_candidate=True,
        include_human_approval_candidate=True,
    )
    ids = [step.id for step in spec.steps]
    assert ids.index("approve") < ids.index("review")
    for step in spec.steps:
        assert catalog.has(step.tool, step.version), (step.tool, step.version)
