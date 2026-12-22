"""Standalone tests for `duplicate_check` preserving CMS harvest-analysis.ts guards."""

from __future__ import annotations

import json
from pathlib import Path

from agent_studio.tools.catalog.duplicate_check.tool import DuplicateCheckTool
from agent_studio.tools.context import ExistingClaimRecord, ToolContext

FIXTURES = Path(__file__).parent / "fixtures" / "duplicate_check"


class _FakeClaimsProvider:
    def __init__(self, rows: list[ExistingClaimRecord]) -> None:
        self._rows = rows
        self.calls: list[dict] = []

    async def list_claims(self, **kwargs) -> list[ExistingClaimRecord]:
        self.calls.append(kwargs)
        tenant_id = kwargs["tenant_id"]
        return [r for r in self._rows if r.tenant_id is None or r.tenant_id == tenant_id]


def _ctx(tenant_id: int = 1, claims_provider=None) -> ToolContext:
    return ToolContext(
        job_id="j1", tenant_id=tenant_id, step_id="dupes", claims_provider=claims_provider
    )


async def test_fixture_normalized_and_exact_duplicate():
    sample = json.loads((FIXTURES / "sample_input.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected_output.json").read_text(encoding="utf-8"))
    out = await DuplicateCheckTool().invoke(sample["config"], sample["data"], _ctx())
    assert out.duplicate_count == expected["duplicate_count"]
    assert out.results[0].status == expected["status"]
    assert out.results[0].match_kind == expected["match_kind"]
    assert out.results[0].existing_claim_id == expected["existing_claim_id"]

    exact_out = await DuplicateCheckTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "c1",
                    "claim_text": "Novara reduced symptoms by 42%.",
                    "claim_type": "efficacy",
                }
            ],
            "existing_claims": [
                {
                    "id": 7,
                    "claim_text": "Novara reduced symptoms by 42%.",
                    "claim_type": "efficacy",
                    "tenant_id": 1,
                }
            ],
        },
        _ctx(),
    )
    assert exact_out.results[0].match_kind == "exact"
    assert exact_out.results[0].similarity_score == 1.0


async def test_case_whitespace_and_near_duplicate():
    out = await DuplicateCheckTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "c_ws",
                    "claim_text": "  Novara   reduces  rhinitis symptoms. ",
                    "claim_type": "efficacy",
                },
                {
                    "claim_id": "c_near",
                    "claim_text": "After injection, monitor patients for at least 30 minutes.",
                    "claim_type": "safety",
                },
            ],
            "existing_claims": [
                {
                    "id": 1,
                    "claim_text": "novara reduces rhinitis symptoms.",
                    "claim_type": "efficacy",
                    "tenant_id": 1,
                },
                {
                    "id": 2,
                    "claim_text": (
                        "Patients must be observed for at least 30 minutes after injection."
                    ),
                    "claim_type": "safety",
                    "tenant_id": 1,
                },
            ],
        },
        _ctx(),
    )
    assert out.results[0].status == "library_duplicate"
    assert out.results[0].match_kind == "normalized"
    assert out.results[1].status == "library_duplicate"
    assert out.results[1].match_kind == "semantic_equivalent"
    assert out.results[1].similarity_score is not None and out.results[1].similarity_score >= 0.75


async def test_guards_prevent_false_duplicates_for_quantities_and_context():
    existing = [
        {
            "id": 10,
            "claim_text": "Novara reduced symptoms by 42% over 24 weeks versus placebo.",
            "claim_type": "efficacy",
            "tenant_id": 1,
        },
        {
            "id": 11,
            "claim_text": "Novara is administered at a maintenance dose of 0.8 mL.",
            "claim_type": "safety",
            "tenant_id": 1,
        },
        {
            "id": 12,
            "claim_text": "Novara is indicated in adults with allergic rhinitis.",
            "claim_type": "patient_population",
            "tenant_id": 1,
        },
        {
            "id": 13,
            "claim_text": "Novara improves lung function significantly in adults.",
            "claim_type": "efficacy",
            "tenant_id": 1,
        },
    ]
    candidates = [
        # Different numerical quantity (45% vs 42%)
        {
            "claim_id": "diff_num",
            "claim_text": "Novara reduced symptoms by 45% over 24 weeks versus placebo.",
            "claim_type": "efficacy",
        },
        # Different dosage (0.1 mL vs 0.8 mL)
        {
            "claim_id": "diff_dose",
            "claim_text": "Novara is administered at a maintenance dose of 0.1 mL.",
            "claim_type": "safety",
        },
        # Different duration (12 weeks vs 24 weeks)
        {
            "claim_id": "diff_dur",
            "claim_text": "Novara reduced symptoms by 42% over 12 weeks versus placebo.",
            "claim_type": "efficacy",
        },
        # Different patient population (children vs adults)
        {
            "claim_id": "diff_pop",
            "claim_text": "Novara is indicated in children with allergic rhinitis.",
            "claim_type": "patient_population",
        },
        # Opposite polarity (does not improve vs improves) -> NOT duplicate, SHOULD flag conflict
        {
            "claim_id": "opp_pol",
            "claim_text": "Novara does not improve lung function significantly in adults.",
            "claim_type": "efficacy",
        },
        # Different comparator (versus baseline vs versus placebo)
        {
            "claim_id": "diff_comp",
            "claim_text": "Novara reduced symptoms by 42% over 24 weeks versus baseline.",
            "claim_type": "efficacy",
        },
        # Completely unrelated claim -> no duplicate
        {
            "claim_id": "no_dup",
            "claim_text": "Store Novara vials upright away from direct sunlight.",
            "claim_type": "safety",
        },
    ]
    out = await DuplicateCheckTool().invoke(
        {}, {"claims": candidates, "existing_claims": existing}, _ctx()
    )
    assert out.duplicate_count == 0
    assert all(r.status == "none" for r in out.results)
    assert any(c.claim_id == "opp_pol" and c.category == "polarity" for c in out.conflicts)


async def test_product_and_tenant_scope_and_in_run_duplicates():
    provider = _FakeClaimsProvider(
        [
            ExistingClaimRecord(
                id=50,
                claim_text="Novara reduced symptoms by 42%.",
                claim_type="efficacy",
                tenant_id=99,
                brand_id=1,
            ),
            ExistingClaimRecord(
                id=51,
                claim_text="Novara reduced symptoms by 42%.",
                claim_type="efficacy",
                tenant_id=1,
                brand_id=2,
            ),
            ExistingClaimRecord(
                id=52,
                claim_text="Novara reduced symptoms by 42%.",
                claim_type="efficacy",
                tenant_id=1,
                brand_id=1,
                product_name="Velora",
            ),
        ]
    )
    # The match is scoped to tenant 1, brand 1 and Novara.
    # Also include an in-run duplicate across pages 1 and 3.
    out = await DuplicateCheckTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "c1",
                    "claim_text": "Novara reduced symptoms by 42%.",
                    "claim_type": "efficacy",
                    "brand_id": 1,
                    "product_name": "Novara",
                    "page_number": 1,
                },
                {
                    "claim_id": "c2",
                    "claim_text": "Novara reduced symptoms by 42%.",
                    "claim_type": "efficacy",
                    "brand_id": 1,
                    "product_name": "Novara",
                    "page_number": 3,
                },
            ],
            "brand_id": 1,
        },
        _ctx(tenant_id=1, claims_provider=provider),
    )
    assert provider.calls[0]["tenant_id"] == 1
    assert out.results[0].status == "none"
    assert out.results[1].status == "in_run_duplicate"
    assert "c1" in out.results[1].matching_claim_ids
    assert out.duplicate_count == 1


async def test_cms_conflict_detection_and_pg_trgm_provider_contract():
    from agent_studio.tools.catalog.duplicate_check.pg_trgm_provider import PgTrgmClaimsProvider

    executed: list[tuple[str, tuple]] = []

    class _Cursor:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=()):
            executed.append((sql, params))

        def fetchall(self):
            if "set_config" in executed[-1][0]:
                return []
            return [
                (
                    88,
                    "Novara is indicated in patients aged 18 years and above.",
                    "patient_population",
                    "approved",
                    1,
                    1,
                    None,
                    0.72,
                ),
                (
                    89,
                    "Store Novara at 2-8°C in a refrigerator.",
                    "safety",
                    "approved",
                    1,
                    1,
                    None,
                    0.65,
                ),
            ]

    class _Conn:
        def cursor(self):
            return _Cursor()

        def close(self):
            pass

    provider = PgTrgmClaimsProvider(lambda: _Conn(), similarity_threshold=0.3)
    out = await DuplicateCheckTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "age1",
                    "claim_text": "Novara is indicated in patients aged 12 years and above.",
                    "claim_type": "patient_population",
                    "brand_id": 1,
                },
                {
                    "claim_id": "sto1",
                    "claim_text": "Store Novara at 15-25°C in a refrigerator.",
                    "claim_type": "safety",
                    "brand_id": 1,
                },
            ],
            "brand_id": 1,
        },
        _ctx(tenant_id=1, claims_provider=provider),
    )
    assert out.similarity_backend == "pg_trgm_plus_cms_guards"
    assert any("set_config('app.current_tenant_id'" in sql for sql, _ in executed)
    assert any("similarity(" in sql for sql, _ in executed)
    assert any(c.claim_id == "age1" and c.category == "age" for c in out.conflicts)
    assert any(c.claim_id == "sto1" and c.category == "storage" for c in out.conflicts)
