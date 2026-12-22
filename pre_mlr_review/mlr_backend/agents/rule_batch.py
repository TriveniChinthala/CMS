"""Base class for checklist-style rule-based check agents.

RuleBatchAgent evaluates self-contained checklist rules directly from promotional
content and style/layout facts, without performing RAG retrieval. It supports
both deterministic (regex/python) rules and LLM-assisted batch evaluation.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, ClassVar

from mlr_backend.agents.base import CheckAgent, CheckResult, ChecklistResult, FlaggedContent, ContentAssessment, Evidence
from mlr_backend.agents.context import ReviewContext
from mlr_backend.agents.models import (
    Finding,
    Severity,
    Verdict,
    aggregate_findings_confidence,
    build_findings_rationale,
    rollup_findings_status,
)
from mlr_backend.agents.services import Services
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import CheckStatus, MaterialType
from mlr_backend.core.prompts import load_prompt

log = logging.getLogger(__name__)


def _to_float(value: Any) -> float:
    """Parse a model-supplied number; non-numeric values count as unreported (0.0)."""
    try:
        return max(float(value), 0.0)
    except (TypeError, ValueError):
        return 0.0


class RuleBatchAgent(CheckAgent):
    """Base class for rule-based check agents (MED-R series).

    Subclasses define the checklist items, target groups, and optional
    deterministic checks. The run flow:
    1. Gather texts from target groups.
    2. Run deterministic checks.
    3. Batch the remaining rules to the LLM.
    4. Roll up findings to compute overall status.
    """

    # Subclasses must override this to load check focus/rules prompt
    rules_prompt: str = ""
    specialty: str = ""

    # Class attribute to control if this agent needs style and layout facts
    needs_style_facts: ClassVar[bool] = True

    # Optional: define a catalogue of checklist items this agent covers.
    # Each tuple: (checklist_id: int, requirement: str, jurisdiction_tag: str)
    # When populated the agent automatically derives per-checklist reporting
    # from its Findings, using the same pattern as GroundedCheckAgent.
    _checklist_catalogue: ClassVar[list[tuple[int, str, str]]] = []

    # Optional mapping from checklist_id → list[item_key strings] that should
    # be attributed to that checklist.  When absent, ALL item_keys are attributed
    # to ALL checklists in the catalogue (broadest match).
    _checklist_item_key_mapping: ClassVar[dict[int, list[str]]] = {}

    def __init__(self) -> None:
        super().__init__()
        # Default batch size cap
        self.batch_size: int = 15

    async def run(self, ctx: ReviewContext, svc: Services) -> CheckResult:
        """Execute deterministic checks and batched LLM rules."""
        texts_by_group = ctx.texts_by_group(*self.target_groups)

        # If no content, check if we still have style facts to evaluate
        if not texts_by_group and not (self.needs_style_facts and ctx.style_facts):
            return self._empty_result(
                CheckStatus.NOT_APPLICABLE,
                "No relevant content or style facts found for rule validation.",
            )

        # 1. Deterministic checks - certain by construction unless they say otherwise
        findings = self._apply_deterministic_rules(ctx, texts_by_group)
        for finding in findings:
            if not finding.confidence:
                finding.confidence = 1.0

        # 2. LLM-assisted checks
        llm_findings = await self._apply_llm_rules(ctx, texts_by_group, svc)
        findings.extend(llm_findings)

        if not findings:
            return self._empty_result(
                CheckStatus.NEEDS_REVIEW,
                "No rule evaluations could be completed; manual review required.",
            )

        # 3. Status rollup
        status = rollup_findings_status(findings)

        # Convert findings to legacy structures for backward compatibility
        legacy_flagged = [
            FlaggedContent(text=f.promotional_text, issue=f.rationale)
            for f in findings
            if f.verdict == Verdict.NOT_SUPPORTED
        ]

        # Construct CheckResult
        result = CheckResult(
            check_id=self.id,
            review_area=self.review_area,
            sub_category=self.sub_category,
            title=self.title,
            status=status,
            rationale=build_findings_rationale(findings),
            confidence=aggregate_findings_confidence(findings),
            retrieval_confidence=0.0,
            evidence=[],
            flagged_content=legacy_flagged,
            assessments=self._assessments_from_findings(findings),
            unassessed_texts_need_review=False,
            target_groups=sorted(g.value for g in self.target_groups),
            examined={g.value: texts for g, texts in texts_by_group.items()},
            retrieval_query="",
        )

        # Derive per-checklist breakdown from findings when catalogue is declared.
        if self._checklist_catalogue:
            self._derive_checklist_results_from_findings(result, findings)

        return result

    def _checklist_id_for(self, item_key: str) -> int | None:
        """The checklist item an item_key belongs to.

        Falls back to a checklist number inside the key (e.g. "Checklist Item 14").
        """
        requirements = {cid for cid, _req, _tag in self._checklist_catalogue}
        for cid, keys in self._checklist_item_key_mapping.items():
            if item_key in keys and cid in requirements:
                return cid
        for number in re.findall(r"\d+", item_key):
            if int(number) in requirements:
                return int(number)
        return None

    def _rule_for(self, item_key: str) -> str:
        """The checklist requirement an item_key was judged against (#id + text)."""
        cid = self._checklist_id_for(item_key)
        requirements = {c: req for c, req, _tag in self._checklist_catalogue}
        return f"#{cid} {requirements[cid]}" if cid is not None else ""

    def _allowed_item_keys(self) -> list[str]:
        """Prompt lines naming each valid item_key and the checklist rule it checks."""
        return [
            f"- {key}: {self._rule_for(key)}"
            for keys in self._checklist_item_key_mapping.values()
            for key in keys
            if self._rule_for(key)
        ]

    def _assessments_from_findings(self, findings: list[Finding]) -> list[ContentAssessment]:
        """Per-item verdicts so each rule finding shows its own why, confidence and rule."""
        return [
            ContentAssessment(
                content=f.promotional_text,
                verdict=f.verdict.value,
                # Item confidence is on the report's 0-100 scale.
                confidence=min(f.confidence if f.confidence > 1 else f.confidence * 100.0, 100.0),
                reason=f.rationale,
                suggestion=f.suggestion,
                rule=self._rule_for(f.item_key),
                checklist_id=self._checklist_id_for(f.item_key),
            )
            for f in findings
            if f.promotional_text
        ]

    def _apply_deterministic_rules(
        self, ctx: ReviewContext, texts_by_group: dict[Group, list[str]]
    ) -> list[Finding]:
        """Subclasses can override this to perform regex or logic-based checks first.

        Returns a list of Findings.
        """
        return []

    async def _apply_llm_rules(
        self, ctx: ReviewContext, texts_by_group: dict[Group, list[str]], svc: Services
    ) -> list[Finding]:
        """Batch evaluate checklist rules using LLM."""
        # Format promotional texts and style facts for prompt
        promo_text_block = ""
        for gp, texts in texts_by_group.items():
            promo_text_block += f"\n--- {gp.value} ---\n"
            for t in texts:
                promo_text_block += f"- {t}\n"

        system_prompt = load_prompt("rule_assessment_system") + f"\n\n{self.rules_prompt}"
        
        user_prompt_lines = [
            f"CHECK: {self.title}",
            f"MATERIAL TYPE: {ctx.material_type.value if hasattr(ctx, 'material_type') else 'unknown'}",
            "",
            "=== PROMOTIONAL TEXTS ===",
            f"{promo_text_block if promo_text_block else 'No promotional texts found.'}",
        ]

        if self.needs_style_facts:
            style_facts_block = "\n".join(f"- {fact}" for fact in ctx.style_facts) if ctx.style_facts else "None"
            user_prompt_lines.extend([
                "",
                "=== STYLE & LAYOUT FACTS ===",
                style_facts_block,
            ])

        allowed = self._allowed_item_keys()
        if allowed:
            user_prompt_lines.extend([
                "",
                "=== RULES (use exactly one of these item_key values per finding) ===",
                *allowed,
            ])

        user_prompt_lines.extend([
            "",
            "Evaluate these inputs against the rules and return your findings as a JSON object."
        ])
        
        user_prompt = "\n".join(user_prompt_lines)

        try:
            raw = await (svc.check_llm or svc.llm).complete(
                system=system_prompt, user=user_prompt, json_mode=True
            )
            return self._parse_rule_findings(raw)
        except Exception:
            log.exception("[%s] LLM rule evaluation call failed", self.id)
            return []

    def _parse_rule_findings(self, raw: str) -> list[Finding]:
        """Parse raw LLM JSON response into a list of Finding objects for rules."""
        cleaned = re.sub(r"```(?:json)?", "", raw).strip()
        try:
            data = json.loads(cleaned)
        except json.JSONDecodeError:
            match = re.search(r"\{.*\}", cleaned, re.DOTALL)
            if match:
                data = json.loads(match.group())
            else:
                log.error("[%s] No JSON found in response: %s", self.id, cleaned[:200])
                return []

        findings: list[Finding] = []
        for item in data.get("findings", []):
            if not isinstance(item, dict):
                continue

            item_key = str(item.get("item_key", "unknown")).strip()
            promo_text = str(item.get("promotional_text", "")).strip()
            
            # Map verdict string to enum
            verdict_str = str(item.get("verdict", "cannot_verify")).lower()
            try:
                verdict = Verdict(verdict_str)
            except ValueError:
                verdict = Verdict.CANNOT_VERIFY

            # Map severity string to enum
            severity_str = str(item.get("severity", "medium")).lower()
            try:
                severity = Severity(severity_str)
            except ValueError:
                severity = Severity.MEDIUM

            findings.append(
                Finding(
                    item_key=item_key,
                    promotional_text=promo_text,
                    verdict=verdict,
                    severity=severity,
                    rationale=str(item.get("rationale", "")).strip(),
                    suggestion=str(item.get("suggestion", "")).strip() if verdict == Verdict.NOT_SUPPORTED else "",
                    citations=[],
                    confidence=_to_float(item.get("confidence")),
                    source_matches_product=None,
                )
            )

        return findings

    def _empty_result(self, status: CheckStatus, rationale: str) -> CheckResult:
        """Build an empty CheckResult."""
        return CheckResult(
            check_id=self.id,
            review_area=self.review_area,
            sub_category=self.sub_category,
            title=self.title,
            status=status,
            rationale=rationale,
        )

    def _derive_checklist_results_from_findings(
        self, result: CheckResult, findings: list[Finding]
    ) -> None:
        """Populate result.checklist_results from Finding objects."""
        result.checklist_results = checklist_results_from_findings(
            self._checklist_catalogue, self._checklist_item_key_mapping, findings
        )


def checklist_results_from_findings(
    catalogue: list[tuple[int, str, str]],
    key_mapping: dict[int, list[str]],
    findings: list[Finding],
) -> list[ChecklistResult]:
    """Roll findings up into one ChecklistResult per checklist item.

    Findings are matched to an item through ``key_mapping`` (item -> item_keys);
    with no mapping for an item, every finding counts toward it. Items with no
    findings are skipped (not applicable). Worst verdict wins; the reason lists
    only the findings behind that status, and supporting evidence is the
    verified source quotes of those findings.
    """
    def _dedup(values: list[str]) -> list[str]:
        out: list[str] = []
        for v in values:
            if v and v not in out:
                out.append(v)
        return out

    results: list[ChecklistResult] = []
    for cid, req, _tag in catalogue:
        keys = key_mapping.get(cid)
        relevant = [f for f in findings if keys is None or f.item_key in keys]
        if not relevant:
            continue
        if any(f.verdict == Verdict.NOT_SUPPORTED for f in relevant):
            status = "FAIL"
        elif any(f.verdict == Verdict.CANNOT_VERIFY for f in relevant):
            status = "NEEDS_REVIEW"
        else:
            status = "PASS"
        # Only the reasons behind the status - a supported item's reason must
        # not explain a FAIL/NEEDS_REVIEW row.
        driving = {"FAIL": Verdict.NOT_SUPPORTED, "NEEDS_REVIEW": Verdict.CANNOT_VERIFY}.get(status)
        reasons = [f.rationale for f in relevant if f.rationale and (driving is None or f.verdict == driving)]
        recommendation = " | ".join(_dedup([f.suggestion for f in relevant if f.suggestion]))
        if not recommendation and status in ("FAIL", "NEEDS_REVIEW"):
            recommendation = "Review the identified content against the requirement."
        results.append(
            ChecklistResult(
                checklist_id=cid,
                requirement=req,
                status=status,
                reason=" | ".join(_dedup(reasons)) or "No specific reasoning provided.",
                supporting_evidence=_dedup([
                    c.quote for f in relevant for c in f.citations if c.verified_verbatim
                ]),
                recommendation=recommendation,
                reviewed_content=_dedup([f.promotional_text for f in relevant]),
            )
        )
    return results
