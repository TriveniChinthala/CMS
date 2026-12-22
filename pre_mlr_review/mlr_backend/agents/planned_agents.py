"""The 57 checklist agents: the full 484-item checklist, driven by the registry.

The checklist (``checklist_registry.json``, generated from the consolidation
spreadsheet) is grouped into 57 planned agents. Each becomes exactly one agent
that judges all of its items - passing each item's wording to the model and
returning a verdict per item - through one of the plan's two engines:

* ``PlannedRuleAgent`` - judged against the material itself and its style
  facts; no retrieval. Items are sent in batches of at most
  ``_RULE_BATCH_CAP`` per model call, and the deterministic checks for its items
  (clinical-format regex rules, trademark marking) run alongside the model.
* ``PlannedGroundedAgent`` - one retrieval from the agent's source documents,
  per-item verdicts with verbatim-quote verification.

Items are filtered to the material type under review.
"""

from __future__ import annotations

import logging
from typing import ClassVar

from mlr_backend.agents.base import (
    ChecklistResult,
    CheckResult,
    GroundedCheckAgent,
    all_texts,
    apply_product_match_guardrail,
    build_multi_finding_result,
    compress_query,
    format_evidence,
    format_texts_by_group,
    parse_findings_from_llm,
)
from mlr_backend.agents.checklist_registry import ChecklistItem, PlannedAgent, load_registry
from mlr_backend.agents.context import ReviewContext
from mlr_backend.agents.deterministic_rules import deterministic_findings
from mlr_backend.agents.models import Finding
from mlr_backend.agents.registry import register_agent
from mlr_backend.agents.rule_batch import RuleBatchAgent, checklist_results_from_findings
from mlr_backend.agents.services import Services
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import CheckStatus, MaterialType, SourceDoc
from mlr_backend.core.prompts import load_prompt

log = logging.getLogger(__name__)

# The plan's cap: past ~15 heterogeneous rules per call the model loses focus.
_RULE_BATCH_CAP = 15
# Checklist items judge the material as a whole, so they see all classified text.
_ALL_CONTENT = frozenset(g for g in Group if g is not Group.STYLE_FORMATTING)
_NA_TEXT = "(not applicable)"
_WHOLE_MATERIAL = (
    "Return at least one finding for EVERY listed item - no item may be left out. "
    'If an item concerns the material as a whole (for example a required statement '
    'is absent), use promotional_text "(whole material)". If an item does not apply '
    "(the material has nothing it covers, e.g. it asks about graphs and there are "
    f'none), return it with promotional_text "{_NA_TEXT}", verdict supported and a '
    "rationale saying why it does not apply."
)
_NOT_ASSESSED = "The automated review returned no verdict for this item; manual review required."


def _item_key(item: ChecklistItem) -> str:
    return f"item_{item.item_number}"


def _split_not_applicable(findings: list[Finding]) -> tuple[list[Finding], dict[str, str]]:
    """Separate the model's "item does not apply" answers from real findings."""
    kept = [f for f in findings if f.promotional_text.strip() != _NA_TEXT]
    na = {f.item_key: f.rationale for f in findings if f.promotional_text.strip() == _NA_TEXT}
    return kept, na


def _complete_rows(
    rows: list[ChecklistResult], items: list[ChecklistItem], na: dict[str, str]
) -> list[ChecklistResult]:
    """One row per item: judged, not applicable, or flagged as not assessed."""
    have = {r.checklist_id for r in rows}
    for i in items:
        if i.item_number in have:
            continue
        if _item_key(i) in na:
            rows.append(ChecklistResult(i.item_number, i.text, "NOT_APPLICABLE",
                                        na[_item_key(i)] or "Does not apply to this material."))
        else:
            rows.append(ChecklistResult(i.item_number, i.text, "NEEDS_REVIEW", _NOT_ASSESSED,
                                        recommendation="Review this item manually."))
    return sorted(rows, key=lambda r: r.checklist_id)


def _finish(result: CheckResult, items: list[ChecklistItem], na: dict[str, str]) -> CheckResult:
    """Complete the item rows and keep the check status consistent with them."""
    result.checklist_results = _complete_rows(list(result.checklist_results or []), items, na)
    statuses = {r.status for r in result.checklist_results}
    if statuses == {"NOT_APPLICABLE"}:
        result.status = CheckStatus.NOT_APPLICABLE
        result.rationale = "None of this check's checklist items apply to this material's content."
    elif "NEEDS_REVIEW" in statuses and result.status is CheckStatus.PASS:
        result.status = CheckStatus.NEEDS_REVIEW
    return result


class _PlannedMixin:
    """Shared item handling: the class carries all its items, a run uses the applicable ones."""

    _items: ClassVar[tuple[ChecklistItem, ...]] = ()
    _planned: ClassVar[PlannedAgent]

    def _applicable_items(self, ctx: ReviewContext) -> list[ChecklistItem]:
        items = [i for i in self._items if i.applies_to(ctx.material_type)]
        if getattr(ctx, "applicable_item_numbers", None) is not None:
            items = [i for i in items if i.item_number in ctx.applicable_item_numbers]
        return items

    def _scope_to(self, items: list[ChecklistItem]) -> None:
        """Restrict this (per-review) instance to ``items``."""
        self._run_items = list(items)
        self._checklist_catalogue = [(i.item_number, i.text, "") for i in items]
        self._checklist_item_key_mapping = {i.item_number: [_item_key(i)] for i in items}

    def _not_applicable(self) -> CheckResult:
        return self._empty_result(  # type: ignore[attr-defined]
            CheckStatus.NOT_APPLICABLE,
            "None of this check's checklist items apply to this material type.",
        )


class PlannedRuleAgent(_PlannedMixin, RuleBatchAgent):
    """Generic rule engine: per-item verdicts, batched, plus deterministic checks."""

    target_groups = set(_ALL_CONTENT)

    async def run(self, ctx: ReviewContext, svc: Services) -> CheckResult:
        items = self._applicable_items(ctx)
        if not items:
            return self._not_applicable()
        self._scope_to(items)
        self._na: dict[str, str] = {}
        return _finish(await super().run(ctx, svc), items, self._na)

    def _apply_deterministic_rules(
        self, ctx: ReviewContext, texts_by_group: dict[Group, list[str]]
    ) -> list[Finding]:
        return deterministic_findings(ctx, texts_by_group, {i.item_number for i in self._run_items})

    async def _apply_llm_rules(
        self, ctx: ReviewContext, texts_by_group: dict[Group, list[str]], svc: Services
    ) -> list[Finding]:
        """Send the items in batches of ``_RULE_BATCH_CAP`` (one model call each)."""
        items = self._run_items
        findings: list[Finding] = []
        try:
            for start in range(0, len(items), _RULE_BATCH_CAP):
                self._scope_to(items[start:start + _RULE_BATCH_CAP])
                batch, na = _split_not_applicable(
                    await super()._apply_llm_rules(ctx, texts_by_group, svc))
                findings += batch
                self._na.update(na)
        finally:
            self._scope_to(items)
        return findings


class PlannedGroundedAgent(_PlannedMixin, GroundedCheckAgent):
    """Generic grounded engine: one retrieval, per-item verdicts with verified quotes."""

    target_groups = set(_ALL_CONTENT)

    def _build_retrieval_query(self, texts_by_group: dict[Group, list[str]]) -> str:
        return compress_query(all_texts(texts_by_group), prefix=self._planned.theme, max_chars=800)

    def _focus(self) -> str:
        return (
            f"For THIS check you are an MLR reviewer for {self.review_area}: {self._planned.theme}. "
            "Assess the promotional content against the source evidence for EACH checklist "
            "item listed in the user message, using that item's key as item_key. "
            "Judge per ITEM, not per text: for each item cite only the few promotional "
            "texts that bear on it - do not assess every text against every item. "
            + _WHOLE_MATERIAL
        )

    def _returned_no_findings(self, raw: str) -> bool:
        """True when the model answered validly with an empty findings list."""
        try:
            return self._verdict_json(raw).get("findings") == []
        except Exception:  # noqa: BLE001 - unparseable output is not "no findings"
            return False

    async def run(self, ctx: ReviewContext, svc: Services) -> CheckResult:
        items = self._applicable_items(ctx)
        if not items:
            return self._not_applicable()
        self._scope_to(items)
        texts_by_group = ctx.texts_by_group(*self.target_groups)
        if not texts_by_group:
            return self._empty_result(CheckStatus.NOT_APPLICABLE, "No promotional content to check.")

        sources = {s for s in self.source_doc_types if s is not SourceDoc.NONE}
        evidence, early = await self._retrieve_evidence(svc, texts_by_group, sources)
        if early is not None:
            return early

        # Visual brand checks need the layout facts (fonts, sizes, colours) too.
        style = (
            ["", "=== STYLE & LAYOUT FACTS ===", *(f"- {f}" for f in ctx.style_facts)]
            if SourceDoc.BRAND_GUIDELINES in sources and ctx.style_facts else []
        )
        user = "\n".join([
            f"CHECK: {self.title}",
            "",
            "=== CHECKLIST ITEMS (item_key: requirement) ===",
            *(f"- {_item_key(i)}: {i.text}" for i in items),
            "",
            "=== PROMOTIONAL CONTENT (by group) ===",
            format_texts_by_group(texts_by_group),
            *style,
            "",
            "=== SOURCE EVIDENCE ===",
            format_evidence(evidence),
            "",
            "Return your findings as a single JSON object.",
        ])
        system = f"{load_prompt('multi_finding_system')}\n\n{self._focus()}"
        raw = await (svc.check_llm or svc.llm).complete(system=system, user=user, json_mode=True)

        evidence = await self._with_quoted_passages(svc, raw, evidence)
        findings, na = _split_not_applicable(parse_findings_from_llm(raw, evidence, self.id))
        findings += deterministic_findings(ctx, texts_by_group, {i.item_number for i in items})
        if not findings and na:
            return _finish(self._empty_result(CheckStatus.PASS, ""), items, na)
        if not findings:
            if self._returned_no_findings(raw):
                return self._empty_result(
                    CheckStatus.NOT_APPLICABLE,
                    "None of this check's checklist items apply to this material's content.",
                )
            return _finish(self._empty_result(
                CheckStatus.NEEDS_REVIEW,
                "Could not interpret the automated result; manual review required.",
            ), items, {})
        apply_product_match_guardrail(findings)
        result = build_multi_finding_result(
            agent_id=self.id,
            review_area=self.review_area,
            sub_category=self.sub_category,
            title=self.title,
            findings=findings,
            target_groups=sorted(g.value for g in self.target_groups),
            examined={g.value: texts for g, texts in texts_by_group.items()},
            retrieval_query=self._build_retrieval_query(texts_by_group),
        )
        result.checklist_results = checklist_results_from_findings(
            self._checklist_catalogue, self._checklist_item_key_mapping, findings
        )
        # Judged per checklist item, not per sentence: untouched text isn't a review item.
        result.unassessed_texts_need_review = False
        return _finish(result, items, na)


def make_planned_agent(planned: PlannedAgent, items: list[ChecklistItem]) -> type:
    """Build the agent class for ``planned``, evaluating ``items``."""
    slug = planned.agent_id.lower().replace("-", "_")
    attrs: dict = {
        "id": f"{planned.review_area.lower()}.plan_{slug}",
        "review_area": planned.review_area,
        "sub_category": planned.theme,
        "title": planned.theme,
        "checklist_id": planned.agent_id,
        "applicable_material_types": set(MaterialType),
        "source_doc_types": {SourceDoc(s) for s in planned.source_docs} or {SourceDoc.NONE},
        "_items": tuple(items),
        "_planned": planned,
        "_checklist_catalogue": [(i.item_number, i.text, "") for i in items],
        "_checklist_item_key_mapping": {i.item_number: [_item_key(i)] for i in items},
        "__module__": __name__,
    }
    if planned.kind != "grounded":
        attrs["specialty"] = planned.theme
        attrs["rules_prompt"] = (
            f"For THIS check you are an MLR reviewer for {planned.review_area}: {planned.theme}. "
            "Apply ONLY the checklist rules listed under RULES in the user message and return "
            "findings for every rule, with item_key exactly as listed. If a rule "
            "cannot be judged from the text and style facts, use verdict cannot_verify. "
            + _WHOLE_MATERIAL
        )
    base = PlannedGroundedAgent if planned.kind == "grounded" else PlannedRuleAgent
    return type(f"Planned_{slug}", (base,), attrs)


def register_planned_agents() -> None:
    """Register one agent per planned agent - 57 in all, owning all 484 items."""
    reg = load_registry()
    for planned in reg.agents.values():
        register_agent(make_planned_agent(planned, reg.items_for(planned.agent_id)))
    log.info("Checklist agents registered: %d covering %d checklist item(s)",
             len(reg.agents), len(reg.items))
