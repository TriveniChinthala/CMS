"""Extract compact, human-readable style facts from a PDF.

pdfplumber's ``extract_words`` yields word tokens carrying ``fontname``, ``size``
and ``non_stroking_color``. Tokens are grouped into same-style line runs; the
output is a bounded list of fact strings for the formatting/brand-compliance
check, e.g.::

    heading (Helvetica-Bold 28.0pt, color #C41E3A): "GLUCERAN works fast"
    smallest text (6.5pt): "Report adverse events to ..."
    dominant body font: Helvetica 10.0pt
    font inventory: Courier, Helvetica, Helvetica-Bold

Best-effort by design: any failure returns an empty list and the agent
reports NEEDS_REVIEW rather than the review failing.
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Any

try:
    import pdfplumber
except ImportError:  # pragma: no cover - environment guard
    pdfplumber = None

log = logging.getLogger(__name__)

_MAX_HEADINGS = 8
_MAX_SMALLEST = 4
_MAX_TEXT_LEN = 120
_LINE_Y_TOLERANCE = 3.0


def extract_style_facts(pdf_path: str) -> list[str]:
    """Read ``pdf_path`` and return style-fact strings (empty on any failure)."""
    if pdfplumber is None:
        return []
    try:
        tokens: list[dict[str, Any]] = []
        with pdfplumber.open(pdf_path) as pdf:
            for page_number, page in enumerate(pdf.pages, start=1):
                # extract_words does the (well-tested) char->word segmentation, so
                # spacing is correct; extra_attrs make each word uniform in font,
                # size and color and carry those values through.
                for word in page.extract_words(
                    extra_attrs=["fontname", "size", "non_stroking_color"]
                ):
                    tokens.append({
                        "text": word.get("text"),
                        "size": word.get("size"),
                        "fontname": word.get("fontname"),
                        "non_stroking_color": word.get("non_stroking_color"),
                        "top": word.get("top"),
                        "x0": word.get("x0"),
                        "page_number": page_number,
                    })
        return facts_from_tokens(tokens)
    except Exception:  # noqa: BLE001 - style facts must never kill a review
        log.exception("Style-fact extraction failed for %s", pdf_path)
        return []


def _color_hex(value: Any) -> str:
    """Normalise a pdfplumber non_stroking_color to #RRGGBB (best effort)."""
    try:
        if isinstance(value, (tuple, list)):
            if len(value) == 3:
                r, g, b = (max(0.0, min(1.0, float(v))) for v in value)
            elif len(value) == 1:
                r = g = b = max(0.0, min(1.0, float(value[0])))
            else:
                return ""
        elif isinstance(value, (int, float)):
            r = g = b = max(0.0, min(1.0, float(value)))
        else:
            return ""
        return "#%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))
    except (TypeError, ValueError):
        return ""


def _runs_from_tokens(tokens: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group word tokens into same-style line runs (page, line band, font, size, color).

    Each token is a pre-segmented word (spacing already correct); tokens on the
    same line with the same font/size/color are joined with single spaces, in
    left-to-right order. The joined run text is what the UI highlights, so it must
    read like the document.
    """
    ordered_tokens = sorted(
        tokens,
        key=lambda t: (
            t.get("page_number") or 1,
            round(float(t.get("top") or 0) / _LINE_Y_TOLERANCE),
            float(t.get("x0") or 0),
        ),
    )
    runs: dict[tuple, dict[str, Any]] = {}
    for tok in ordered_tokens:
        text = str(tok.get("text") or "").strip()
        if not text:
            continue
        size = round(float(tok.get("size") or 0), 1)
        if size <= 0:
            continue
        font = str(tok.get("fontname") or "unknown")
        color = _color_hex(tok.get("non_stroking_color"))
        # ponytail: line-banding assumes horizontal text; vertical/rotated runs split per-token
        line_band = round(float(tok.get("top") or 0) / _LINE_Y_TOLERANCE)
        key = (tok.get("page_number") or 1, line_band, font, size, color)
        run = runs.setdefault(
            key,
            {"page": key[0], "font": font, "size": size, "color": color, "words": []},
        )
        run["words"].append(text)
    result: list[dict[str, Any]] = []
    for run in runs.values():
        run["text"] = " ".join(run["words"])
        result.append(run)
    result.sort(key=lambda r: (r["page"], -r["size"]))
    return [r for r in result if r["text"].strip()]


def facts_from_tokens(tokens: list[dict[str, Any]]) -> list[str]:
    """Pure core: word-token dicts -> bounded fact strings (see module docstring)."""
    runs = _runs_from_tokens(tokens)
    if not runs:
        return []

    sizes = Counter(round(r["size"], 1) for r in runs for _ in r["text"])
    body_size = sizes.most_common(1)[0][0]
    fonts = Counter(r["font"] for r in runs for _ in r["text"])
    body_font = fonts.most_common(1)[0][0]

    facts: list[str] = []
    headings = [r for r in runs if r["size"] > body_size * 1.3]
    for run in headings[:_MAX_HEADINGS]:
        color = f", color {run['color']}" if run["color"] else ""
        facts.append(
            f"heading ({run['font']} {run['size']}pt{color}, page {run['page']}): "
            f"\"{run['text'].strip()[:_MAX_TEXT_LEN]}\""
        )
    smallest = sorted(runs, key=lambda r: r["size"])[:_MAX_SMALLEST]
    for run in smallest:
        facts.append(
            f"smallest text ({run['size']}pt, {run['font']}, page {run['page']}): "
            f"\"{run['text'].strip()[:_MAX_TEXT_LEN]}\""
        )
    facts.append(f"dominant body font: {body_font} {body_size}pt")
    facts.append("font inventory: " + ", ".join(sorted({r['font'] for r in runs})))
    return facts
