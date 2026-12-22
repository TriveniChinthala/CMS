"""Deterministic duplicate and contradiction guards ported from CMS harvest-analysis.ts."""

from __future__ import annotations

import re
import unicodedata

from agent_studio.tools.catalog.duplicate_check.models import (
    CandidateClaimForDuplicate,
    ConflictWarning,
    DuplicateCheckConfig,
    DuplicateResultItem,
)
from agent_studio.tools.catalog.source_verifier.verifier import interval_within_range
from agent_studio.tools.context import ExistingClaimRecord

_STOPWORDS = {
    "the",
    "and",
    "for",
    "with",
    "was",
    "were",
    "are",
    "is",
    "be",
    "that",
    "this",
    "than",
    "from",
    "has",
    "have",
    "had",
    "its",
    "can",
    "may",
    "all",
    "any",
    "per",
    "who",
    "which",
    "when",
    "into",
    "over",
    "also",
    "such",
    "been",
    "being",
    "within",
    "between",
    "in",
    "of",
    "to",
    "on",
    "at",
    "by",
    "as",
    "an",
    "a",
    "or",
    "should",
    "must",
    "only",
    "used",
    "using",
    "given",
    "treated",
    "patients",
    "patient",
    "treatment",
    "therapy",
    "medicine",
    "drug",
}

_SYNONYMS = {
    "subcutaneously": "subcutaneous",
    "injection": "inject",
    "injections": "inject",
    "injected": "inject",
    "administer": "administer",
    "administered": "administer",
    "administration": "administer",
    "refrigerated": "refrigerator",
    "freezing": "freeze",
    "frozen": "freeze",
    "recommending": "recommend",
    "recommended": "recommend",
    "durations": "duration",
    "years": "year",
    "months": "month",
    "weeks": "week",
    "days": "day",
    "hours": "hour",
    "minutes": "minute",
    "children": "child",
    "adolescents": "adolescent",
    "adults": "adult",
    "contraindicated": "contraindicate",
    "contraindications": "contraindicate",
    "monitoring": "monitor",
    "monitored": "monitor",
    "monitor": "monitor",
    "observations": "monitor",
    "observation": "monitor",
    "observed": "monitor",
    "observe": "monitor",
    "stored": "store",
    "storage": "store",
    "store": "store",
    "strengths": "strength",
    "standardized": "standardize",
    "standardization": "standardize",
    "effectiveness": "efficacy",
    "efficacious": "efficacy",
    "reduced": "reduce",
    "reduction": "reduce",
    "reduces": "reduce",
    "increased": "increase",
    "increases": "increase",
}

_NEGATION_RE = re.compile(
    (
        "\\b(?:not|no|never|neither|without|failed to|lack of|contraindicated|do not|must "
        "not|avoid|insufficient)\\b"
    ),
    re.IGNORECASE,
)

_QUANTITY_SIG_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:<=|>=|≤|≥|<|>|±|[−+-])?\s*\d+(?:[.,]\d+)?(?:\s*/\s*\d+)?"
    r"(?:\s*(?:%|tu/ml|tu|pnu|ug|mg|kg|ml|mmol|cm|mm|°c|°|years?|months?|weeks?|days?|hours?|minutes?|x)(?![A-Za-z]))?",
    re.IGNORECASE,
)

_COMPARATOR_RE = re.compile(
    r"\b(?:vs\.?|versus|compared\s+(?:to|with)|relative\s+to)\s+([^,;.!?]+?)(?=\s+(?:over|after|at|in|among|for|by|with)\s|[,;.!?]|$)",
    re.IGNORECASE,
)

_CONTEXT_PATTERNS = [
    re.compile(r"\b(?:introductory|induction|up-?dosing|escalation)\b", re.IGNORECASE),
    re.compile(r"\bmaintenance\b", re.IGNORECASE),
    re.compile(r"\bpregnan\w*\b", re.IGNORECASE),
    re.compile(r"\b(?:breastfeeding|lactat\w*)\b", re.IGNORECASE),
    re.compile(
        r"\b(?:infants?|children?|adolescents?|adults?|elderly|older\s+adults|pediatric|paediatric)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:in|among|for)\s+(?:patients?|participants?|subjects?)\s+(?:with|without)\s+[^,;.!?]+",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:during|after|before)\s+(?:opening|reconstitution|dilution|treatment|injection|infusion)\b",
        re.IGNORECASE,
    ),
]


def _strip_marks(text: str) -> str:
    return re.sub(r"[®™©†‡*]", "", unicodedata.normalize("NFKC", text)).strip()


def normalize_claim_exact(text: str) -> str:
    """Ported from CMS `normalizeClaimExact` in harvest-analysis.ts."""
    cleaned = _strip_marks(text).lower()
    cleaned = re.sub(r"[.!?;:,]+$", "", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _stem_token(token: str) -> str:
    if token in _SYNONYMS:
        return _SYNONYMS[token]
    if len(token) > 5 and token.endswith("ing"):
        return token[:-3]
    if len(token) > 4 and token.endswith("ed"):
        return token[:-2]
    if len(token) > 4 and token.endswith("s") and not token.endswith("ss"):
        return token[:-1]
    return token


def semantic_tokens(text: str) -> list[str]:
    """Ported from CMS `semanticTokens` in harvest-analysis.ts."""
    cleaned = _strip_marks(text).lower()
    out: list[str] = []
    for raw in re.split(r"[^a-z0-9.%/-]+", cleaned):
        t = raw.strip("./-")
        if not t or len(t) < 2 or t in _STOPWORDS:
            continue
        out.append(_stem_token(t))
    return out


def extract_quantities_signature(text: str) -> list[str]:
    """Ported from CMS `extractQuantitiesSignature` in harvest-analysis.ts."""
    norm = _strip_marks(text).lower()
    norm = re.sub(r"(\d),(\d{3})\b", r"\1\2", norm)
    norm = re.sub(r"\b(\d+)\s*x\s*(\d+)\b", r"\1x\2", norm)
    norm = re.sub(r"μg|mcg", "ug", norm)
    out: list[str] = []
    for m in _QUANTITY_SIG_RE.finditer(norm):
        val = re.sub(r"\s+", "", m.group(0)).replace("−", "-")
        val = re.sub(r"years?", "yr", val)
        val = re.sub(r"months?", "mo", val)
        val = re.sub(r"weeks?", "wk", val)
        val = re.sub(r"days?", "d", val)
        val = re.sub(r"hours?", "hr", val)
        val = re.sub(r"minutes?", "min", val)
        out.append(val)
    return sorted(out)


def _comparator_signature(text: str) -> str:
    lower = _strip_marks(text).lower()
    comps = [re.sub(r"^the\s+", "", m.group(1)).strip() for m in _COMPARATOR_RE.finditer(lower)]
    return "|".join(sorted(comps))


def _context_signature(text: str) -> str:
    lower = _strip_marks(text).lower()
    tokens: list[str] = []
    for pat in _CONTEXT_PATTERNS:
        matches = [normalize_claim_exact(m.group(0)) for m in pat.finditer(lower)]
        tokens.extend(matches)
    return "|".join(sorted(tokens))


def _threshold_direction(text: str) -> str:
    lower = _strip_marks(text).lower()
    dirs: list[str] = []
    if re.search(
        r"\baged?\s+up\s+to\s+\d+|\bup\s+to\s+\d+\s*years?|\bunder\s+\d+|\bbelow\s+\d+|<\s*\d+|≤\s*\d+|<=\s*\d+",
        lower,
    ):
        dirs.append("upper_bound")
    if re.search(
        r"\b(?:from|over|above|at\s+least)\s+\d+|\baged?\s+\d+\s*years?(?:\s+of\s+age)?\s+and\s+(?:above|older)|\b\d+\s*years?\s+and\s+(?:above|older)\b|>\s*\d+|≥\s*\d+|>=\s*\d+",
        lower,
    ):
        dirs.append("lower_bound")
    return "|".join(sorted(dirs))


def _same_product_scope(
    a: CandidateClaimForDuplicate,
    b: CandidateClaimForDuplicate | ExistingClaimRecord,
    *,
    tenant_id: int,
) -> bool:
    b_tenant = getattr(b, "tenant_id", None)
    if b_tenant is not None and b_tenant != tenant_id:
        return False
    if a.brand_id is not None and b.brand_id is not None and a.brand_id != b.brand_id:
        return False
    if a.molecule_id is not None and b.molecule_id is not None and a.molecule_id != b.molecule_id:
        return False
    if (
        a.product_name
        and b.product_name
        and normalize_claim_exact(a.product_name) != normalize_claim_exact(b.product_name)
    ):
        return False
    if isinstance(b, CandidateClaimForDuplicate) and (a.source_context or b.source_context):
        return normalize_claim_exact(a.source_context or "") == normalize_claim_exact(
            b.source_context or ""
        )
    return True


def classify_pair(
    a_text: str,
    b_text: str,
    config: DuplicateCheckConfig,
) -> tuple[str | None, float | None]:
    """Ported from CMS `classifyPair` in harvest-analysis.ts."""
    if a_text.strip() == b_text.strip():
        return "exact", 1.0
    if normalize_claim_exact(a_text) == normalize_claim_exact(b_text):
        return "normalized", 1.0

    # Safety guards: never merge different numbers, comparators, thresholds, negation, or context.
    if extract_quantities_signature(a_text) != extract_quantities_signature(b_text):
        return None, None
    if _comparator_signature(a_text) != _comparator_signature(b_text):
        return None, None
    if _threshold_direction(a_text) != _threshold_direction(b_text):
        return None, None
    if bool(_NEGATION_RE.search(a_text)) != bool(_NEGATION_RE.search(b_text)):
        return None, None
    if _context_signature(a_text) != _context_signature(b_text):
        return None, None

    ta = set(semantic_tokens(a_text))
    tb = set(semantic_tokens(b_text))
    if len(ta) < 3 or len(tb) < 3:
        return None, None
    intersection = len(ta & tb)
    union = len(ta | tb)
    jaccard = intersection / union if union else 0.0
    min_cover = intersection / min(len(ta), len(tb))
    if intersection >= 4 and (
        jaccard >= config.jaccard_threshold
        or (min_cover >= config.min_cover_threshold and len(ta) == len(tb))
    ):
        return "semantic_equivalent", round(jaccard, 4)
    return None, None


def _extract_age_bound(text: str) -> tuple[str, float, bool] | None:
    """Return `(bound_kind, years, is_pediatric_ceiling_or_adult_floor)`.

    The third flag is True when the wording unambiguously expresses an incompatible
    population split if touching at the same year (e.g. 'children aged up to 5 years'
    vs 'from 5 years of age and above').
    """
    lower = _strip_marks(text).lower()
    m_min = re.search(
        r"\b(?:from|over|above|at\s+least|≥|>=|>)\s*(\d+(?:\.\d+)?)\s*years?(?:\s+of\s+age)?(?:\s+and\s+(?:above|older))?\b",
        lower,
    ) or re.search(
        r"\b(?:aged?\s+)?(\d+(?:\.\d+)?)\s*years?(?:\s+of\s+age)?\s+and\s+(?:above|older)\b", lower
    )
    if m_min:
        matched = m_min.group(0)
        is_open_upper = bool(re.search(r"\band\s+(?:above|older)\b|\bover\b|\babove\b|>", matched))
        return ("min", float(m_min.group(1)), is_open_upper)
    m_max = re.search(
        r"\b(?:aged?\s+up\s+to|up\s+to|under|below|younger\s+than|≤|<=|<)\s*(\d+(?:\.\d+)?)\s*years?(?:\s+of\s+age)?\b",
        lower,
    )
    if m_max:
        matched = m_max.group(0)
        # Strict exclusive bound (<, under, below, younger than) or pediatric 'children ... up to N years'
        is_ped_ceiling = bool(
            re.search(r"\b(?:under|below|younger\s+than)\b|<(?!=)", matched)
            or (
                re.search(r"\b(?:children|child|infants?|pediatric|paediatric)\b", lower)
                and re.search(r"\baged?\s+up\s+to\b|\bup\s+to\b", matched)
            )
        )
        return ("max", float(m_max.group(1)), is_ped_ceiling)
    return None


def _extract_recommended_duration_years(text: str) -> float | None:
    lower = _strip_marks(text).lower()
    if not re.search(
        r"\brecommended\b.*\b(?:duration|treatment)\b|\btreatment\s+duration\b", lower
    ):
        return None
    m = re.search(r"\b(\d+(?:\.\d+)?)\s*years?\b", lower)
    return float(m.group(1)) if m else None


def _extract_observation_minutes(text: str) -> int | None:
    lower = _strip_marks(text).lower()
    if not re.search(r"\b(?:monitored|observation|observe)\b", lower):
        return None
    m = re.search(r"\b(\d+)\s*min(?:ute)?s?\b", lower)
    return int(m.group(1)) if m else None


def _extract_storage_range_c(text: str) -> tuple[int, int] | None:
    lower = _strip_marks(text).lower()
    if not re.search(r"\b(?:store|stored|storage|refrigerator|keep|kept)\b", lower):
        return None
    m = re.search(r"(\d+)\s*°?\s*c?\s*[–-]\s*(\d+)\s*°\s*c", lower)
    return (int(m.group(1)), int(m.group(2))) if m else None


def _detect_pair_conflict(a_text: str, b_text: str) -> tuple[str, str] | None:
    """Detect material polarity or CMS numerical/dosage/age/storage contradictions."""
    # 1. Age-bound conflicts (e.g. >= 12 years vs >= 18 years, disjoint min > max,
    #    or incompatible touching pediatric ceiling vs open-ended adult/older floor).
    age_a = _extract_age_bound(a_text)
    age_b = _extract_age_bound(b_text)
    if age_a and age_b:
        if age_a[0] == age_b[0] and age_a[1] != age_b[1]:
            return (
                "age",
                "Conflicting age eligibility threshold "
                f"({age_a[0]} {age_a[1]:g} vs {age_b[1]:g} years).",
            )
        if age_a[0] != age_b[0]:
            min_yr = age_a[1] if age_a[0] == "min" else age_b[1]
            max_yr = age_a[1] if age_a[0] == "max" else age_b[1]
            min_flag = age_a[2] if age_a[0] == "min" else age_b[2]
            max_flag = age_a[2] if age_a[0] == "max" else age_b[2]
            if min_yr > max_yr or (min_yr == max_yr and min_flag and max_flag):
                return (
                    "age",
                    f"Conflicting age eligibility thresholds (min {min_yr:g} vs max {max_yr:g} years).",
                )

    # 2. Recommended duration conflict
    dur_a = _extract_recommended_duration_years(a_text)
    dur_b = _extract_recommended_duration_years(b_text)
    if dur_a is not None and dur_b is not None and dur_a != dur_b:
        return (
            "duration",
            f"Conflicting recommended treatment duration ({dur_a:g} vs {dur_b:g} years).",
        )

    # 3. Post-dose observation minutes conflict
    obs_a = _extract_observation_minutes(a_text)
    obs_b = _extract_observation_minutes(b_text)
    if obs_a is not None and obs_b is not None and obs_a != obs_b:
        return "safety", f"Conflicting observation duration ({obs_a} vs {obs_b} minutes)."

    # 4. Storage temperature range conflict
    stor_a = _extract_storage_range_c(a_text)
    stor_b = _extract_storage_range_c(b_text)
    if stor_a is not None and stor_b is not None and stor_a != stor_b:
        return (
            "storage",
            "Conflicting storage temperature range "
            f"({stor_a[0]}-{stor_a[1]}°C vs {stor_b[0]}-{stor_b[1]}°C).",
        )

    if _context_signature(a_text) != _context_signature(b_text):
        return None
    if _comparator_signature(a_text) != _comparator_signature(b_text):
        return None

    # 5. Skip direct polarity conflict when one statement's time frequency is simply a
    #    subset inside the other's permitted interval (e.g. 'weekly' within '7 to 14 days').
    if interval_within_range(a_text, b_text) or interval_within_range(b_text, a_text):
        return None

    # 6. Opposite negation polarity with identical topic/quantities
    if bool(_NEGATION_RE.search(a_text)) != bool(
        _NEGATION_RE.search(b_text)
    ) and extract_quantities_signature(a_text) == extract_quantities_signature(b_text):
        ta = {t for t in semantic_tokens(a_text) if not _NEGATION_RE.search(t)}
        tb = {t for t in semantic_tokens(b_text) if not _NEGATION_RE.search(t)}
        if len(ta) >= 4 and len(tb) >= 4:
            shared = len(ta & tb)
            jaccard = shared / len(ta | tb)
            if shared >= 4 and jaccard >= 0.55:
                return "polarity", "Direct affirmation vs negation conflict on the same subject."
    return None


def analyze_duplicates(
    claims: list[CandidateClaimForDuplicate],
    existing_claims: list[ExistingClaimRecord],
    config: DuplicateCheckConfig,
    *,
    tenant_id: int,
) -> tuple[list[DuplicateResultItem], list[ConflictWarning]]:
    """Ported from CMS `analyzeHarvestDuplicates` and conflict checks."""
    out = [DuplicateResultItem(claim_id=c.claim_id) for c in claims]
    conflicts: list[ConflictWarning] = []

    # 1. Check against tenant-scoped existing library claims
    for idx, prop in enumerate(claims):
        for lib in existing_claims:
            if config.require_same_claim_type and prop.claim_type != lib.claim_type:
                continue
            if not _same_product_scope(prop, lib, tenant_id=tenant_id):
                continue
            kind, score = classify_pair(prop.claim_text, lib.claim_text, config)
            if kind is not None:
                sim = lib.similarity_score if lib.similarity_score is not None else score
                out[idx] = DuplicateResultItem(
                    claim_id=prop.claim_id,
                    status="library_duplicate",
                    match_kind=kind,
                    existing_claim_id=lib.id,
                    existing_claim_status=lib.approval_status,
                    matching_claim_text=lib.claim_text,
                    similarity_score=sim,
                    reason=(
                        f"{kind} match against existing library claim #{lib.id} "
                        f"({lib.approval_status})."
                    ),
                )
                break
            if config.detect_conflicts:
                conf = _detect_pair_conflict(prop.claim_text, lib.claim_text)
                if conf is not None:
                    conflicts.append(
                        ConflictWarning(
                            claim_id=prop.claim_id,
                            conflicting_claim_id=str(lib.id),
                            category=conf[0],
                            reason=conf[1],
                        )
                    )

    # 2. Check within current execution run (across pages/chunks)
    for i in range(len(claims)):
        for j in range(i + 1, len(claims)):
            a, b = claims[i], claims[j]
            if not _same_product_scope(a, b, tenant_id=tenant_id):
                continue
            same_type = a.claim_type == b.claim_type
            cross_page = a.page_number is not None and b.page_number is not None and a.page_number != b.page_number
            kind, score = classify_pair(a.claim_text, b.claim_text, config)
            # Only require same claim_type on the same page; across pages, identical
            # factual assertions (guarded by numbers/polarity/context) are still duplicates
            # even if the extractor assigned a different CMS claim_type.
            if kind is not None and not same_type and config.require_same_claim_type and not cross_page:
                kind = None
            if kind is None:
                if config.detect_conflicts:
                    conf = _detect_pair_conflict(a.claim_text, b.claim_text)
                    if conf is not None:
                        conflicts.append(
                            ConflictWarning(
                                claim_id=a.claim_id,
                                conflicting_claim_id=b.claim_id,
                                category=conf[0],
                                reason=conf[1],
                            )
                        )
                continue

            if b.claim_id not in out[i].matching_claim_ids:
                out[i].matching_claim_ids.append(b.claim_id)
            if a.claim_id not in out[j].matching_claim_ids:
                out[j].matching_claim_ids.append(a.claim_id)
            if out[j].status == "none":
                page_ref = f"p.{a.page_number}" if a.page_number else "earlier in run"
                out[j] = DuplicateResultItem(
                    claim_id=b.claim_id,
                    status="in_run_duplicate",
                    match_kind=kind,
                    matching_claim_ids=out[j].matching_claim_ids,
                    matching_claim_text=a.claim_text,
                    similarity_score=score,
                    reason=f"{kind} match to {a.claim_id} ({page_ref}) in this run.",
                )

    return out, conflicts
