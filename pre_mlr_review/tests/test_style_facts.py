"""Tests for PDF style-fact extraction (pure core, no real PDF).

The pure core works on word TOKENS (as produced by pdfplumber's extract_words):
each token is a whole word with font/size/color, so spacing between words is the
job of the run builder, not of char-gap heuristics.
"""

from __future__ import annotations

from mlr_backend.ingestion.style_facts import facts_from_tokens


def _tok(text, size, font="Helvetica", color=(0, 0, 0), top=100.0, x0=10.0, page=1):
    return {
        "text": text, "size": size, "fontname": font,
        "non_stroking_color": color, "top": top, "x0": x0,
        "page_number": page,
    }


def _line(words, size, x0=10.0, **kw):
    """A line of word tokens laid out left-to-right at increasing x0."""
    return [_tok(w, size, x0=x0 + i * 40, **kw) for i, w in enumerate(words)]


def test_facts_identify_heading_smallest_and_body():
    chars = (
        _line(["BIG", "HEADLINE"], size=28.0, font="Helvetica-Bold", color=(0.77, 0.12, 0.23), top=50.0)
        + _line(["body", "text", "that", "dominates", "the", "page", "by", "count"] * 3, size=10.0, top=200.0)
        + _line(["tiny", "safety", "print"], size=6.5, font="Helvetica", top=700.0)
    )

    facts = facts_from_tokens(chars)

    joined = "\n".join(facts)
    assert 'heading (Helvetica-Bold 28.0pt, color #C41F3B' in joined
    assert "smallest text (6.5pt" in joined
    assert "dominant body font: Helvetica 10.0pt" in joined
    assert "font inventory:" in joined


def test_facts_empty_input():
    assert facts_from_tokens([]) == []


def test_no_headings_when_sizes_uniform():
    chars = _line(["uniform", "text", "with", "no", "size", "variation"], size=10.0, top=100.0)

    facts = facts_from_tokens(chars)

    assert facts
    assert not any(f.startswith("heading") for f in facts)


def test_run_text_joins_words_with_spaces():
    # A multi-word heading plus enough body text so the heading stays a heading.
    chars = (
        _line(["TARGETED", "B-CELL", "DEPLETION"], size=24.0, font="Helvetica-Bold", top=50.0)
        + _line(["body", "copy", "that", "dominates", "by", "sheer", "volume"] * 3, size=10.0, top=300.0)
    )

    facts = facts_from_tokens(chars)

    heading = next(f for f in facts if f.startswith("heading"))
    assert 'TARGETED B-CELL DEPLETION' in heading  # words joined with single spaces
