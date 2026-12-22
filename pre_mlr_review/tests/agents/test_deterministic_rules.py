"""Deterministic checklist rules: each fires on its pattern and stays quiet otherwise."""

from __future__ import annotations

import pytest

from mlr_backend.agents.context import ReviewContext
from mlr_backend.agents.deterministic_rules import deterministic_findings
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType

_OK = "Ask your doctor. Take as prescribed. Reviewed by Medical Affairs."


@pytest.mark.parametrize("item, groups, style, clean", [
    (14, {Group.EFFICACY_CLAIM: ["Relapses fell 30% (p<0.01)."]}, None,
     {Group.EFFICACY_CLAIM: ["Relapses fell 30% at week 12 (p<0.01)."]}),
    (18, {Group.EFFICACY_CLAIM: ["Efficacy comparable to interferon."]}, None,
     {Group.EFFICACY_CLAIM: ["Efficacy comparable to interferon (95% CI 0.8-1.1)."]}),
    (22, {Group.EFFICACY_CLAIM: ["Relapses fell by 30.8% at week 48."]}, None,
     {Group.EFFICACY_CLAIM: ["Relapses fell by 30.8% at week 48 (N=1200)."]}),
    (30, {Group.SAFETY_INFORMATION: ["Generally well-tolerated."]}, None,
     {Group.SAFETY_INFORMATION: ["Well-tolerated; nausea 8%."]}),
    (73, {Group.STATISTICAL_DATA: ["HR 0.69, p=0.001"]}, None,
     {Group.STATISTICAL_DATA: ["HR 0.69, p=0.001*"]}),
    (74, {Group.DISCLAIMER: ["See full PI."]}, None,
     {Group.DISCLAIMER: ["See full PI. Ask your doctor."]}),
    (80, {Group.DISCLAIMER: [_OK]}, ["Efficacy headline 24pt", "Safety text 8pt"],
     ["Efficacy headline 24pt", "Safety text 14pt"]),
    (88, {Group.SPECIAL_POPULATION: ["Not studied in pregnancy."]}, None,
     {Group.SPECIAL_POPULATION: ["Pregnancy: see PLLR section."]}),
    (116, {Group.DOSING_ADMINISTRATION: ["300 mg IV every 6 months."]}, None,
     {Group.DOSING_ADMINISTRATION: ["300 mg IV every 6 months, as prescribed."]}),
    (122, {Group.SPEAKER_SLIDE: ["Symposium slide 1"]}, None,
     {Group.SPEAKER_SLIDE: ["Symposium slide 1. Disclosure: speaker fee."]}),
    (124, {Group.FOOTER_METADATA: ["NEU-2026-001"]}, None,
     {Group.FOOTER_METADATA: ["NEU-2026-001 Reviewed by J. Doe"]}),
])
def test_rule_fires_on_pattern_and_not_on_clean_text(item, groups, style, clean) -> None:
    def keys(g, facts):
        ctx = ReviewContext(MaterialType.DETAIL_AID, "d.pdf", g, style_facts=facts)
        return {f.item_key for f in deterministic_findings(ctx, g, {item}) if f.verdict.value == "not_supported"}

    assert f"item_{item}" in keys(groups, style)
    if item == 80:
        assert f"item_{item}" not in keys(groups, clean)
    else:
        assert f"item_{item}" not in keys(clean, style)


def test_only_wanted_items_are_returned() -> None:
    g = {Group.EFFICACY_CLAIM: ["Relapses fell 30%."]}
    ctx = ReviewContext(MaterialType.DETAIL_AID, "d.pdf", g)
    assert {f.item_key for f in deterministic_findings(ctx, g, {14})} == {"item_14"}


def test_plural_timeframes_count_as_a_timeframe() -> None:
    g = {Group.EFFICACY_CLAIM: ["Relapses fell 30.8% over 96 weeks (p<0.001)."]}
    ctx = ReviewContext(MaterialType.DETAIL_AID, "d.pdf", g)
    assert not deterministic_findings(ctx, g, {14})
