"""Evidence provenance helpers: quote verification and version extraction.

The audit-trail rule for findings is "exact quoted text from the source, no AI
paraphrasing". The model is *asked* to quote verbatim, but the guarantee is
made here: a quote only acquires provenance (document, page, section, score)
when it literally appears in one of the retrieved chunks. Provenance is then
copied from that chunk - never trusted from the model.
"""

from __future__ import annotations

import re
import unicodedata

from mlr_backend.rag.client import EvidenceChunk

# Version token in a source filename: v2 / v2.1 / V3, or a standalone year.
# Filenames separate tokens with _ - . and space; \b treats _ as a word char,
# so boundaries are spelled out explicitly.
_VERSION_RE = re.compile(r"(?:^|[ _\-.])([vV]\d+(?:\.\d+)*)(?=[ _\-.]|$)")
_YEAR_RE = re.compile(r"(?:^|[ _\-.])((?:19|20)\d{2})(?=[ _\-.]|$)")


_DASHES = re.compile(r"[‐-―−]")
_QUOTES = re.compile(r"[‘’‚‛“”„‟\"']")
# Trademark symbols are typography: material copy marks the brand, the source may not.
_MARKS = re.compile(r"[®™℠]")


def _norm(text: str) -> str:
    """Normalize typography only, so a verbatim quote matches its source.

    Unicode compatibility forms, dash and quote styles, trademark symbols,
    whitespace and case are unified - the words and their order are not, so a
    paraphrase never matches.
    """
    text = _MARKS.sub("", text)
    text = unicodedata.normalize("NFKC", text)
    text = _QUOTES.sub("", _DASHES.sub("-", text))
    return " ".join(text.split()).casefold()


def match_quote_to_chunk(
    quote: str, chunks: list[EvidenceChunk]
) -> EvidenceChunk | None:
    """Return the chunk that literally contains ``quote``, or ``None``.

    Matching is whitespace/case-insensitive but otherwise verbatim - a
    paraphrase never matches. Terminal sentence punctuation is ignored so a
    quoted source fragment remains verifiable when its chunk continues the
    sentence. When several chunks contain the quote the highest-scoring one
    wins (it is the strongest retrieval for the claim).
    """
    target = _norm(quote).rstrip(".?!")
    if not target:
        return None
    best: EvidenceChunk | None = None
    for chunk in chunks:
        if target in _norm(chunk.text):
            if best is None or chunk.score > best.score:
                best = chunk
    return best


def parse_version_token(filename: str) -> str | None:
    """Best-effort version/year token from a source-document filename.

    rag-builder stores no version metadata, so the filename is the carrier
    (e.g. ``..._2024.pdf``, ``..._v2.1.pdf``). Returns ``None`` when nothing
    version-like is present - the full filename is always shown alongside, so
    this is an extra convenience, not a guarantee.
    """
    if not filename:
        return None
    version = _VERSION_RE.search(filename)
    if version:
        return version.group(1)
    year = _YEAR_RE.search(filename)
    if year:
        return year.group(1)
    return None
