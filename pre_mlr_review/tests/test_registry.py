"""Registry: the 57 checklist agents load, one per planned agent, scoped by area."""

from __future__ import annotations

from collections import Counter

from mlr_backend.agents.checklist_registry import load_registry
from mlr_backend.agents.registry import get_agents, get_agents_for, load_all_agents
from mlr_backend.core.enums import MaterialType, ReviewScope


def _expected_ids() -> set[str]:
    return {
        f"{a.review_area.lower()}.plan_{a.agent_id.lower().replace('-', '_')}"
        for a in load_registry().agents.values()
    }


def test_all_57_checklist_agents_register() -> None:
    load_all_agents()
    ids = [a.id for a in get_agents()]
    assert len(ids) == 57
    assert set(ids) == _expected_ids()


def test_every_agent_applies_to_every_material_type() -> None:
    # Item applicability is filtered inside each agent; the agent itself is offered for all types.
    load_all_agents()
    for material in MaterialType:
        assert {a.id for a in get_agents_for(material)} == _expected_ids()


def test_scope_selects_only_that_area() -> None:
    load_all_agents()
    per_area = Counter(a.review_area for a in load_registry().agents.values())
    for scope, area in [(ReviewScope.MEDICAL, "Medical"), (ReviewScope.LEGAL, "Legal"),
                        (ReviewScope.REGULATORY, "Regulatory"), (ReviewScope.MARKETING, "Marketing")]:
        agents = get_agents_for(MaterialType.DETAIL_AID, scope)
        assert all(a.review_area == area for a in agents)
        assert len(agents) == per_area[area]
    assert len(get_agents_for(MaterialType.DETAIL_AID, ReviewScope.ALL)) == 57
