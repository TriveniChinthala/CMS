"""Enhanced result models for multi-finding medical agent architecture.

These models extend the base ``CheckResult`` to support agents that perform
multiple related sub-checks (findings) within a single execution, each with
its own verdict, severity, and evidence trail.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum

from mlr_backend.core.enums import CheckStatus


class Severity(str, Enum):
    """Risk severity level for a finding.
    
    Used to prioritize review attention and escalation decisions.
    """
    
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class Verdict(str, Enum):
    """Per-finding assessment outcome.
    
    Maps to the three-valued logic used in per-text assessments:
    - SUPPORTED: Evidence directly backs the promotional text
    - NOT_SUPPORTED: Evidence contradicts or doesn't support the claim
    - CANNOT_VERIFY: Insufficient evidence or ambiguous
    """
    
    SUPPORTED = "supported"
    NOT_SUPPORTED = "not_supported"
    CANNOT_VERIFY = "cannot_verify"


@dataclass
class VerifiedEvidence:
    """Source evidence with provenance tracking.
    
    Enhanced from the base ``Evidence`` model to include chunk-level tracking
    and explicit verification status. Only evidence whose ``quote`` appears
    verbatim in a retrieved chunk is marked ``verified_verbatim=True`` and
    receives provenance (doc_id, page, section, retrieval_score).
    """
    
    quote: str
    doc_id: str
    page: int | None
    section: str
    chunk_id: str
    retrieval_score: float
    verified_verbatim: bool
    version: str | None = None  # Parsed from doc_id filename


@dataclass
class Finding:
    """Individual sub-check result within a multi-item agent.
    
    A single agent execution may produce multiple findings, each corresponding
    to a distinct validation concern (e.g., "indication_exactness",
    "dose_accuracy"). This enables granular reporting and per-item severity.
    
    ``source_matches_product`` is checked per-finding (not just agent-level)
    to ensure evidence for EACH claim is for the correct product/molecule.
    """
    
    item_key: str  # Machine-readable identifier, e.g., "indication_exactness"
    promotional_text: str  # The exact text being assessed
    verdict: Verdict
    severity: Severity
    rationale: str  # Why this verdict was reached
    suggestion: str  # Actionable fix for NOT_SUPPORTED items
    citations: list[VerifiedEvidence] = field(default_factory=list)
    confidence: float = 0.0  # LLM's reasoning confidence (0.0-1.0)
    source_matches_product: bool | None = None  # true | false | None (unknown)
    # Quotes the model cited that did not match any retrieved chunk. Never used as
    # evidence; surfaced on needs-review items, marked unverified.
    unverified_quotes: list[str] = field(default_factory=list)


@dataclass
class EnhancedCheckResult:
    """Enhanced check result supporting multiple findings.
    
    Extends the base ``CheckResult`` pattern to support agents that evaluate
    multiple related concerns in one execution. Backward-compatible: agents
    can still return the legacy single-rationale structure.
    
    ``findings`` is the new primary output; ``summary`` provides a rollup.
    ``diagnostics`` holds timing, token usage, and debug info.
    """
    
    agent_id: str
    review_area: str
    sub_category: str
    title: str
    status: CheckStatus
    summary: str  # High-level outcome description
    findings: list[Finding] = field(default_factory=list)
    diagnostics: dict = field(default_factory=dict)
    
    # Legacy fields for backward compatibility (existing agents)
    confidence: float = 0.0
    retrieval_confidence: float = 0.0
    rationale: str = ""
    evidence: list = field(default_factory=list)
    flagged_content: list = field(default_factory=list)
    assessments: list = field(default_factory=list)
    target_groups: list[str] = field(default_factory=list)
    examined: dict[str, list[str]] = field(default_factory=dict)
    retrieval_query: str = ""


def checklist_number(item_key: str) -> int | None:
    """The checklist item number in an ``item_<n>`` key; None for any other key."""
    head, _, number = item_key.partition("_")
    return int(number) if head == "item" and number.isdigit() else None


def rollup_findings_status(findings: list[Finding]) -> CheckStatus:
    """Compute overall agent status from individual findings.
    
    Logic:
    - Any NOT_SUPPORTED → FAIL
    - No failures but any CANNOT_VERIFY → NEEDS_REVIEW
    - All SUPPORTED → PASS
    - Empty findings → NEEDS_REVIEW
    """
    if not findings:
        return CheckStatus.NEEDS_REVIEW
    
    if any(f.verdict == Verdict.NOT_SUPPORTED for f in findings):
        return CheckStatus.FAIL
    
    if any(f.verdict == Verdict.CANNOT_VERIFY for f in findings):
        return CheckStatus.NEEDS_REVIEW
    
    return CheckStatus.PASS


# The finding verdict responsible for each rolled-up check status.
_DRIVING_VERDICT: dict[CheckStatus, Verdict] = {
    CheckStatus.FAIL: Verdict.NOT_SUPPORTED,
    CheckStatus.NEEDS_REVIEW: Verdict.CANNOT_VERIFY,
    CheckStatus.PASS: Verdict.SUPPORTED,
}


def _driving_findings(findings: list[Finding]) -> list[Finding]:
    """Return the findings whose verdict produced the rolled-up status."""
    driving = _DRIVING_VERDICT[rollup_findings_status(findings)]
    return [f for f in findings if f.verdict == driving]


def build_findings_rationale(findings: list[Finding], max_reasons: int = 3) -> str:
    """Summarize findings as a verdict breakdown plus the reasons behind the status.

    Reasons come only from the findings that drove the status, so a NEEDS_REVIEW
    or FAIL check never reads as all-clear because its first findings passed.
    """
    if not findings:
        return "No findings to report."

    fail = [f for f in findings if f.verdict == Verdict.NOT_SUPPORTED]
    review = sum(f.verdict == Verdict.CANNOT_VERIFY for f in findings)
    supported = sum(f.verdict == Verdict.SUPPORTED for f in findings)
    critical = sum(f.severity == Severity.CRITICAL for f in fail)

    parts: list[str] = []
    if fail:
        parts.append(f"{len(fail)} not supported" + (f" ({critical} critical)" if critical else ""))
    if review:
        parts.append(f"{review} need manual review")
    if supported:
        parts.append(f"{supported} supported")
    text = f"{len(findings)} item(s) assessed: {', '.join(parts)}."

    if rollup_findings_status(findings) is CheckStatus.PASS:
        return text
    reasons = list(dict.fromkeys(
        f.rationale.strip() for f in _driving_findings(findings) if f.rationale.strip()
    ))[:max_reasons]
    return " ".join([text, *(r if r.endswith((".", "!", "?", "]", ")")) else f"{r}." for r in reasons)])


def aggregate_findings_confidence(findings: list[Finding]) -> float:
    """Mean model confidence (0.0-1.0) of the findings that drove the status.

    A check is only as certain as the findings behind its verdict. Values above
    1 are treated as percentages; findings reporting no confidence are ignored.
    Returns 0.0 when no driving finding reported a confidence.
    """
    if not findings:
        return 0.0
    values = [
        min(f.confidence / 100.0 if f.confidence > 1 else f.confidence, 1.0)
        for f in _driving_findings(findings)
        if f.confidence > 0
    ]
    return sum(values) / len(values) if values else 0.0
