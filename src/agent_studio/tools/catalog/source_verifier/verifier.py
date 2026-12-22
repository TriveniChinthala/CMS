"""Deterministic source verification from CMS Harvest and legacy output validation."""

from __future__ import annotations

import re
import unicodedata

from agent_studio.contracts.document import Block

_NEGATION_RE = re.compile(
    (
        "\\b(?:not|no|never|neither|without|failed to|lack of|do not|must not|cannot|free "
        "of|insufficient|contraindicated|contraindications?)\\b"
    ),
    re.IGNORECASE,
)

_QUANTITY_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:[−+-])?\d+(?:[.,]\d+)?(?:\s*/\s*\d+)?"
    r"(?:\s*(?:%|mm\s?hg|tu/ml|tu|pnu|iu|ir|sq-hdm|sq|ug|mg|kg|ml|mmol|cm|mm|°c|°|years?|months?|weeks?|days?|hours?|minutes?)(?![A-Za-z]))?",
    re.IGNORECASE,
)

_PVALUE_RE = re.compile(
    r"\bp\s*(?:[- ]?value\s*)?(<=|>=|[=<>≤≥])\s*((?:\d+)?\.\d+|\d+)(?![A-Za-z0-9_])",
    re.IGNORECASE,
)

_THRESHOLD_RE = re.compile(r"(<=|>=|[<>≤≥])\s*([+-]?\d+(?:[.,]\d+)?)")

_UPPER_BOUND_RE = re.compile(
    r"\baged?\s+up\s+to\b|\bup\s+to\b|\bunder\b|\bbelow\b|\byounger\s+than\b|<=|≤|<",
    re.IGNORECASE,
)

_LOWER_BOUND_RE = re.compile(
    r"\bfrom\s+\d+.*\babove\b|\band\s+above\b|\bover\b|\babove\b|\bat\s+least\b|>=|≥|>",
    re.IGNORECASE,
)

_COMPARATOR_RE = re.compile(
    r"\b(?:vs\.?|versus|compared\s+(?:to|with)|relative\s+to)\s+([^,;.!?]+?)(?=\s+(?:over|after|at|in|among|for|by|with)\s|[,;.!?]|$)",
    re.IGNORECASE,
)

_QUALIFIER_PATTERNS = [
    re.compile(r"\b(?:introductory|induction|up-?dosing|escalation|maintenance)\b", re.IGNORECASE),
    re.compile(r"\b(?:pregnan\w*|breastfeeding|lactat\w*)\b", re.IGNORECASE),
    re.compile(
        r"\b(?:infants?|children|child|adolescents?|adults?|elderly|older\s+adults|pediatric|paediatric)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:aged?\s+(?:up\s+to\s+\d+|>=?\s*\d+|<=?\s*\d+|\d+\s*(?:to|[-–])\s*\d+|\d+)\s*years?(?:\s+and\s+(?:above|older))?)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:for\s+at\s+least\s+\d+\s*(?:minutes?|hours?|days?|weeks?|months?|years?)|over\s+\d+\s*(?:days?|weeks?|months?|years?))\b",
        re.IGNORECASE,
    ),
]


def _normalized(text: str) -> str:
    return " ".join(text.split())


_EXCERPT_TRANSLATE = str.maketrans(
    {
        "\u00a0": " ",
        "\u202f": " ",
        "\u2007": " ",
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2010": "-",
        "\u2011": "-",
        "\u2013": "-",
        "\u2014": "-",
    }
)


def _word_pattern(word: str, allow_hyphen_break: bool) -> str:
    if not allow_hyphen_break:
        return re.escape(word)
    parts: list[str] = []
    for idx, ch in enumerate(word):
        if ch == "-":
            parts.append(r"(?:-\s*|\s*)")
        else:
            parts.append(re.escape(ch))
            if idx + 1 < len(word) and word[idx + 1] != "-" and ch.isalnum() and word[idx + 1].isalnum():
                parts.append(r"(?:-\s*)?")
    return "".join(parts)


def exact_excerpt(source: str, quote: str | None, max_chars: int = 1500) -> str | None:
    """Ported from CMS `exactExcerpt` in harvest-evidence.ts.

    Matches whitespace-normalized words with alphanumeric word-boundary checks
    so `'time'` does not match inside `'lifetime'`, with fallback normalization
    for PDF line-break hyphenation and typographic punctuation while returning
    the verbatim substring from `source`.
    """
    if not isinstance(quote, str) or len(quote.strip()) < 4 or len(quote) > max_chars:
        return None
    norm_quote = _normalized(quote.translate(_EXCERPT_TRANSLATE))
    words = [w for w in norm_quote.split(" ") if w]
    if not words:
        return None

    def _find(text: str, allow_hyphen_break: bool) -> str | None:
        pattern = r"\s+".join(_word_pattern(w, allow_hyphen_break) for w in words)
        for match in re.finditer(pattern, text):
            start, end = match.start(), match.end()
            if end - start > max_chars:
                continue
            before = text[start - 1] if start > 0 else ""
            after = text[end] if end < len(text) else ""
            matched_text = source[start:end] if len(source) == len(text) else match.group(0)
            if (before.isalnum() and matched_text[:1].isalnum()) or (
                after.isalnum() and matched_text[-1:].isalnum()
            ):
                continue
            return matched_text
        return None

    direct = _find(source, allow_hyphen_break=False)
    if direct is not None:
        return direct
    norm_source = source.translate(_EXCERPT_TRANSLATE)
    return _find(norm_source, allow_hyphen_break=True)


def normalize_quantity_text(text: str) -> str:
    """Ported from CMS `normalizeQuantityText` in harvest-evidence.ts."""
    out = unicodedata.normalize("NFKC", text).lower()
    out = re.sub(r"(\d),(\d{3})\b", r"\1\2", out)
    out = re.sub(r"\b(\d+)\s*[x×]\s*(\d+)\b", r"\1x\2", out)
    out = re.sub(r"μg|mcg", "ug", out)
    out = out.replace("−", "-")
    out = re.sub(
        r"(?<![A-Za-z0-9_])([+-]?\d+(?:\.\d+)?)\s*(?:°c\s*)?[-–—]\s*([+-]?\d+(?:\.\d+)?)\s*°c\b",
        r"\1°c to \2°c",
        out,
    )
    return out


def quantities(text: str) -> list[str]:
    """Ported from CMS `quantities` in harvest-evidence.ts."""
    norm = normalize_quantity_text(text)
    return [re.sub(r"\s+", "", m.group(0)) for m in _QUANTITY_RE.finditer(norm)]


def _p_values(text: str) -> list[str]:
    norm = normalize_quantity_text(text)
    out: list[str] = []
    for op, num in _PVALUE_RE.findall(norm):
        mapped = "<=" if op == "≤" else ">=" if op == "≥" else op
        out.append(f"{mapped}{float(num):g}")
    return out


def _thresholds(text: str) -> list[str]:
    norm = normalize_quantity_text(text)
    out: list[str] = []
    for op, val in _THRESHOLD_RE.findall(norm):
        mapped = "<=" if op == "≤" else ">=" if op == "≥" else op
        out.append(f"{mapped}{val}")
    return out


_RANGE_UNIT_RE = re.compile(
    r"(?<![A-Za-z0-9_])(\d+(?:[.,]\d+)?)\s*(?:to|[-–—])\s*(\d+(?:[.,]\d+)?)"
    r"\s*(%|mm\s?hg|tu/ml|tu|pnu|iu|ir|sq-hdm|sq|ug|mg|kg|ml|mmol|cm|mm|°c|°|years?|months?|weeks?|days?|hours?|minutes?)(?![A-Za-z])",
    re.IGNORECASE,
)

_SUPERSCRIPT_REF_IN_TEXT_RE = re.compile(r"\b[A-Za-z][a-z]{2,}(\d{1,2})(?![A-Za-z0-9])")
_EXPLICIT_REF_IN_CLAIM_RE = re.compile(
    r"\b(?:referenced\s+as\s+(?:claim|footnote|note|ref(?:erence)?)|footnote|note|ref(?:erence)?)\s+(\d{1,2})\b",
    re.IGNORECASE,
)

_QUALIFYING_CEILING_RE = re.compile(
    r"(?:,\s*but\s+|;\s*)(?:must|should)\s+not\s+exceed\s+[^.;]+|\bnot\s+to\s+exceed\s+[^.;,]+",
    re.IGNORECASE,
)

_UNIT_IN_LABEL_RE = re.compile(
    r"\(\s*(%|mm\s?hg|tu/ml|tu|pnu|iu|ir|sq-hdm|sq|ug|mg|kg|ml|mmol|cm|mm|°c|years?|months?|weeks?|days?|hours?|minutes?)\s*\)",
    re.IGNORECASE,
)

_FREQUENCY_DAYS: list[tuple[re.Pattern[str], tuple[float, float]]] = [
    (re.compile(r"\b(?:once\s+)?daily\b|\bevery\s+day\b", re.IGNORECASE), (1.0, 1.0)),
    (re.compile(r"\b(?:once\s+)?weekly\b|\bevery\s+week\b", re.IGNORECASE), (7.0, 7.0)),
    (re.compile(r"\b(?:biweekly|fortnightly|every\s+2\s+weeks?)\b", re.IGNORECASE), (14.0, 14.0)),
    (re.compile(r"\b(?:once\s+)?monthly\b|\bevery\s+month\b", re.IGNORECASE), (28.0, 31.0)),
]

_UNIT_TO_DAYS = {
    "day": 1.0,
    "days": 1.0,
    "week": 7.0,
    "weeks": 7.0,
    "month": 30.0,
    "months": 30.0,
    "year": 365.0,
    "years": 365.0,
}

_TIME_RANGE_RE = re.compile(
    r"(?<![A-Za-z0-9_])(\d+(?:[.,]\d+)?)\s*(?:to|[-–—])\s*(\d+(?:[.,]\d+)?)\s*(days?|weeks?|months?|years?)(?![A-Za-z])",
    re.IGNORECASE,
)


def _expand_range_units(text: str) -> set[str]:
    """Expand shared-unit ranges like '5 to 11 years' or '12 to17 years' into both endpoints."""
    norm = normalize_quantity_text(text)
    out: set[str] = set()
    for lo, hi, unit in _RANGE_UNIT_RE.findall(norm):
        out.update(quantities(f"{lo} {unit}"))
        out.update(quantities(f"{hi} {unit}"))
        out.add(lo.replace(",", "."))
        out.add(hi.replace(",", "."))
    return out


def extract_time_interval_days(text: str) -> tuple[float, float] | None:
    """Extract a time interval in days from numeric ranges or frequency adverbs."""
    norm = normalize_quantity_text(text)
    m = _TIME_RANGE_RE.search(norm)
    if m:
        lo = float(m.group(1).replace(",", "."))
        hi = float(m.group(2).replace(",", "."))
        mult = _UNIT_TO_DAYS.get(m.group(3).lower(), 1.0)
        return (min(lo, hi) * mult, max(lo, hi) * mult)
    for pat, bounds in _FREQUENCY_DAYS:
        if pat.search(norm):
            return bounds
    return None


def interval_within_range(claim: str, evidence: str) -> bool:
    """Return True when a claim's frequency/interval is a STRICT proper subset inside
    the evidence's wider interval (e.g. 'weekly' = 7d inside '7 to 14 days'), NOT when
    both statements simply share the exact same interval."""
    c_int = extract_time_interval_days(claim)
    e_int = extract_time_interval_days(evidence)
    if c_int is None or e_int is None:
        return False
    return (e_int[0] <= c_int[0] and c_int[1] <= e_int[1]) and c_int != e_int


def _extract_label_units(text: str) -> set[str]:
    return {re.sub(r"\s+", "", u.lower()) for u in _UNIT_IN_LABEL_RE.findall(text)}


def _strip_explicit_superscript_refs(claim: str, evidence: str) -> str:
    """Remove explicit footnote citations (e.g. 'referenced as claim 1') only when
    the matching superscript digit appears attached to a lowercase word in `evidence`
    (e.g. 'Spectrum1', 'Adherence2'). Never strips clinical dosages or measurements."""
    ev_refs = set(_SUPERSCRIPT_REF_IN_TEXT_RE.findall(evidence))
    if not ev_refs:
        return claim

    def _repl(match: re.Match[str]) -> str:
        return " " if match.group(1) in ev_refs else match.group(0)

    return _EXPLICIT_REF_IN_CLAIM_RE.sub(_repl, claim)


def _strip_qualifying_ceiling(claim: str, evidence: str) -> str:
    """Strip non-contradictory ceiling caveats (e.g. ', but must not exceed the expiry date')
    from `evidence` when evaluating polarity of a positive claim that does not mention
    exceeding/expiry."""
    if re.search(r"\b(?:exceed\w*|expir\w*)\b", claim, re.IGNORECASE):
        return evidence
    return _QUALIFYING_CEILING_RE.sub(" ", evidence)


def has_omitted_ceiling_condition(claim: str, evidence: str) -> bool:
    """Return True when `evidence` attaches a mandatory ceiling/expiry caveat
    (e.g. ', but must not exceed the expiry date') that `claim` silently omitted."""
    if not _QUALIFYING_CEILING_RE.search(evidence):
        return False
    if re.search(r"\b(?:exceed\w*|expir\w*)\b", claim, re.IGNORECASE):
        return False
    return True


def supplies_quantities(claim: str, evidence: str, table_values: list[str] | None = None) -> bool:
    """Ported from CMS `suppliesQuantities` in harvest-evidence.ts.

    Also expands shared-unit numeric ranges (`5 to 11 years`, `12 to17 years`, `7 to 14 days`)
    so endpoint quantities are matched consistently, and ignores explicit superscript footnote
    annotations (`referenced as claim 1`) only when the exact superscript marker is present
    attached to a word in `evidence` (`Spectrum1`).
    """
    effective_claim = _strip_explicit_superscript_refs(claim, evidence)
    ev_quantities = quantities(evidence)
    available = set(ev_quantities) | set(table_values or []) | _expand_range_units(evidence)
    # Only genuinely unitless numbers from source (e.g. chart ticks '0.7' or '27 from 29')
    # enter `bare_available` — never strip '%', 'mg', 'ug', etc. off '42%' or '84%'.
    unitless_available = {
        q for q in available if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", q) is not None
    }
    # Label units in evidence (e.g. 'Therapeutic solution (ml)') authorize unitless numbers in that unit
    label_units = _extract_label_units(evidence)
    if label_units:
        for num in unitless_available:
            for u in label_units:
                available.add(f"{num}{u}")
    claim_qs = set(quantities(effective_claim)) | (
        _expand_range_units(effective_claim)
        if _RANGE_UNIT_RE.search(normalize_quantity_text(effective_claim))
        else set()
    )
    available_p = set(_p_values(evidence))
    available_t = set(_thresholds(evidence))
    return (
        all(t in available_t for t in _thresholds(effective_claim))
        and all(q in available for q in claim_qs)
        and all(p in available_p for p in _p_values(effective_claim))
    )


def has_threshold_polarity_mismatch(claim: str, evidence: str) -> bool:
    """Ported from CMS `hasThresholdPolarityMismatch` in harvest-evidence.ts.

    Strips p-value operators (e.g. `p < 0.05`) first so statistical p-values
    do not mask clinical threshold inversions (`>= 18 years` vs `< 18 years`).
    """
    clean_claim = _PVALUE_RE.sub(" ", claim)
    clean_evidence = _PVALUE_RE.sub(" ", evidence)
    c_upper = bool(_UPPER_BOUND_RE.search(clean_claim))
    c_lower = bool(_LOWER_BOUND_RE.search(clean_claim))
    e_upper = bool(_UPPER_BOUND_RE.search(clean_evidence))
    e_lower = bool(_LOWER_BOUND_RE.search(clean_evidence))
    if c_upper and not e_upper and e_lower:
        return True
    if c_lower and not e_lower and e_upper:
        return True
    return False


_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?;])\s+|\n+")
_STOPWORDS_POL = {
    "the", "and", "for", "with", "was", "were", "are", "is", "be", "that", "this",
    "than", "from", "has", "have", "had", "its", "can", "may", "all", "any", "in",
    "of", "to", "on", "at", "by", "as", "an", "a", "or", "it", "these", "those",
}


def _content_tokens(text: str) -> set[str]:
    clean = re.sub(r"[®™©]", "", text.lower())
    return {
        t for t in re.split(r"[^a-z0-9]+", clean)
        if len(t) >= 2 and t not in _STOPWORDS_POL and not _NEGATION_RE.fullmatch(t)
    }


def _is_complement_age_statement(claim: str, sentence: str) -> bool:
    """True when a positive 'from N years and above' claim is matched by a negative
    exclusion of the complement band ('children under N years ... not recommended/suitable')."""
    m_c = re.search(
        r"\b(?:from|aged?\s+)?(\d+)\s*years?(?:\s+of\s+age)?\s+and\s+(?:above|older)\b|\bover\s+(\d+)\s*years?\b",
        claim,
        re.IGNORECASE,
    )
    m_s = re.search(
        r"\b(?:under|below|younger\s+than)\s+(\d+)\s*years?\b.*\b(?:not\s+(?:considered\s+suitable|recommended)|unsuitable)\b",
        sentence,
        re.IGNORECASE,
    )
    if m_c and m_s:
        c_age = int(m_c.group(1) or m_c.group(2))
        s_age = int(m_s.group(1))
        return c_age == s_age
    return False


_CLAUSE_SPLIT_RE = re.compile(
    r"(?<=[.!?;])\s+|\n+|,\s+(?:and\s+|but\s+)?|\s+\band\b(?=\s+(?:must|do|does|should|is|are|can|cannot|will|shall|not|no|never|keep|kept|store|stored|avoid|administer\w*)\b)",
    re.IGNORECASE,
)


_NEG_STEM_MAP = {
    "frozen": "freeze",
    "freezing": "freeze",
    "kept": "keep",
    "stored": "store",
    "storing": "store",
    "given": "give",
    "taken": "take",
}


def _token_stem4(tok: str) -> str:
    mapped = _NEG_STEM_MAP.get(tok, tok)
    return mapped[:5] if len(mapped) >= 5 else mapped


def _token_overlap(a: set[str], b: set[str]) -> int:
    if not a or not b:
        return 0
    norm_b = {_token_stem4(t) for t in b}
    return sum(1 for t in a if t in b or _token_stem4(t) in norm_b)


def has_negation_mismatch(claim: str, evidence: str) -> bool:
    """Detect opposite affirmation/negation polarity between claim and aligned evidence.

    - Handles multi-sentence evidence (e.g. ignoring an unrelated 'No other risks are expected').
    - Handles multi-clause claims (e.g. storage 'refrigerated, must not be frozen, kept out of
      reach' vs 'Store in a refrigerator. Do not freeze. Keep out of the reach of children.').
    - Treats non-contradictory ceiling caveats (e.g. ', but must not exceed the expiry date')
      separately when the claim does not mention expiry/exceeding.
    - Handles complementary age exclusions ('from 5 years and above' vs 'under 5 years not suitable').
    """
    claim_neg = bool(_NEGATION_RE.search(claim))
    eff_evidence = _strip_qualifying_ceiling(claim, evidence) if not claim_neg else evidence

    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(eff_evidence) if s.strip()]
    if len(sentences) <= 1:
        if not claim_neg and _is_complement_age_statement(claim, eff_evidence):
            return False
        if claim_neg == bool(_NEGATION_RE.search(eff_evidence)):
            return False
        # Single sentence containing an independent negated trailing clause (e.g.
        # 'allergoids, derived from allergens, do have only few or no remaining IgE binding')
        ev_clauses = [c.strip() for c in re.split(r",\s+", eff_evidence) if c.strip()]
        if not claim_neg and len(ev_clauses) >= 2:
            c_toks = _content_tokens(claim)
            matched_pos = False
            matched_neg = False
            for cl in ev_clauses:
                ov = _token_overlap(c_toks, _content_tokens(cl))
                if ov >= 2:
                    if _NEGATION_RE.search(cl):
                        matched_neg = True
                    else:
                        matched_pos = True
            if matched_pos and not matched_neg:
                return False
        return True

    # Multi-sentence evidence: if claim has multiple clauses and contains negation, verify
    # each claim clause against its best-aligned evidence sentence.
    claim_clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(claim) if c.strip()]
    if len(claim_clauses) >= 2 and claim_neg:
        any_neg_matched = False
        all_checked_ok = True
        for cc in claim_clauses:
            cc_toks = _content_tokens(cc)
            if not cc_toks:
                continue
            cc_neg = bool(_NEGATION_RE.search(cc))
            best_ov = 0
            best_s: list[str] = []
            for sent in sentences:
                ov = _token_overlap(cc_toks, _content_tokens(sent))
                if ov > best_ov:
                    best_ov = ov
                    best_s = [sent]
                elif ov == best_ov and ov > 0:
                    best_s.append(sent)
            if not best_s or best_ov == 0:
                continue
            if cc_neg:
                if any(bool(_NEGATION_RE.search(s)) for s in best_s):
                    any_neg_matched = True
                else:
                    all_checked_ok = False
            else:
                if any(not _NEGATION_RE.search(s) for s in best_s) or any(
                    _is_complement_age_statement(cc, s) for s in best_s
                ):
                    continue
                all_checked_ok = False
        if any_neg_matched and all_checked_ok:
            return False

    c_toks = _content_tokens(claim)
    if not c_toks:
        return claim_neg != bool(_NEGATION_RE.search(eff_evidence))

    best_score = 0.0
    best_overlap = 0
    best_sentences: list[str] = []
    for sent in sentences:
        s_toks = _content_tokens(sent)
        overlap = _token_overlap(c_toks, s_toks)
        if overlap == 0:
            continue
        score = overlap / len(c_toks)
        if overlap > best_overlap or (overlap == best_overlap and score > best_score):
            best_overlap = overlap
            best_score = score
            best_sentences = [sent]
        elif overlap == best_overlap and score == best_score:
            best_sentences.append(sent)

    if best_sentences and (best_overlap >= 3 or best_score >= 0.5):
        aligned = " ".join(best_sentences)
        if not claim_neg and all(_is_complement_age_statement(claim, s) for s in best_sentences):
            return False
        if not claim_neg and any(
            not _NEGATION_RE.search(s) and _token_overlap(c_toks, _content_tokens(s)) >= 3
            for s in best_sentences
        ):
            return False
        return claim_neg != bool(_NEGATION_RE.search(aligned))

    if not claim_neg and any(_is_complement_age_statement(claim, s) for s in sentences):
        return False
    return claim_neg != bool(_NEGATION_RE.search(eff_evidence))


def _label_unit(label: str) -> str | None:
    m = re.search(r"\(([^()]+)\)\s*$|(?:^|\s)(%)\s*$", label)
    if not m:
        return None
    unit = m.group(1) or m.group(2)
    if not unit:
        return None
    q = quantities(f"0 {unit}")
    return unit if q and q[0] != "0" else None


def _evidence_label(label: str) -> str:
    if _label_unit(label):
        return re.sub(r"\s*\([^()]+\)\s*$|\s*%\s*$", "", label).strip()
    return label


def _values_in_table_cell(cell: str, labels: list[str]) -> list[str]:
    vals = quantities(cell)
    number = normalize_quantity_text(cell).strip()
    if not re.fullmatch(r"[+-]?\d+(?:[.,]\d+)?", number):
        return vals
    units: set[str] = set()
    for label in labels:
        unit = _label_unit(label)
        if not unit:
            continue
        with_unit = quantities(f"{number} {unit}")
        if with_unit and with_unit[0] != number:
            units.add(with_unit[0])
    return list(units) if len(units) == 1 else vals


def table_quantities(rows: list[list[str]], headers: list[list[str]]) -> list[str]:
    """Ported from CMS `tableQuantities` in harvest-evidence.ts."""
    out: list[str] = []
    for row in rows:
        for col, cell in enumerate(row):
            if col > 0:
                labels = [row[0] if row else "", *(h[col] if col < len(h) else "" for h in headers)]
                out.extend(_values_in_table_cell(cell, labels))
    return out


def matches_table_coordinates(claim: str, rows: list[list[str]], headers: list[list[str]]) -> bool:
    """Ported from CMS `matchesTableCoordinates` in harvest-evidence.ts."""
    text = normalize_quantity_text(claim)

    def mentions(body: str, label: str) -> bool:
        phrase = _normalized(normalize_quantity_text(label))
        if not phrase:
            return False
        pat = rf"(?<![A-Za-z0-9_]){re.escape(phrase)}(?![A-Za-z0-9_])"
        return re.search(pat, _normalized(body)) is not None

    col_labels = [
        _evidence_label(cell)
        for h in headers
        for cell in h[1:]
        if cell.strip() and not quantities(cell)
    ]
    by_label: dict[str, set[str]] = {}
    for row in rows:
        for col, cell in enumerate(row):
            labels = [row[0] if row else "", *(h[col] if col < len(h) else "" for h in headers)]
            vals_in_cell = _values_in_table_cell(cell, labels) if col > 0 else []
            for label in (_evidence_label(lbl) for lbl in labels):
                if mentions(text, label):
                    by_label.setdefault(label, set()).update(vals_in_cell)

    clauses = re.split(r"\s*(?:;|\n|,\s+|\band\b|\bversus\b|\bvs\.?)\s*", text)
    mentioned_cols = list(dict.fromkeys(lbl for lbl in col_labels if by_label.get(lbl)))
    named_rows = list(
        dict.fromkeys(
            _evidence_label(r[0]) for r in rows if r and by_label.get(_evidence_label(r[0]))
        )
    )
    data_values = set(table_quantities(rows, headers))

    for clause in clauses:
        vals = quantities(clause)
        if not vals:
            continue
        for labels in (mentioned_cols, named_rows):
            relevant = [v for v in vals if v in data_values]
            if not relevant:
                continue
            local = [lbl for lbl in labels if mentions(clause, lbl)]
            if len(labels) > 1 and len(local) != 1:
                return False
            if any(v not in by_label.get(lbl, set()) for lbl in local for v in relevant):
                return False
    return True


def _normalize_cells(line: str) -> list[str]:
    trimmed = line.strip().strip("|").strip()
    if not trimmed:
        return []
    if "\t" in trimmed:
        return [_normalized(c) for c in trimmed.split("\t") if _normalized(c)]
    if "|" in trimmed:
        return [_normalized(c) for c in re.split(r"\s*\|\s*", trimmed) if _normalized(c)]
    return [_normalized(trimmed)]


def _row_contains_cell_sequence(row: list[str], cells: list[str]) -> bool:
    if not cells or len(cells) > len(row):
        return False
    norm_row = [_normalized(c) for c in row]
    for start in range(len(norm_row) - len(cells) + 1):
        if norm_row[start : start + len(cells)] == cells:
            return True
    return False


def verify_table_block(claim: str, quote: str, block: Block) -> tuple[bool, list[str], str | None]:
    """Verify a table-derived claim against a structured TABLE block."""
    rows_raw = block.table_rows or []
    block_text = block.text.strip() or "\n".join("\t".join(r) for r in rows_raw)
    if not rows_raw and "\t" in block_text:
        rows_raw = [line.split("\t") for line in block_text.splitlines() if line.strip()]
    if len(rows_raw) < 2:
        return False, ["missing_table_structure"], None

    headers = [rows_raw[0]]
    body_rows = rows_raw[1:]

    # Check quoted cells appear in table rows
    quoted_lines = [_normalize_cells(line) for line in quote.splitlines() if line.strip()]
    matched_rows: list[list[str]] = []
    for q_cells in quoted_lines:
        if _row_contains_cell_sequence(rows_raw[0], q_cells):
            continue
        # Match either an exact cell sequence OR all quoted cells appearing inside the SAME single row
        # (never spanning cells across two unrelated rows).
        hits = [r for r in body_rows if _row_contains_cell_sequence(r, q_cells)]
        if not hits and len(q_cells) == 1:
            q0 = q_cells[0]
            hits = [r for r in body_rows if any(q0 == _normalized(c) or (len(q0) >= 4 and q0 in _normalized(c)) for c in r)]
        if not hits:
            return False, ["table_quote_mismatch"], None
        for h in hits:
            if h not in matched_rows:
                matched_rows.append(h)

    if not matched_rows:
        matched_rows = body_rows

    # Verify numeric claims against each single matched row (never pool unrelated rows together).
    matched_text = "\n".join("\t".join(r) for r in [*headers, *matched_rows])
    if len(matched_rows) > 1:
        single_row_ok = any(
            supplies_quantities(claim, "\n".join("\t".join(r) for r in [*headers, row]), table_quantities([row], headers))
            and matches_table_coordinates(claim, [row], headers)
            for row in matched_rows
        )
        if not single_row_ok and not matches_table_coordinates(claim, matched_rows, headers):
            return False, ["table_coordinate_mismatch"], None
        if not single_row_ok:
            return False, ["quantity_or_unit_mismatch"], None
    else:
        t_vals = table_quantities(matched_rows, headers)
        if not supplies_quantities(claim, matched_text, t_vals):
            return False, ["quantity_or_unit_mismatch"], None
        if not matches_table_coordinates(claim, matched_rows, headers):
            return False, ["table_coordinate_mismatch"], None
    if has_threshold_polarity_mismatch(claim, matched_text):
        return False, ["threshold_polarity_mismatch"], None
    if has_negation_mismatch(claim, matched_text):
        return False, ["polarity_mismatch"], None

    return True, [], matched_text


def missing_qualifiers(claim: str, source_quote: str) -> list[str]:
    """Find material qualifiers from the source quote that the claim dropped."""
    reasons: list[str] = []
    claim_norm = _normalized(claim).lower()
    quote_norm = _normalized(source_quote).lower()

    # Comparator dropped or altered
    quote_comps = {_normalized(m.group(1)).lower() for m in _COMPARATOR_RE.finditer(quote_norm)}
    claim_comps = {_normalized(m.group(1)).lower() for m in _COMPARATOR_RE.finditer(claim_norm)}
    if quote_comps and quote_comps != claim_comps:
        reasons.append("comparator_qualifier_mismatch")

    # Material clinical qualifiers present in source_quote must not be silently dropped
    for pat in _QUALIFIER_PATTERNS:
        q_hits = {_normalized(m.group(0)).lower() for m in pat.finditer(quote_norm)}
        if not q_hits:
            continue
        c_hits = {_normalized(m.group(0)).lower() for m in pat.finditer(claim_norm)}
        if not q_hits.issubset(c_hits):
            reasons.append("missing_qualifier")
            break

    return list(dict.fromkeys(reasons))
