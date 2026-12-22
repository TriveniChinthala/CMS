"""Data-driven deterministic (regex / exhaustive-scan) checks for checklist items.

These run alongside the model inside whichever planned agent owns the item, and
return findings keyed ``item_<n>``. Each rule is defined as a data-driven
``RuleDefinition`` with configurable parameters and decoupled evaluation logic.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable

from mlr_backend.agents.base import all_texts
from mlr_backend.agents.context import ReviewContext
from mlr_backend.agents.models import Finding, Severity, Verdict
from mlr_backend.classification.groups import Group

Texts = dict[Group, list[str]]

# Default compiled patterns (used when not overridden by rule configuration)
_DEFAULT_TIMEFRAME_RE = re.compile(
    r"\b(weeks?|months?|days?|years?|visits?|cycles?|hours?|wks?|mos?|mths?|y/o|hrs?)\b",
    re.IGNORECASE,
)
_DEFAULT_PERCENT_RE = re.compile(r"\b\d+(?:\.\d+)?\s*%")
_DEFAULT_COMPARABLE_RE = re.compile(r"\b(comparable|similar|equivalent)\b", re.IGNORECASE)
_DEFAULT_PVALUE_CI_RE = re.compile(r"(p\s*[=<]|95%\s*CI|confidence\s+interval)", re.IGNORECASE)
_DEFAULT_SAMPLE_SIZE_RE = re.compile(
    r"(\bN\s*=\s*\d+|\bn\s*=\s*\d+|sample\s+size|patients?\b)", re.IGNORECASE
)
_DEFAULT_VAGUE_SAFETY_RE = re.compile(
    r"\b(well[- ]tolerated|generally\s+safe|favorable\s+safety|well\s+tolerated)\b",
    re.IGNORECASE,
)
_DEFAULT_INCIDENCE_RATE_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*%|\b\d+\s*(?:out of|/)\s*\d+\b", re.IGNORECASE
)
_DEFAULT_CONSULT_PHYSICIAN_RE = re.compile(
    r"\b(consult\s+(?:your\s+)?(?:physician|doctor|healthcare)|ask\s+your\s+doctor|"
    r"speak\s+(?:with|to)\s+(?:your\s+)?(?:physician|doctor|healthcare)|"
    r"talk\s+to\s+your\s+doctor)\b",
    re.IGNORECASE,
)
_DEFAULT_TAKE_AS_PRESCRIBED_RE = re.compile(
    r"\b(as\s+prescribed|as\s+directed|follow\s+(?:your\s+)?doctor['’]?s\s+instructions|"
    r"per\s+physician)\b",
    re.IGNORECASE,
)
_DEFAULT_PVALUE_RE = re.compile(r"\b(p\s*[=<]\s*0?\.\d+)\b", re.IGNORECASE)
_DEFAULT_SIG_MARKER_RE = re.compile(
    r"[\*\†\‡§\#]|asterisk|footnote|bold|statistically\s+significant", re.IGNORECASE
)
_DEFAULT_FONT_SIZE_FACT_RE = re.compile(
    r"(efficacy|headline|title|safety|disclaimer|risk).*?(\d+)\s*pt", re.IGNORECASE
)
_DEFAULT_PREGNANCY_MENTION_RE = re.compile(
    r"\b(pregnant|pregnancy|nursing|lactation)\b", re.IGNORECASE
)
_DEFAULT_PREGNANCY_CATEGORY_RE = re.compile(
    r"\b(Category\s+[ABCDX]|Pregnancy\s+Category|PLLR|Lactation\s+Risk)\b", re.IGNORECASE
)
_DEFAULT_SPEAKER_SLIDE_RE = re.compile(
    r"\b(speaker|presentation|slide|symposium|lecture)\b", re.IGNORECASE
)
_DEFAULT_SPEAKER_DISCLOSURE_RE = re.compile(
    r"\b(disclosure|conflict\s+of\s+interest|financial\s+support|speaker\s+fee|"
    r"sponsored\s+by)\b",
    re.IGNORECASE,
)
_DEFAULT_REVIEW_SIGNOFF_RE = re.compile(
    r"\b(reviewed\s+by|approved\s+by|medical\s+review|mlr\s+approval|sign[- ]off|"
    r"reviewer\s+title|reviewed\s+on)\b",
    re.IGNORECASE,
)
# A trademark symbol in any form (glyph or ASCII).
MARK_RE = re.compile(r"[™®℠]|\((?:r|tm|sm)\)", re.IGNORECASE)


def _fail(
    item: int, text: str, rationale: str, suggestion: str, severity: Severity
) -> Finding:
    """Helper to construct a deterministic failure finding for a given item number."""
    return Finding(
        item_key=f"item_{item}",
        promotional_text=text,
        verdict=Verdict.NOT_SUPPORTED,
        severity=severity,
        rationale=rationale,
        suggestion=suggestion,
        confidence=1.0,
    )


@dataclass
class RuleDefinition:
    """Configuration and evaluator specification for a single deterministic check."""

    rule_id: str
    checklist_id: int
    name: str
    evaluator: Callable[[ReviewContext, Texts, RuleDefinition], list[Finding]]
    parameters: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Reusable, Decoupled Evaluation Functions
# ---------------------------------------------------------------------------

def eval_timeframe(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that percentage/rate claims include a measurement timeframe."""
    percent_re = rule.parameters.get("percent_re", _DEFAULT_PERCENT_RE)
    timeframe_re = rule.parameters.get("timeframe_re", _DEFAULT_TIMEFRAME_RE)
    out: list[Finding] = []
    for t in texts.get(Group.EFFICACY_CLAIM, []) + texts.get(Group.STATISTICAL_DATA, []):
        if percent_re.search(t) and not timeframe_re.search(t):
            out.append(
                _fail(
                    rule.checklist_id,
                    t,
                    "Percentage or rate claim is missing a measurement timeframe (e.g. 'at week 12').",
                    "State the timeframe over which the outcome was measured.",
                    rule.parameters.get("severity", Severity.HIGH),
                )
            )
    return out


def eval_comparable_stats(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that 'comparable/similar/equivalent' claims provide statistical backing."""
    comparable_re = rule.parameters.get("comparable_re", _DEFAULT_COMPARABLE_RE)
    pvalue_ci_re = rule.parameters.get("pvalue_ci_re", _DEFAULT_PVALUE_CI_RE)
    out: list[Finding] = []
    for t in texts.get(Group.EFFICACY_CLAIM, []) + texts.get(Group.STATISTICAL_DATA, []):
        if comparable_re.search(t) and not pvalue_ci_re.search(t):
            out.append(
                _fail(
                    rule.checklist_id,
                    t,
                    "'Comparable/similar/equivalent' claim lacks a p-value or confidence interval.",
                    "Add the statistics (p-value, 95% CI) behind the comparison.",
                    rule.parameters.get("severity", Severity.HIGH),
                )
            )
    return out


def eval_efficacy_ci(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that efficacy percentages include confidence intervals or sample sizes."""
    percent_re = rule.parameters.get("percent_re", _DEFAULT_PERCENT_RE)
    pvalue_ci_re = rule.parameters.get("pvalue_ci_re", _DEFAULT_PVALUE_CI_RE)
    sample_size_re = rule.parameters.get("sample_size_re", _DEFAULT_SAMPLE_SIZE_RE)
    out: list[Finding] = []
    for t in texts.get(Group.EFFICACY_CLAIM, []) + texts.get(Group.STATISTICAL_DATA, []):
        if percent_re.search(t) and not (pvalue_ci_re.search(t) or sample_size_re.search(t)):
            out.append(
                _fail(
                    rule.checklist_id,
                    t,
                    "Efficacy percentage is presented without a confidence interval or sample size.",
                    "Add the 95% CI or trial sample size (N=...).",
                    rule.parameters.get("severity", Severity.MEDIUM),
                )
            )
    return out


def eval_vague_safety(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that safety statements do not use vague terms without incidence rates."""
    vague_re = rule.parameters.get("vague_re", _DEFAULT_VAGUE_SAFETY_RE)
    rate_re = rule.parameters.get("rate_re", _DEFAULT_INCIDENCE_RATE_RE)
    return [
        _fail(
            rule.checklist_id,
            t,
            "Safety statement uses vague terms (e.g. 'well-tolerated') without adverse-event incidence rates.",
            "Replace vague descriptors with incidence rates (e.g. 'nausea 8%').",
            rule.parameters.get("severity", Severity.HIGH),
        )
        for t in texts.get(Group.SAFETY_INFORMATION, [])
        if vague_re.search(t) and not rate_re.search(t)
    ]


def eval_consult_physician(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check for presence of 'Consult your physician' advisory."""
    consult_re = rule.parameters.get("consult_re", _DEFAULT_CONSULT_PHYSICIAN_RE)
    full = " ".join(all_texts(texts))
    if not full or consult_re.search(full):
        return []
    return [
        _fail(
            rule.checklist_id,
            "(whole material)",
            "Required 'Consult your physician' / 'Ask your doctor' advisory is missing.",
            "Add a 'Consult your physician' statement.",
            rule.parameters.get("severity", Severity.MEDIUM),
        )
    ]


def eval_take_as_prescribed(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that dosing/patient instructions include 'take as prescribed'."""
    take_re = rule.parameters.get("take_re", _DEFAULT_TAKE_AS_PRESCRIBED_RE)
    dosing = texts.get(Group.DOSING_ADMINISTRATION, []) + texts.get(Group.PATIENT_INSTRUCTION, [])
    if not dosing or take_re.search(" ".join(all_texts(texts))):
        return []
    return [
        _fail(
            rule.checklist_id,
            "(whole material)",
            "Dosing/patient instructions lack an explicit 'take as prescribed' instruction.",
            "Tell patients to take it exactly as prescribed.",
            rule.parameters.get("severity", Severity.MEDIUM),
        )
    ]


def eval_significance_markers(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that p-values are accompanied by statistical significance markers."""
    pvalue_re = rule.parameters.get("pvalue_re", _DEFAULT_PVALUE_RE)
    sig_re = rule.parameters.get("sig_re", _DEFAULT_SIG_MARKER_RE)
    return [
        _fail(
            rule.checklist_id,
            t,
            "P-value is reported without a marker (asterisk, footnote, bold) distinguishing significant from non-significant results.",
            "Mark significant results (* or a footnote).",
            rule.parameters.get("severity", Severity.MEDIUM),
        )
        for t in texts.get(Group.STATISTICAL_DATA, []) + texts.get(Group.TABLE, [])
        if pvalue_re.search(t) and not sig_re.search(t)
    ]


def eval_typography_ratio(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check typography fairness ratio between efficacy and safety font sizes."""
    # Check for brand design override in CMS context if available
    cms_bd = (ctx.cms_context or {}).get("brand_design") or {}
    configured_ratio = rule.parameters.get("min_ratio", 0.5)
    if "safety_font_min_ratio" in cms_bd:
        try:
            configured_ratio = float(cms_bd["safety_font_min_ratio"])
        except (ValueError, TypeError):
            pass

    font_re = rule.parameters.get("font_size_fact_re", _DEFAULT_FONT_SIZE_FACT_RE)
    efficacy_pt = safety_pt = None
    for fact in ctx.style_facts or []:
        m = font_re.search(fact)
        if m:
            if m.group(1).lower() in ("efficacy", "headline", "title"):
                efficacy_pt = int(m.group(2))
            else:
                safety_pt = int(m.group(2))

    if not (efficacy_pt and safety_pt and safety_pt < efficacy_pt * configured_ratio):
        return []

    return [
        _fail(
            rule.checklist_id,
            f"Efficacy font: {efficacy_pt}pt vs Safety font: {safety_pt}pt",
            f"Safety text ({safety_pt}pt) is less than the required ratio ({configured_ratio:.2f}x) of efficacy text size ({efficacy_pt}pt).",
            "Give safety text fair visual prominence.",
            rule.parameters.get("severity", Severity.HIGH),
        )
    ]


def eval_pregnancy_category(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that pregnancy mentions are accompanied by Category or PLLR statement."""
    mention_re = rule.parameters.get("mention_re", _DEFAULT_PREGNANCY_MENTION_RE)
    category_re = rule.parameters.get("category_re", _DEFAULT_PREGNANCY_CATEGORY_RE)
    for t in all_texts(texts):
        if mention_re.search(t) and not category_re.search(t):
            return [
                _fail(
                    rule.checklist_id,
                    t,
                    "Pregnancy or nursing is discussed without the Pregnancy Category or PLLR risk statement.",
                    "State the approved pregnancy/PLLR risk details.",
                    rule.parameters.get("severity", Severity.HIGH),
                )
            ]
    return []


def eval_speaker_disclosure(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check for conflict of interest or financial disclosure in speaker presentations."""
    speaker_re = rule.parameters.get("speaker_re", _DEFAULT_SPEAKER_SLIDE_RE)
    disclosure_re = rule.parameters.get("disclosure_re", _DEFAULT_SPEAKER_DISCLOSURE_RE)
    every = all_texts(texts)
    speaker = texts.get(Group.SPEAKER_SLIDE) or [t for t in every if speaker_re.search(t)]
    if not speaker or disclosure_re.search(" ".join(every)):
        return []
    return [
        _fail(
            rule.checklist_id,
            "(whole material)",
            "Speaker material lacks a financial disclosure or conflict-of-interest declaration.",
            "Add the speaker's disclosure.",
            rule.parameters.get("severity", Severity.HIGH),
        )
    ]


def eval_review_signoff(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check that material includes medical review sign-off or approval codes."""
    signoff_re = rule.parameters.get("signoff_re", _DEFAULT_REVIEW_SIGNOFF_RE)
    block = " ".join(texts.get(Group.FOOTER_METADATA) or all_texts(texts))
    if signoff_re.search(block):
        return []
    return [
        _fail(
            rule.checklist_id,
            block[:200] or "(whole material)",
            "Document metadata lacks medical review sign-off ('Reviewed by', reviewer title or approval code).",
            "Add the review sign-off to the footer/control section.",
            rule.parameters.get("severity", Severity.MEDIUM),
        )
    ]


def eval_trademark_marking(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Check brand mentions for required trademark symbols (R / TM)."""
    mark_re = rule.parameters.get("mark_re", MARK_RE)
    out = []
    for use in texts.get(Group.TRADEMARK_BRAND, []):
        marked = bool(mark_re.search(use))
        out.append(
            Finding(
                item_key=f"item_{rule.checklist_id}",
                promotional_text=use,
                verdict=Verdict.SUPPORTED if marked else Verdict.NOT_SUPPORTED,
                severity=rule.parameters.get("severity", Severity.MEDIUM),
                rationale=(
                    "This brand use carries the required trademark symbol (R/TM)."
                    if marked
                    else "This brand use is missing the required trademark symbol (R/TM)."
                ),
                suggestion="" if marked else "Add the trademark symbol - (R) for a registered mark or TM otherwise.",
                confidence=1.0,
            )
        )
    return out


def eval_brand_colors_palette(ctx: ReviewContext, texts: Texts, rule: RuleDefinition) -> list[Finding]:
    """Item 275: Verify active brand colors against approved palette dynamically."""
    bd = (ctx.cms_context or {}).get("brand_design") or {}
    approved = [str(c).lower().strip() for c in bd.get("approved_colors") or []]
    primary = str(bd.get("primary_color") or "").lower().strip()
    secondary = str(bd.get("secondary_color") or "").lower().strip()
    accent = str(bd.get("accent_color") or "").lower().strip()

    if approved:
        active_colors = [c for c in (primary, secondary, accent) if c]
        unapproved = [c for c in active_colors if c not in approved]
        if not unapproved and active_colors:
            return [
                Finding(
                    item_key=f"item_{rule.checklist_id}",
                    promotional_text="(whole material)",
                    verdict=Verdict.SUPPORTED,
                    severity=Severity.LOW,
                    rationale="Active CMS brand colors match the approved palette.",
                    suggestion="",
                    confidence=1.0,
                )
            ]
        elif unapproved:
            return [
                _fail(
                    rule.checklist_id,
                    "(whole material)",
                    f"Active brand colors ({', '.join(unapproved)}) are not in the approved palette.",
                    "Use only approved brand colors.",
                    Severity.HIGH,
                )
            ]
    return []


# ---------------------------------------------------------------------------
# Data-Driven Rules Registry
# ---------------------------------------------------------------------------

_REGISTRY: dict[int, RuleDefinition] = {
    14: RuleDefinition(
        rule_id="efficacy_timeframe",
        checklist_id=14,
        name="Efficacy Measurement Timeframe",
        evaluator=eval_timeframe,
    ),
    18: RuleDefinition(
        rule_id="comparable_stats",
        checklist_id=18,
        name="Comparable Efficacy Statistics",
        evaluator=eval_comparable_stats,
    ),
    22: RuleDefinition(
        rule_id="efficacy_ci_sample_size",
        checklist_id=22,
        name="Efficacy Confidence Interval & Sample Size",
        evaluator=eval_efficacy_ci,
    ),
    30: RuleDefinition(
        rule_id="vague_safety_rates",
        checklist_id=30,
        name="Vague Safety Descriptors Without Incidence Rates",
        evaluator=eval_vague_safety,
    ),
    73: RuleDefinition(
        rule_id="significance_markers",
        checklist_id=73,
        name="Statistical Significance Markers",
        evaluator=eval_significance_markers,
    ),
    74: RuleDefinition(
        rule_id="consult_physician",
        checklist_id=74,
        name="Consult Physician Advisory",
        evaluator=eval_consult_physician,
    ),
    80: RuleDefinition(
        rule_id="typography_prominence_ratio",
        checklist_id=80,
        name="Typography Visual Prominence Ratio",
        evaluator=eval_typography_ratio,
        parameters={"min_ratio": 0.5},
    ),
    88: RuleDefinition(
        rule_id="pregnancy_category",
        checklist_id=88,
        name="Pregnancy Category / PLLR Statement",
        evaluator=eval_pregnancy_category,
    ),
    116: RuleDefinition(
        rule_id="take_as_prescribed",
        checklist_id=116,
        name="Take As Prescribed Instruction",
        evaluator=eval_take_as_prescribed,
    ),
    122: RuleDefinition(
        rule_id="speaker_disclosure",
        checklist_id=122,
        name="Speaker Material Financial Disclosure",
        evaluator=eval_speaker_disclosure,
    ),
    124: RuleDefinition(
        rule_id="review_signoff",
        checklist_id=124,
        name="Medical Review Sign-Off",
        evaluator=eval_review_signoff,
    ),
    126: RuleDefinition(
        rule_id="trademark_marking",
        checklist_id=126,
        name="Brand Trademark Marking",
        evaluator=eval_trademark_marking,
    ),
    275: RuleDefinition(
        rule_id="brand_colors_palette",
        checklist_id=275,
        name="Brand Colors vs Approved Palette",
        evaluator=eval_brand_colors_palette,
    ),
}


def get_rule_definition(checklist_id: int) -> RuleDefinition | None:
    """Retrieve the rule definition for a checklist item, if registered."""
    return _REGISTRY.get(checklist_id)


def register_rule_definition(rule_def: RuleDefinition) -> None:
    """Register or replace a rule definition dynamically."""
    _REGISTRY[rule_def.checklist_id] = rule_def


def configure_rule_parameter(checklist_id: int, key: str, value: Any) -> None:
    """Update a specific parameter in a registered rule definition."""
    if checklist_id in _REGISTRY:
        _REGISTRY[checklist_id].parameters[key] = value


def deterministic_findings(ctx: ReviewContext, texts: Texts, wanted: set[int]) -> list[Finding]:
    """Findings from configured deterministic rules for the ``wanted`` checklist items."""
    findings: list[Finding] = []
    for item_num in sorted(wanted):
        rule = get_rule_definition(item_num)
        if rule is not None:
            findings.extend(rule.evaluator(ctx, texts, rule))
    return findings
