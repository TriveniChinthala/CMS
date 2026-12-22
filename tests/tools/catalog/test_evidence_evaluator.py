"""Standalone tests for `evidence_evaluator`."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from agent_studio.core.exceptions import ToolOutputError
from agent_studio.ports.llm import LLMRequest, LLMResponse
from agent_studio.tools.catalog.evidence_evaluator.tool import EvidenceEvaluatorTool, SupportStatus
from agent_studio.tools.context import (
    ApprovedPiSectionRecord,
    PiEvidenceScope,
    PiScopeInfo,
    ToolContext,
)

FIXTURES = Path(__file__).parent / "fixtures" / "evidence_evaluator"


class _FakeLLM:
    def __init__(self, responses: list[LLMResponse]) -> None:
        self._responses = list(responses)

    async def generate(self, request: LLMRequest) -> LLMResponse:
        return self._responses.pop(0)


class _FakeEvidenceProvider:
    def __init__(self, scope: PiEvidenceScope) -> None:
        self._scope = scope
        self.called_with: list[dict] = []

    async def get_pi_sections(self, **kwargs) -> PiEvidenceScope:
        self.called_with.append(kwargs)
        return self._scope


def _ctx(llm=None, evidence_provider=None) -> ToolContext:
    return ToolContext(
        job_id="j1",
        tenant_id=4,
        step_id="evidence",
        llm=llm,
        evidence_provider=evidence_provider,
    )


async def test_supported_claim_and_unresolved_grade_by_default():
    sample = json.loads((FIXTURES / "sample_input.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected_output.json").read_text(encoding="utf-8"))
    pi_quote = "Novara reduced symptoms by 42% versus placebo over 12 weeks."
    llm = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [{"pi_section_id": 14, "quote": pi_quote}],
                    "qualifier_notes": [],
                },
                input_tokens=80,
                output_tokens=20,
            )
        ]
    )
    out = await EvidenceEvaluatorTool().invoke(sample["config"], sample["data"], _ctx(llm=llm))
    assert out.pi_version == expected["pi_version"]
    assert out.results[0].support_status == SupportStatus.SUPPORTED
    assert out.results[0].grade is None
    assert out.results[0].grade_status == "unresolved"
    assert "clinical_grading_policy_unresolved" in out.results[0].limitations


async def test_explicit_grading_policy_and_partial_and_conflicting():
    policy = {
        "supported": "A",
        "partially_supported": "B",
        "conflicting": "C",
        "unsupported": "insufficient",
        "insufficient_evidence": "insufficient",
    }
    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=1,
            pi_document_id=2,
            section_name="Indications",
            pi_version="1.0",
            market_verified=True,
            content="Novara is indicated in adults only. Novara did not improve lung function.",
        ).model_dump()
    ]
    llm = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "partially_supported",
                    "evidence": [
                        {"pi_section_id": 1, "quote": "Novara is indicated in adults only."}
                    ],
                    "qualifier_notes": ["Claim omits adult-only restriction."],
                },
            ),
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "conflicting",
                    "evidence": [
                        {"pi_section_id": 1, "quote": "Novara did not improve lung function."}
                    ],
                    "qualifier_notes": ["PI contradicts lung function benefit."],
                },
            ),
        ]
    )
    out = await EvidenceEvaluatorTool().invoke(
        {"grading_policy": policy},
        {
            "claims": [
                {"claim_id": "c1", "claim_text": "Novara is indicated for allergy."},
                {"claim_id": "c2", "claim_text": "Novara improves lung function."},
            ],
            "pi_sections": pi_secs,
        },
        _ctx(llm=llm),
    )
    assert out.results[0].support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert out.results[0].grade == "B"
    assert out.results[0].grade_status == "policy_applied"
    assert out.results[1].support_status == SupportStatus.CONFLICTING
    assert out.results[1].grade == "C"


async def test_insufficient_and_missing_evidence_via_scoped_provider():
    provider = _FakeEvidenceProvider(
        PiEvidenceScope(
            sections=[],
            scope=PiScopeInfo(
                status="no_active_pi",
                pi_document_id=None,
                message="No active PI is linked to product 9.",
            ),
        )
    )
    out = await EvidenceEvaluatorTool().invoke(
        {},
        {"claims": [{"claim_id": "c1", "claim_text": "Novara works."}], "product_id": 9},
        _ctx(evidence_provider=provider),
    )
    assert provider.called_with[0]["tenant_id"] == 4
    assert out.results[0].support_status == SupportStatus.INSUFFICIENT_EVIDENCE
    assert "missing_approved_pi_content" in out.results[0].limitations


async def test_incorrect_numerical_support_and_missing_pi_version_downgrade():
    pi_unverified = [
        ApprovedPiSectionRecord(
            pi_section_id=10,
            pi_document_id=3,
            section_name="Clinical Studies",
            pi_version=None,
            market_verified=False,
            content="Response rate was 42% for Novara.",
        ).model_dump()
    ]
    pi_verified = [
        ApprovedPiSectionRecord(
            pi_section_id=11,
            pi_document_id=3,
            section_name="Clinical Studies",
            pi_version="2.0",
            market_verified=True,
            content="Response rate was 35% for Novara.",
        ).model_dump()
    ]
    llm1 = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {"pi_section_id": 10, "quote": "Response rate was 42% for Novara."}
                    ],
                },
            )
        ]
    )
    out_ver = await EvidenceEvaluatorTool().invoke(
        {"require_verified_pi_version": True},
        {
            "claims": [{"claim_id": "c1", "claim_text": "Response rate was 42% for Novara."}],
            "pi_sections": pi_unverified,
        },
        _ctx(llm=llm1),
    )
    assert out_ver.results[0].support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert "pi_version_or_market_unverified" in out_ver.results[0].limitations

    llm2 = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {"pi_section_id": 11, "quote": "Response rate was 35% for Novara."}
                    ],
                },
            )
        ]
    )
    out_num = await EvidenceEvaluatorTool().invoke(
        {},
        {
            "claims": [{"claim_id": "c2", "claim_text": "Response rate was 42% for Novara."}],
            "pi_sections": pi_verified,
        },
        _ctx(llm=llm2),
    )
    assert out_num.results[0].support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert "pi_quantity_mismatch" in out_num.results[0].limitations


async def test_unrelated_product_and_absent_pi_quote_and_invalid_llm_response():
    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=20,
            pi_document_id=5,
            section_name="Clinical Studies",
            pi_version="1.0",
            market_verified=True,
            content="Velora reduced symptoms by 42%.",
        ).model_dump()
    ]
    llm_unrelated = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [{"pi_section_id": 20, "quote": "Velora reduced symptoms by 42%."}],
                },
            )
        ]
    )
    out_prod = await EvidenceEvaluatorTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "c1",
                    "claim_text": "Novara reduced symptoms by 42%.",
                    "product_name": "Novara",
                }
            ],
            "pi_sections": pi_secs,
            "known_product_names": ["Novara", "Velora"],
        },
        _ctx(llm=llm_unrelated),
    )
    assert out_prod.results[0].support_status == SupportStatus.INSUFFICIENT_EVIDENCE
    assert "unrelated_product_evidence" in out_prod.results[0].limitations

    llm_absent = _FakeLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [{"pi_section_id": 20, "quote": "Invented sentence not in PI."}],
                },
            )
        ]
    )
    out_absent = await EvidenceEvaluatorTool().invoke(
        {},
        {"claims": [{"claim_id": "c2", "claim_text": "Novara helps."}], "pi_sections": pi_secs},
        _ctx(llm=llm_absent),
    )
    assert out_absent.results[0].support_status == SupportStatus.INSUFFICIENT_EVIDENCE
    assert "quote_not_found_in_pi" in out_absent.results[0].limitations

    llm_invalid = _FakeLLM([LLMResponse(text="not json", parsed=None)])
    with pytest.raises(ToolOutputError):
        await EvidenceEvaluatorTool().invoke(
            {},
            {"claims": [{"claim_id": "c3", "claim_text": "Novara helps."}], "pi_sections": pi_secs},
            _ctx(llm=llm_invalid),
        )


async def test_transient_retry_recovers():
    from agent_studio.core.exceptions import TransientToolError

    class _FlakyLLM:
        def __init__(self):
            self.calls = 0

        async def generate(self, request):
            self.calls += 1
            if self.calls == 1:
                raise TransientToolError("rate limited")
            return LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [{"pi_section_id": 20, "quote": "Velora reduced symptoms by 42%."}],
                },
            )

    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=20,
            pi_document_id=5,
            section_name="Clinical Studies",
            pi_version="1.0",
            market_verified=True,
            content="Velora reduced symptoms by 42%.",
        ).model_dump()
    ]
    llm = _FlakyLLM()
    out = await EvidenceEvaluatorTool().invoke(
        {"max_retries": 2},
        {
            "claims": [{"claim_id": "c1", "claim_text": "Velora reduced symptoms by 42%."}],
            "pi_sections": pi_secs,
        },
        _ctx(llm=llm),
    )
    assert llm.calls == 2
    assert out.results[0].support_status == SupportStatus.SUPPORTED
