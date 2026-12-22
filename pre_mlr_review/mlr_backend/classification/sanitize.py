"""Deterministic cleanup of classification output (engine-agnostic).

The classifier prompt asks for complete, verbatim statements - this module
guarantees it, whichever engine produced the result:

* every text must literally appear in the uploaded document (whitespace/case
  tolerant) - hallucinated or rewritten texts are dropped;
* page-furniture fragments are dropped: bare numbers ("73.8%"), standalone
  heading words ("Understanding"), texts with no real words;
* single-word entries survive only in groups where they are meaningful
  (trademarks, citations, footer codes, copyright marks).
"""

from __future__ import annotations

import logging
import re

from mlr_backend.classification.classifier import ClassificationResult
from mlr_backend.classification.groups import Group
from mlr_backend.ingestion.pdf_extractor import ContentBlock

log = logging.getLogger(__name__)

# Groups where a very short text (a mark, a code, a reference) is the point.
_SHORT_TEXT_GROUPS = {
    Group.TRADEMARK_BRAND,
    Group.CITATION_REFERENCE,
    Group.FOOTER_METADATA,
    Group.COPYRIGHT_NOTICE,
}

_WORD_RE = re.compile(r"[A-Za-z]{3,}")

# Trademark / registered / service-mark notation, in both glyph and ASCII forms.
# Stripped before the verbatim comparison so a brand token is not dropped just
# because the PDF text layer and the classifier encoded the mark differently
# (e.g. "NEUROVIA(R)" in the document vs "NEUROVIA®" from the classifier).
_TRADEMARK_MARK_RE = re.compile(r"[™®℠]|\((?:r|tm|sm)\)", re.IGNORECASE)


def _norm(text: str) -> str:
    stripped = _TRADEMARK_MARK_RE.sub("", text)
    return " ".join(stripped.split()).casefold()


def sanitize_classification(
    result: ClassificationResult, blocks: list[ContentBlock]
) -> ClassificationResult:
    """Return ``result`` with unverifiable or junk texts removed."""
    block_norms = [_norm(block.text) for block in blocks if block.text.strip()]

    cleaned: dict[Group, list[str]] = {}
    dropped = 0
    for group, texts in result.groups.items():
        kept: list[str] = []
        for text in texts:
            if _keep(group, text, block_norms):
                kept.append(text)
            else:
                dropped += 1
                log.info(
                    "Classification sanitizer dropped %s text: %r",
                    group.value, text[:120],
                )
        if kept:
            cleaned[group] = kept

    if dropped:
        log.info("Classification sanitizer dropped %d text(s) in total", dropped)
    return ClassificationResult(
        material_type=result.material_type,
        groups=cleaned,
        product=result.product,
        text_locations=result.text_locations,
    )


def _keep(group: Group, text: str, block_norms: list[str]) -> bool:
    normed = _norm(text)
    if not normed:
        return False
    # Junk: no alphabetic word of 3+ letters (bare numbers, "73.8%", "p<0.001").
    if not _WORD_RE.search(text):
        return False
    # Heading/fragment: a single word is meaningless for claim-bearing groups.
    if len(normed.split()) == 1 and group not in _SHORT_TEXT_GROUPS:
        return False
    # Verbatim guarantee: the text must literally appear in the document.
    return any(normed in block_norm for block_norm in block_norms)
