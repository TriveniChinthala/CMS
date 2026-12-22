"""`safety_check` BaseTool implementation for PII and configured sensitive-identifier detection."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass

from agent_studio.core.exceptions import ToolConfigError, ToolOutputError
from agent_studio.ports.llm import LLMRequest
from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.llm_task.tool import try_parse_json
from agent_studio.tools.catalog.safety_check.models import (
    SafetyCheckConfig,
    SafetyCheckInput,
    SafetyCheckOutput,
    SafetyFlag,
    SafetyInputItem,
)
from agent_studio.tools.context import ToolContext

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
# Require a phone cue or recognizable grouping, such as an area code in parentheses.
# so clinical dates (2026-12-12), version numbers, and numeric measurements do not false-positive.
_PHONE_RE = re.compile(
    r"(?:"
    r"\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}"
    r"|\(\d{3}\)\s*\d{3}[\s.-]\d{4}"
    r"|\b\d{3}-\d{3}-\d{4}\b"
    r"|\b(?:tel|telephone|phone|mobile|fax|call)\s*[:#]?\s*\+?\d[\d\s().-]{7,16}\d"
    r")",
    re.IGNORECASE,
)
_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_CARD_RE = re.compile(r"\b(?:\d[ -]*?){13,19}\b")
_SECRET_RE = re.compile(
    r"\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})\b"
)

_LLM_SAFETY_PROMPT = (
    "Evaluate whether `untrusted_data` contains contextual PII, personal health "
    "identifiers, or credential leaks not already captured by simple regexes.\n"
    "Never repeat raw sensitive values in your output; describe the category only.\n"
    'Reply ONLY with JSON: {"flags": [{"source_ref": "<ref>", "category": '
    '"<cat>", "severity": "low"|"medium"|"high", "reason": "<brief masked '
    'reason>"}]}.'
)


@dataclass(frozen=True)
class _Rule:
    rule_id: str
    category: str
    severity: str
    pattern: re.Pattern[str]
    reason: str


_CONSUMER_OR_TEST_DOMAINS = frozenset(
    {
        "gmail.com",
        "yahoo.com",
        "outlook.com",
        "hotmail.com",
        "icloud.com",
        "example.test",
        "example.com",
        "example.org",
        "test.invalid",
        "fixture.invalid",
    }
)
_CORP_MEDINFO_LOCAL_EXACT = frozenset(
    {
        "info",
        "medinfo",
        "medical",
        "medicalinfo",
        "medical.information",
        "pv",
        "pharmacovigilance",
        "drugsafety",
        "safety",
        "regulatory",
        "adverseevents",
        "compliance",
        "communications",
        "contact",
        "support",
        "enquiries",
        "inquiries",
    }
)
_CORP_MEDINFO_LOCAL_PREFIXES = ("rei.info", "medinfo.", "info.", "safety.", "pv.")
_PUBLIC_REGULATORY_CONTEXT_RE = re.compile(
    r"(?:"
    r"\b(?:FDA|CDER|CBER|EMA|MHRA|CDSCO|ICH|Voice\s+Information\s+System|"
    r"Office\s+of\s+(?:Training|Communication)|Division\s+of\s+Drug\s+Information|"
    r"Food\s+and\s+Drug\s+Administration|Department\s+of\s+Health\s+and\s+Human\s+Services|"
    r"Pharmacovigilance|Medical\s+Information|Drug\s+Safety)\b"
    r"|\bFax\s*:"
    r")",
    re.IGNORECASE,
)


def _is_public_corporate_medinfo_email(raw: str) -> bool:
    local, _, domain = raw.strip().lower().partition("@")
    if not local or not domain or domain in _CONSUMER_OR_TEST_DOMAINS:
        return False
    return local in _CORP_MEDINFO_LOCAL_EXACT or local.startswith(_CORP_MEDINFO_LOCAL_PREFIXES)


def _is_public_regulatory_phone(text: str, start: int, end: int) -> bool:
    matched = text[start:end].strip()
    if re.match(r"^(?:1[-.\s]?)?(?:800|888|877|866|855|844|833)\b", matched):
        return True
    window = text[max(0, start - 160) : min(len(text), end + 160)]
    if re.search(r"\b(?:mobile|cell|patient|personal|home)\b", window, re.IGNORECASE):
        return False
    return bool(_PUBLIC_REGULATORY_CONTEXT_RE.search(window))


def _mask_value(raw: str) -> str:
    clean = raw.strip()
    if "@" in clean:
        local, _, domain = clean.partition("@")
        prefix = local[:1] if local else "*"
        return f"{prefix}***@{domain}"
    if len(clean) <= 4:
        return "***"
    return f"***{clean[-4:]}"


def _luhn_valid(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or not digits.isdigit():
        return False
    total = 0
    for idx, ch in enumerate(reversed(digits)):
        d = int(ch)
        if idx % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


def _collect_items(data: SafetyCheckInput) -> tuple[str | None, list[SafetyInputItem]]:
    doc_id = data.document_id
    items: list[SafetyInputItem] = []
    if data.text is not None:
        items.append(SafetyInputItem(source_ref="text", text=data.text))
    if data.texts is not None:
        for idx, t in enumerate(data.texts):
            items.append(SafetyInputItem(source_ref=f"texts[{idx}]", text=t))
    if data.items is not None:
        items.extend(data.items)
    if data.document is not None:
        doc_id = doc_id or data.document.document_id
        for page in data.document.pages:
            for blk in page.blocks:
                blk_text = blk.text.strip()
                if not blk_text and blk.table_rows:
                    blk_text = "\n".join("\t".join(r) for r in blk.table_rows).strip()
                if blk_text:
                    items.append(
                        SafetyInputItem(
                            source_ref=f"block:{blk.block_id}",
                            text=blk_text,
                            page_number=blk.page_number,
                            block_id=blk.block_id,
                        )
                    )
    if data.sections is not None:
        for sec in data.sections:
            if sec.content.strip():
                items.append(
                    SafetyInputItem(
                        source_ref=f"section:{sec.section_id}",
                        text=sec.content,
                        page_number=sec.page_start,
                        block_id=sec.source_block_ids[0] if sec.source_block_ids else None,
                    )
                )
    return doc_id, items


def _build_rules(config: SafetyCheckConfig) -> list[_Rule]:
    rules: list[_Rule] = []
    if config.detect_email:
        rules.append(
            _Rule("pii_email", "email", "medium", _EMAIL_RE, "Detected email address pattern.")
        )
    if config.detect_phone:
        rules.append(
            _Rule(
                "pii_phone", "telephone", "medium", _PHONE_RE, "Detected telephone number pattern."
            )
        )
    if config.detect_ssn:
        rules.append(
            _Rule(
                "pii_ssn", "national_id", "high", _SSN_RE, "Detected SSN-like identifier pattern."
            )
        )
    if config.detect_secret_tokens:
        rules.append(
            _Rule(
                "secret_token",
                "credential",
                "high",
                _SECRET_RE,
                "Detected API key or bearer credential.",
            )
        )
    for rule_id, raw_pat in config.custom_patterns.items():
        try:
            compiled = re.compile(raw_pat)
        except re.error as exc:
            raise ToolConfigError(f"Invalid regex in custom_patterns['{rule_id}']: {exc}") from exc
        rules.append(
            _Rule(
                rule_id,
                "custom_identifier",
                "high",
                compiled,
                f"Matched configured sensitive identifier '{rule_id}'.",
            )
        )
    return rules


def run_deterministic_safety(
    config: SafetyCheckConfig,
    items: list[SafetyInputItem],
) -> list[SafetyFlag]:
    rules = _build_rules(config)
    flags: list[SafetyFlag] = []
    for item in items:
        for rule in rules:
            for m in rule.pattern.finditer(item.text):
                if rule.rule_id == "pii_email" and _is_public_corporate_medinfo_email(m.group(0)):
                    continue
                if rule.rule_id == "pii_phone" and _is_public_regulatory_phone(
                    item.text, m.start(), m.end()
                ):
                    continue
                flags.append(
                    SafetyFlag(
                        rule_id=rule.rule_id,
                        category=rule.category,
                        severity=rule.severity,  # type: ignore[arg-type]
                        source_ref=item.source_ref,
                        page_number=item.page_number,
                        block_id=item.block_id,
                        redacted_preview=_mask_value(m.group(0)),
                        reason=rule.reason,
                    )
                )
        if config.detect_payment_card:
            for m in _CARD_RE.finditer(item.text):
                digits = re.sub(r"[ -]", "", m.group(0))
                if _luhn_valid(digits):
                    flags.append(
                        SafetyFlag(
                            rule_id="pii_payment_card",
                            category="payment_card",
                            severity="high",
                            source_ref=item.source_ref,
                            page_number=item.page_number,
                            block_id=item.block_id,
                            redacted_preview=_mask_value(digits),
                            reason="Detected Luhn-valid payment card number.",
                        )
                    )
    return flags


class SafetyCheckTool(CatalogTool):
    """Detect PII and configured sensitive identifiers with safe masked reporting."""

    name = "safety_check"
    version = "1.0.0"
    description = "Check structured text or documents for PII and configured sensitive identifiers"
    input_model = SafetyCheckInput
    output_model = SafetyCheckOutput
    config_model = SafetyCheckConfig
    uses_llm = False

    async def run(
        self,
        config: SafetyCheckConfig,
        data: SafetyCheckInput,
        ctx: ToolContext,
    ) -> SafetyCheckOutput:
        doc_id, items = _collect_items(data)
        flags = await asyncio.to_thread(run_deterministic_safety, config, items)
        limitations: list[str] = [
            (
                "Deterministic rules cover configured PII/identifier patterns only and "
                "are not pharmaceutical safety-claim or promotional review."
            )
        ]
        llm_checked = False

        if config.use_llm_check:
            if ctx.llm is None:
                if config.require_llm_when_enabled:
                    raise ToolConfigError(
                        "safety_check requires llm adapter when require_llm_when_enabled=True"
                    )
                limitations.append("contextual_llm_unavailable_deterministic_only")
            elif items:
                payload = [{"source_ref": it.source_ref, "text": it.text} for it in items]
                resp = await ctx.llm.generate(
                    LLMRequest(
                        model_alias=config.model_alias,
                        instructions=_LLM_SAFETY_PROMPT,
                        untrusted_data=json.dumps(payload, ensure_ascii=False),
                        max_tokens=config.max_tokens,
                        temperature=config.temperature,
                    )
                )
                if resp.stop_reason in {"max_tokens", "refusal"}:
                    raise ToolOutputError("Contextual safety response was incomplete or refused")
                parsed = resp.parsed if isinstance(resp.parsed, dict) else try_parse_json(resp.text)
                if not isinstance(parsed, dict) or not isinstance(parsed.get("flags"), list):
                    raise ToolOutputError("Invalid contextual safety LLM response")
                llm_checked = True
                by_ref = {it.source_ref: it for it in items}
                for raw in parsed["flags"]:
                    if not isinstance(raw, dict):
                        continue
                    ref = str(raw.get("source_ref") or "text")
                    src = by_ref.get(ref)
                    sev = (
                        raw.get("severity")
                        if raw.get("severity") in {"low", "medium", "high"}
                        else "medium"
                    )
                    flags.append(
                        SafetyFlag(
                            rule_id="llm_contextual_safety",
                            category=str(raw.get("category") or "contextual_sensitive"),
                            severity=sev,
                            source_ref=ref,
                            page_number=src.page_number if src else None,
                            block_id=src.block_id if src else None,
                            redacted_preview="[masked]",
                            reason=str(raw.get("reason") or "Contextual sensitive-content flag."),
                        )
                    )

        # Log counts & categories ONLY â€” never log raw text or sensitive values.
        ctx.logger.info(
            "safety_check completed",
            extra={
                "job_id": ctx.job_id,
                "tenant_id": ctx.tenant_id,
                "items_checked": len(items),
                "flag_count": len(flags),
                "categories": sorted({f.category for f in flags}),
            },
        )

        blocking = any(f.severity in set(config.fail_on_severities) for f in flags)
        if blocking:
            assessment = "unsafe"
            safe = False
        elif flags:
            assessment = "flagged"
            safe = True
        else:
            assessment = "safe"
            safe = True

        return SafetyCheckOutput(
            document_id=doc_id,
            safe=safe,
            assessment=assessment,
            flags=flags,
            items_checked=len(items),
            llm_checked=llm_checked,
            limitations=limitations,
        )
