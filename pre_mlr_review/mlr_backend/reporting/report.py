"""Assemble the final review report from check results + classification."""

from __future__ import annotations

import dataclasses

from mlr_backend.agents.base import CheckResult
from mlr_backend.agents.context import ReviewContext
from mlr_backend.core.enums import CheckStatus


def build_report(
    ctx: ReviewContext,
    results: list[CheckResult],
    *,
    review_id: str,
    document_name: str,
    created_at: str,
    completed_at: str,
) -> dict:
    """Build the full report dict (the ``GET /reviews/{id}/report`` payload).
    
    NOT_APPLICABLE results are filtered from the main checks list as they are
    not actionable for reviewers. They are preserved in a debug section for
    troubleshooting.
    """
    # Separate actionable results from not-applicable
    actionable_results = [
        r for r in results 
        if r.status != CheckStatus.NOT_APPLICABLE
    ]
    not_applicable_results = [
        r for r in results 
        if r.status == CheckStatus.NOT_APPLICABLE
    ]
    
    material_type = ctx.material_type
    report = {
        "review_id": review_id,
        "material_type": getattr(material_type, "value", material_type),
        "document_name": document_name,
        "overall_status": compute_overall_status(actionable_results),
        "created_at": created_at,
        "completed_at": completed_at,
        "summary": summarize(actionable_results),
        "classification": classification_summary(ctx),
        "checks": [_serialize_check(r) for r in actionable_results],
    }
    
    # Optional: Include not-applicable for debugging (not shown to users)
    if not_applicable_results:
        report["_debug_not_applicable"] = [
            {"check_id": r.check_id, "title": r.title, "rationale": r.rationale}
            for r in not_applicable_results
        ]
    
    return report


def _serialize_check(result: CheckResult) -> dict:
    """Serialize one :class:`CheckResult` for the report payload."""
    # Build content buckets - now organized by checklist when applicable
    if result.applicable_regulatory_requirements:
        # Regulatory agents with checklist mapping: distribute content to checklists
        content_by_checklist, agent_only_content = distribute_content_to_checklists(result)
        agent_content = agent_only_content
        checklist_items = content_by_checklist
    else:
        # Non-regulatory agents or regulatory agents without checklist mapping: use original structure
        agent_content = check_content_buckets(result)
        checklist_items = []

    # Count claims for the in-check summary bar (all content, regardless of organization)
    if checklist_items:
        # For checklist-organized content, count across all checklists + agent-only
        total_passed = sum(len(cl["content"]["passed"]) for cl in checklist_items) + len(agent_content.get("passed", []))
        total_flagged = sum(len(cl["content"]["flagged"]) for cl in checklist_items) + len(agent_content.get("flagged", []))
        total_needs_review = sum(len(cl["content"]["needs_review"]) for cl in checklist_items) + len(agent_content.get("needs_review", []))
        content_summary = {
            "passed_claims": total_passed,
            "flagged_claims": total_flagged,
            "needs_review_claims": total_needs_review,
        }
    else:
        content_summary = {
            "passed_claims": len(agent_content.get("passed", [])),
            "flagged_claims": len(agent_content.get("flagged", [])),
            "needs_review_claims": len(agent_content.get("needs_review", [])),
        }

    serialized = {
        "check_id": result.check_id,
        "review_area": result.review_area,
        "sub_category": result.sub_category,
        "title": result.title,
        "status": result.status.value,
        "confidence": result.confidence,
        "retrieval_confidence": result.retrieval_confidence,
        "rationale": result.rationale,
        "evidence": [_serialize_evidence(e) for e in result.evidence],
        # Agent-level content (non-checklist-specific or no checklist mapping)
        "content": agent_content,
        # Claim-level summary for the in-check summary bar
        "content_summary": content_summary,
        "flagged_content": [
            {"text": f.text, "issue": f.issue} for f in result.flagged_content
        ],
        "target_groups": list(result.target_groups),
        # The texts (by group) this check actually looked at (sorted for determinism)
        "examined": {
            group: list(texts) 
            for group, texts in sorted(result.examined.items())
        },
        # The exact query string sent to RAG (audit trail)
        "retrieval_query": result.retrieval_query,
        # Performance metrics per check
        "metrics": {
            "duration_ms": round(getattr(result, "duration_ms", 0.0), 1),
            "duration_seconds": round(getattr(result, "duration_ms", 0.0) / 1000.0, 3),
            "token_usage": getattr(result, "check_token_usage", None) or {"input": 0, "output": 0, "total": 0},
        },
    }
    
    # Add checklist-organized content if present
    if checklist_items:
        serialized["checklist_items"] = checklist_items
    
    # Add findings if present (new multi-finding format)
    if hasattr(result, 'findings') and result.findings:
        serialized["findings"] = [_serialize_finding(f) for f in result.findings]

    if result.checklist_results:
        serialized["checklist_results"] = [
            _serialize_checklist_result(cr) for cr in result.checklist_results
        ]
        if any(a.checklist_id is not None for a in result.assessments):
            for row in serialized["checklist_results"]:
                row["content"] = checklist_item_buckets(result, row["checklist_id"])
    
    return serialized


def _serialize_finding(finding) -> dict:
    """Serialize one Finding for the report payload."""
    return {
        "item_key": finding.item_key,
        "verdict": finding.verdict.value,
        "severity": finding.severity.value,
        "promotional_text": finding.promotional_text,
        "rationale": finding.rationale,
        "suggestion": finding.suggestion,
        "confidence": finding.confidence,
        "citations": [_serialize_evidence(e) for e in finding.citations],
    }


def distribute_content_to_checklists(result: CheckResult) -> tuple[list[dict], dict]:
    """Distribute content to applicable checklists, returning (checklist_items, agent_only_content).
    
    For regulatory agents with checklist mappings, this function:
    1. Gets the agent's full content buckets (passed/flagged/needs_review)
    2. For each applicable checklist, determines which content belongs to it
    3. Returns:
       - checklist_items: list of {checklist_id, requirement, status, content: {passed, flagged, needs_review}}
       - agent_only_content: {passed, flagged, needs_review} that doesn't belong to any specific checklist
    
    The goal is to avoid duplication: content appears either at agent level OR under a checklist, not both.
    Currently, all content is checklist-agnostic, so this is a simple distribution that assigns all content
    to each applicable checklist. Future enhancements can add checklist-specific filtering logic.
    """
    # Get full content buckets for the agent
    full_content = check_content_buckets(result)
    
    # Get applicable checklists
    applicable_checklists = result.applicable_regulatory_requirements
    
    if not applicable_checklists:
        # No checklists: everything is agent-level
        return [], full_content
    
    # For now, we assign ALL content to EACH checklist since we don't have
    # checklist-specific content mapping logic yet. This maintains the current
    # behavior where all content is shown under each checklist.
    #
    # Future enhancement: Add logic to determine which content items are relevant
    # to which specific checklist IDs based on the content and requirement text.
    checklist_items = []
    for req_item in applicable_checklists:
        checklist_id = req_item["checklist_id"]
        requirement = req_item["requirement"]
        
        # Determine checklist status based on content
        # If any content is flagged, checklist is FAIL
        # If any content needs review, checklist is NEEDS_REVIEW
        # Otherwise PASS
        if full_content.get("flagged"):
            checklist_status = "FAIL"
        elif full_content.get("needs_review"):
            checklist_status = "NEEDS_REVIEW"
        elif full_content.get("passed"):
            checklist_status = "PASS"
        else:
            checklist_status = "NOT_APPLICABLE"
        
        # For now, each checklist gets a copy of all content
        # This preserves current behavior where all reviewed content appears under each requirement
        checklist_items.append({
            "checklist_id": checklist_id,
            "requirement": requirement,
            "status": checklist_status,
            "content": {
                "passed": list(full_content.get("passed", [])),
                "flagged": list(full_content.get("flagged", [])),
                "needs_review": list(full_content.get("needs_review", [])),
            }
        })
    
    # Agent-only content: empty for now since all content is distributed to checklists
    # In the future, this would contain findings that don't map to any specific checklist
    agent_only_content = {
        "passed": [],
        "flagged": [],
        "needs_review": []
    }
    
    return checklist_items, agent_only_content


def checklist_item_buckets(result: CheckResult, checklist_id: int) -> dict:
    """Passed / flagged / needs review for ONE checklist item, from its own verdicts.

    A check covering several items judges the same sentence once per item; the
    check-wide buckets keep only the worst of those verdicts, so an item's row
    must be built from that item's verdicts alone.
    """
    own = dataclasses.replace(
        result,
        assessments=[a for a in result.assessments if a.checklist_id == checklist_id],
        unassessed_texts_need_review=False,
    )
    return check_content_buckets(own) if own.assessments else {
        "passed": [], "flagged": [], "needs_review": []}


def check_content_buckets(result: CheckResult) -> dict:
    """Split ONE check's examined content into passed / flagged / needs review.

    Every item carries its content group(s) and - for passed/flagged - the
    check's verified source evidence, so each text can be rendered with where
    it belongs and what in the source substantiates the verdict.

    * ``flagged`` - the texts this check flagged, with the issue.
    * ``passed`` - examined texts the check did not flag, when the check
      reached an evidence-backed verdict (PASS, or the unflagged remainder of
      a FAIL).
    * ``needs_review`` - examined texts when the check could not reach an
      evidence-backed verdict (NEEDS_REVIEW / ERROR): no substantiating
      source means manual review.
    """
    def _key(text: str) -> str:
        return " ".join(text.split()).casefold()

    groups_by_text: dict[str, list[str]] = {}
    for group, texts in result.examined.items():
        for text in texts:
            groups = groups_by_text.setdefault(_key(text), [])
            if group not in groups:
                groups.append(group)

    # A check judged per item (not per text) never blanket-labels the texts it read.
    if result.assessments or not result.unassessed_texts_need_review:
        buckets = _buckets_from_assessments(result, groups_by_text, _key)
    else:
        buckets = _buckets_from_status(result, groups_by_text, _key)
    _fill_check_level_context(result, buckets)
    return buckets


def _fill_check_level_context(result: CheckResult, buckets: dict) -> None:
    """Give every item a confidence and, for non-grounded checks, a rule.

    An item without its own model confidence shows the check's, labelled
    ``confidence_scope="check"`` so the UI never passes it off as per-item. A
    check that retrieves no documents is judged against its own requirement
    (its title), which becomes the item's source.
    """
    check_conf = _check_confidence(result)
    non_grounded = not result.evidence and not result.retrieval_query
    for items in buckets.values():
        for item in items:
            if not item.get("confidence") and check_conf:
                item["confidence"] = check_conf
                item["confidence_scope"] = "check"
            if non_grounded and not item.get("evidence") and not item.get("rule"):
                item["rule"] = result.title


# Worst verdict wins when several assessments match the same examined text.
_VERDICT_PRIORITY = {"not_supported": 0, "cannot_verify": 1, "supported": 2}

# One sentence maps to one source passage: show only the single most relevant
# verified citation per examined text. Surfacing the whole retrieved set is noise
# and was the cause of "many citations on one sentence".
_MAX_EVIDENCE_PER_ITEM = 1


def _top_evidence(items: list) -> list[dict]:
    """Serialize the top verified citation(s) for one item, best score first."""
    verified = sorted(
        (e for e in items if e.verified), key=lambda e: e.score, reverse=True
    )
    return [_serialize_evidence(e) for e in verified[:_MAX_EVIDENCE_PER_ITEM]]


def _check_confidence(result: CheckResult) -> float | None:
    """The check-level confidence (0-1) on the 0-100 item scale; None if unreported."""
    return round(result.confidence * 100.0, 1) if result.confidence > 0 else None


def _unverified_quotes(assessment) -> list[dict]:
    """The model's cited quote(s) that matched no retrieved chunk, marked unverified."""
    verified = {e.snippet for e in assessment.evidence if e.verified}
    return [
        {"source_doc": "", "version": None, "section": "", "snippet": q,
         "page": None, "score": 0.0, "verified": False}
        for q in assessment.quotes if q and q not in verified
    ][:_MAX_EVIDENCE_PER_ITEM]


def _with_rule(item: dict, assessment) -> dict:
    """Attach the checklist rule a rule-based verdict was judged against."""
    rule = getattr(assessment, "rule", "")
    if rule:
        item["rule"] = rule
    return item


def _claimed_keys(a_key: str, text_keys: list[str]) -> set[str]:
    """The examined texts one verdict is about.

    The same words are often extracted several times - a sentence, its citation
    tag on its own ("[CL-NEU-004]"), the paragraph around it. A verdict belongs
    to the text it names exactly. Failing that, to the tightest text containing
    it (a model quote like "HEPATIRA: proven efficacy" claims "Subject: HEPATIRA:
    proven efficacy"), and failing that, to the largest texts inside it (a quote
    spanning two extracted sentences) - never to a fragment or the paragraph
    around a sentence that matched better.
    """
    if a_key in text_keys:
        return {a_key}
    enclosing = [k for k in text_keys if a_key and a_key in k]
    if enclosing:
        return {min(enclosing, key=len)}
    inside = [k for k in text_keys if k and k in a_key]
    return {k for k in inside if not any(k != o and k in o for o in inside)}


def _buckets_from_assessments(result: CheckResult, groups_by_text, _key) -> dict:
    """Per-item verdicts from the model, matched to examined texts (``_claimed_keys``)."""
    passed: list[dict] = []
    flagged: list[dict] = []
    needs_review: list[dict] = []

    text_keys = list(dict.fromkeys(_key(t) for t in _examined_texts(result)))
    claims = [(a, _claimed_keys(_key(a.content), text_keys)) for a in result.assessments]
    for text in _examined_texts(result):
        text_key = _key(text)
        matches = [a for a, keys in claims if text_key in keys]
        groups = groups_by_text.get(text_key, [])
        if not matches:
            if not getattr(result, "unassessed_texts_need_review", True):
                continue
            # Not individually assessed: fall back to the check's status. Still
            # surface the check's strongest verified citation so a passed sentence
            # is never shown without supporting evidence.
            if result.status in (CheckStatus.PASS, CheckStatus.FAIL):
                passed.append(
                    {
                        "text": text,
                        "reason": "Not flagged by this check.",
                        "groups": groups,
                        "evidence": _top_evidence(result.evidence),
                    }
                )
            else:
                needs_review.append(
                    {"text": text, "groups": groups,
                     "reason": "This check did not return a verdict for this text, so it "
                     "could not be verified against the sources; manual review required."}
                )
            continue
        best = min(
            matches, key=lambda a: _VERDICT_PRIORITY.get(a.verdict, 1)
        )
        # The model listed its quotes most-relevant first; keep that order rather
        # than re-sorting by retrieval score (which is not per-sentence relevance).
        evidence = [
            _serialize_evidence(e) for e in best.evidence if e.verified
        ][:_MAX_EVIDENCE_PER_ITEM]
        # The LLM's per-verdict certainty (0-100) is what reviewers see - the
        # retrieval similarity score stays in the evidence for audit only.
        confidence = best.confidence
        if best.verdict == "not_supported":
            flagged.append(_with_rule(
                {"text": text, "issue": best.reason, "suggestion": best.suggestion,
                 "confidence": confidence, "groups": groups, "evidence": evidence}, best
            ))
        elif best.verdict == "supported":
            passed.append(_with_rule(
                {"text": text, "reason": best.reason, "confidence": confidence,
                 "groups": groups, "evidence": evidence}, best
            ))
        else:
            needs_review.append(_with_rule(
                {"text": text, "groups": groups,
                 "reason": best.reason or "Could not be verified against the "
                 "source documents; manual review required.",
                 "confidence": confidence,
                 "evidence": evidence or _unverified_quotes(best)}, best
            ))

    # A flagged finding that matches no examined text (e.g. a layout issue judged
    # from style facts) must still be shown - never drop a failure silently.
    for a, keys in claims:
        a_key = _key(a.content)
        if a.verdict != "not_supported" or keys:
            continue
        if any(_key(item["text"]) == a_key for item in flagged):
            continue
        flagged.append(_with_rule(
            {"text": a.content, "issue": a.reason, "suggestion": a.suggestion,
             "confidence": a.confidence, "groups": [],
             "evidence": [_serialize_evidence(e) for e in a.evidence if e.verified][:_MAX_EVIDENCE_PER_ITEM]}, a
        ))

    return {"passed": passed, "flagged": flagged, "needs_review": needs_review}


def _buckets_from_status(result: CheckResult, groups_by_text, _key) -> dict:
    """Legacy bucketing for results without per-item assessments.

    Without per-sentence assessments there is no sentence->evidence mapping, so we
    surface only the single strongest verified citation rather than the whole
    retrieved set (which would otherwise repeat on every sentence).
    """
    evidence = _top_evidence(result.evidence)

    flagged = [
        dict(
            text=item.text,
            issue=item.issue,
            groups=groups_by_text.get(_key(item.text), []),
            evidence=evidence,
        )
        for item in result.flagged_content
        if item.text.strip()
    ]
    flagged_keys = {_key(item["text"]) for item in flagged}
    remaining = [
        text for text in _examined_texts(result)
        if _key(text) not in flagged_keys
    ]

    needs_review: list[dict] = []
    if result.status == CheckStatus.PASS or (result.status == CheckStatus.FAIL and flagged):
        # PASS, or a per-item FAIL: the texts the check did not flag passed it.
        passed = [
            dict(
                text=text,
                reason=result.rationale,
                groups=groups_by_text.get(_key(text), []),
                evidence=evidence,
            )
            for text in remaining
        ]
    elif result.status == CheckStatus.FAIL:
        # Structural FAIL with no per-item flags (e.g. a missing disclaimer): the
        # examined content is what triggered the failure - flag it with the
        # check's reason rather than mislabelling it as passed.
        passed = []
        issue = result.rationale or "This content did not pass the check."
        flagged = flagged + [
            dict(
                text=text,
                issue=issue,
                groups=groups_by_text.get(_key(text), []),
                evidence=evidence,
            )
            for text in remaining
        ]
    else:
        passed = []
        reason = result.rationale or (
            "No substantiating source evidence; manual review required."
        )
        needs_review = [
            dict(
                text=text,
                groups=groups_by_text.get(_key(text), []),
                reason=reason,
            )
            for text in remaining
        ]

    return {"passed": passed, "flagged": flagged, "needs_review": needs_review}


def _examined_texts(result: CheckResult) -> list[str]:
    """All texts a check examined, de-duplicated, order preserved."""
    out: list[str] = []
    seen: set[str] = set()
    for texts in result.examined.values():
        for text in texts:
            if text not in seen:
                seen.add(text)
                out.append(text)
    return out


def _serialize_checklist_result(cr) -> dict:
    """Serialize a single :class:`ChecklistResult` for the report payload."""
    serialized = {
        "checklist_id": cr.checklist_id,
        "requirement": cr.requirement,
        "status": cr.status,
        "reason": cr.reason,
        "supporting_evidence": list(cr.supporting_evidence),
    }
    if cr.recommendation:
        serialized["recommendation"] = cr.recommendation
    if hasattr(cr, "reviewed_content") and cr.reviewed_content:
        serialized["reviewed_content"] = list(cr.reviewed_content)
    return serialized


def compute_checklist_summary(checklist_results: list) -> dict:
    """Return ``{total, passed, failed, needs_review, not_applicable}`` counts."""
    return {
        "total": len(checklist_results),
        "passed": sum(1 for cr in checklist_results if cr.status == "PASS"),
        "failed": sum(1 for cr in checklist_results if cr.status == "FAIL"),
        "needs_review": sum(1 for cr in checklist_results if cr.status == "NEEDS_REVIEW"),
        "not_applicable": sum(1 for cr in checklist_results if cr.status == "NOT_APPLICABLE"),
    }


def _serialize_evidence(e) -> dict:
    if isinstance(e, dict):
        return e
    source_doc = getattr(e, "source_doc", None) or getattr(e, "doc_id", "")
    snippet = getattr(e, "snippet", None) or getattr(e, "quote", "")
    score = getattr(e, "score", None) if hasattr(e, "score") else getattr(e, "retrieval_score", 0.0)
    verified = getattr(e, "verified", None) if hasattr(e, "verified") else getattr(e, "verified_verbatim", False)
    return {
        "source_doc": source_doc,
        "version": getattr(e, "version", None),
        "section": getattr(e, "section", ""),
        "snippet": snippet,
        "page": getattr(e, "page", None),
        "score": float(score or 0.0),
        "verified": bool(verified),
    }


def compute_overall_status(results: list[CheckResult]) -> str:
    """Roll up per-check statuses: fail > needs_review/error > pass.

    Empty (no checks ran) is treated as ``needs_review`` — nothing was validated.
    """
    statuses = {r.status for r in results}
    if CheckStatus.FAIL in statuses:
        return "fail"
    if results and statuses == {CheckStatus.PASS}:
        return "pass"
    return "needs_review"


def summarize(results: list[CheckResult]) -> dict:
    """Return ``{total, passed, failed, needs_review, error}`` counts."""
    return {
        "total": len(results),
        "passed": sum(1 for r in results if r.status == CheckStatus.PASS),
        "failed": sum(1 for r in results if r.status == CheckStatus.FAIL),
        "needs_review": sum(
            1 for r in results if r.status == CheckStatus.NEEDS_REVIEW
        ),
        "error": sum(1 for r in results if r.status == CheckStatus.ERROR),
    }


def classification_summary(ctx: ReviewContext) -> dict:
    """Return the document-level group -> verbatim texts map plus group counts."""
    return {"group_counts": ctx.group_counts(), "groups": ctx.groups_map()}
