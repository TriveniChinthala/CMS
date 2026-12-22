"""Deterministic brand-occurrence capture for the trademark check.

The LLM classifier can miss brand/mark content (it is biased to treat brand
tokens as page furniture), which starves the trademark check. This module finds
every brand mention directly from the extracted document blocks, in reading
order, and returns a tight window around each one - the brand plus one word of
context on each side - so the check sees focused occurrences (with whatever
marking the document used) rather than whole sentences or pages. Merged into the
``TRADEMARK_BRAND`` group, it guarantees the trademark check can review marking
on first/prominent use without depending on the model's routing.
"""

from __future__ import annotations

import re

from mlr_backend.classification.product import ProductNames
from mlr_backend.ingestion.pdf_extractor import ContentBlock

# Trademark / registered / service-mark notation (glyph + ASCII forms). Stripped
# from a brand name so the stem matches regardless of how the mark is written.
_MARK_RE = re.compile(r"[™®℠]|\((?:r|tm|sm)\)", re.IGNORECASE)

# Words of context to keep on each side of a brand hit. Marking is a local
# property (is a R/TM attached?), so one word of context on each side is enough
# and keeps each occurrence short and easy to locate in the document.
_WORDS_AROUND = 1

# Safety valve so a brand mentioned dozens of times can't flood the check.
_MAX_OCCURRENCES = 30

_WORD_RE = re.compile(r"\S+")


def _brand_stem(name: str) -> str:
    """A brand name with any trailing/embedded trademark mark removed."""
    return _MARK_RE.sub("", name).strip()


def _word_index_at(words: list[re.Match[str]], pos: int) -> int | None:
    """Index of the word span containing character offset ``pos`` (or ``None``)."""
    for i, word in enumerate(words):
        if word.start() <= pos < word.end():
            return i
    return None


def _hit_indices(
    text: str, words: list[re.Match[str]], patterns: list[re.Pattern[str]]
) -> set[int]:
    """Word indices in ``words`` matched by any brand ``pattern``."""
    indices: set[int] = set()
    for pattern in patterns:
        for match in pattern.finditer(text):
            i = _word_index_at(words, match.start())
            if i is not None:
                indices.add(i)
    return indices


def _merge_windows(hit_indices: set[int], n_words: int) -> list[tuple[int, int]]:
    """Merge 1-word-context windows around each hit into ``(lo, hi)`` ranges."""
    ranges: list[tuple[int, int]] = []
    for i in sorted(hit_indices):
        lo = max(0, i - _WORDS_AROUND)
        hi = min(n_words, i + 1 + _WORDS_AROUND)
        if ranges and lo <= ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(ranges[-1][1], hi))
        else:
            ranges.append((lo, hi))
    return ranges


def _block_windows(text: str, patterns: list[re.Pattern[str]]) -> list[str]:
    """Return a 1-word-context window around each brand hit in ``text``.

    Adjacent hits whose windows overlap are merged into one snippet. The snippet
    is a verbatim run of words from the document (no ellipsis or other added
    characters), so it can be located and highlighted in the rendered document.
    """
    words = list(_WORD_RE.finditer(text))
    hits = _hit_indices(text, words, patterns) if words else set()
    if not hits:
        return []
    ranges = _merge_windows(hits, len(words))
    return [" ".join(word.group() for word in words[lo:hi]) for lo, hi in ranges]


def brand_occurrences(
    blocks: list[ContentBlock], product: ProductNames
) -> list[str]:
    """Windowed brand occurrences from the document, in reading order.

    Matching is case-insensitive and symbol-tolerant (so "NEUROVIA",
    "NEUROVIA®", and "NEUROVIA(R)" all match the same brand). It excludes the
    brand inside a URL or hyphenated token (e.g. "www.neurovia-hcp.com") - those
    are web addresses, not brand-marking uses - while keeping a sentence-final
    use ("initiating NEUROVIA."). De-duplicated, capped, order preserved.
    """
    stems = [stem for stem in (_brand_stem(b) for b in product.brands) if len(stem) >= 2]
    if not stems:
        return []
    # Standalone token only: not adjacent to word chars/hyphens (so not
    # "neuroviascular" or "neurovia-hcp") and not "brand.tld" (a domain).
    patterns = [
        re.compile(
            rf"(?<![\w./\-]){re.escape(stem)}(?![\w\-]|\.[A-Za-z])",
            re.IGNORECASE,
        )
        for stem in stems
    ]

    occurrences: list[str] = []
    seen: set[str] = set()
    for block in blocks:
        text = block.text.strip()
        if not text:
            continue
        for snippet in _block_windows(text, patterns):
            key = " ".join(snippet.split()).casefold()
            if key not in seen:
                seen.add(key)
                occurrences.append(snippet)
                if len(occurrences) >= _MAX_OCCURRENCES:
                    return occurrences
    return occurrences
