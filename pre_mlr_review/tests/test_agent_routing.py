"""Content routing: get_relevant_agents() keeps agents whose groups were detected.

Tested with stand-in agents so the mechanism is checked independently of the
live checklist agents (which judge the whole material and so match any content).
"""

from __future__ import annotations

import pytest

from mlr_backend.agents import registry
from mlr_backend.agents.base import CheckAgent
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType, ReviewScope


def _agent(agent_id: str, area: str, groups: set[Group], always_run: bool = False) -> type:
    attrs = {
        "id": agent_id, "review_area": area, "sub_category": "s", "title": agent_id,
        "applicable_material_types": {MaterialType.DETAIL_AID},
        "target_groups": groups, "source_doc_types": set(), "always_run": always_run,
        "run": lambda self, ctx, svc: None,
    }
    return type(agent_id.replace(".", "_"), (CheckAgent,), attrs)


@pytest.fixture
def stand_ins(monkeypatch):
    agents = [
        _agent("medical.moa", "Medical", {Group.MECHANISM_OF_ACTION}),
        _agent("medical.efficacy", "Medical", {Group.EFFICACY_CLAIM, Group.STATISTICAL_DATA}),
        _agent("legal.trademark", "Legal", {Group.TRADEMARK_BRAND}),
        _agent("medical.red_flags", "Medical", {Group.EFFICACY_CLAIM}, always_run=True),
    ]
    monkeypatch.setattr(registry, "_REGISTRY", agents)
    monkeypatch.setattr(registry, "_AGENTS_LOADED", True)
    return agents


def _ids(detected, scope=ReviewScope.ALL):
    return [a.id for a in registry.get_relevant_agents(detected, MaterialType.DETAIL_AID, scope)]


def test_agents_matching_detected_groups_are_selected(stand_ins) -> None:
    assert "medical.moa" in _ids({Group.MECHANISM_OF_ACTION})


def test_agents_without_matching_groups_are_excluded(stand_ins) -> None:
    assert "legal.trademark" not in _ids({Group.MECHANISM_OF_ACTION})


def test_always_run_agents_are_selected_regardless_of_content(stand_ins) -> None:
    assert "medical.red_flags" in _ids({Group.TRADEMARK_BRAND})


def test_multiple_groups_select_the_union(stand_ins) -> None:
    assert set(_ids({Group.MECHANISM_OF_ACTION, Group.TRADEMARK_BRAND})) == {
        "medical.moa", "legal.trademark", "medical.red_flags"}


def test_scope_still_applies(stand_ins) -> None:
    assert set(_ids({Group.MECHANISM_OF_ACTION, Group.TRADEMARK_BRAND}, ReviewScope.LEGAL)) == {"legal.trademark"}


def test_selection_order_is_deterministic(stand_ins) -> None:
    ids = _ids({Group.MECHANISM_OF_ACTION, Group.EFFICACY_CLAIM, Group.TRADEMARK_BRAND})
    assert ids == sorted(ids)
