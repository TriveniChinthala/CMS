"""Tests for ReviewContext (group -> texts model)."""

from __future__ import annotations

from mlr_backend.agents.context import ReviewContext
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType


def _ctx(groups: dict[Group, list[str]]) -> ReviewContext:
    return ReviewContext(MaterialType.WEBPAGE, "doc", groups)


def test_texts_for_unions_requested_groups() -> None:
    ctx = _ctx({Group.EFFICACY_CLAIM: ["a", "b"], Group.DISCLAIMER: ["c"]})
    assert ctx.texts_for(Group.EFFICACY_CLAIM) == ["a", "b"]
    assert set(ctx.texts_for(Group.EFFICACY_CLAIM, Group.DISCLAIMER)) == {"a", "b", "c"}


def test_texts_for_deduplicates_across_groups() -> None:
    ctx = _ctx({Group.EFFICACY_CLAIM: ["x"], Group.STATISTICAL_DATA: ["x", "y"]})
    assert ctx.texts_for(Group.EFFICACY_CLAIM, Group.STATISTICAL_DATA) == ["x", "y"]


def test_texts_by_group_excludes_empty_groups() -> None:
    ctx = _ctx({Group.EFFICACY_CLAIM: ["a"]})
    assert ctx.texts_by_group(Group.EFFICACY_CLAIM, Group.DISCLAIMER) == {
        Group.EFFICACY_CLAIM: ["a"]
    }


def test_group_counts_and_map() -> None:
    ctx = _ctx({Group.EFFICACY_CLAIM: ["a", "b"], Group.DISCLAIMER: ["c"]})
    assert ctx.group_counts() == {"efficacy_claim": 2, "disclaimer": 1}
    assert ctx.groups_map() == {"efficacy_claim": ["a", "b"], "disclaimer": ["c"]}
