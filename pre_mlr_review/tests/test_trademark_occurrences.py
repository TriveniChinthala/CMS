"""Tests for deterministic brand-occurrence capture (trademark backbone)."""

from __future__ import annotations

from mlr_backend.classification.product import ProductNames
from mlr_backend.classification.trademark_occurrences import brand_occurrences
from mlr_backend.ingestion.pdf_extractor import ContentBlock


def _blocks(*texts: str) -> list[ContentBlock]:
    return [ContentBlock(id=f"b{i}", text=t, page=1) for i, t in enumerate(texts)]


def test_window_keeps_brand_with_neighbours_marked_and_unmarked():
    blocks = _blocks(
        "NEUROVIA is a humanized anti-CD20 monoclonal antibody for adults",
        "Administer NEUROVIA® intravenously every six months as maintenance",
    )
    result = brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"]))
    assert len(result) == 2
    # First use is unmarked (the kind of thing the check must flag).
    assert "NEUROVIA" in result[0] and "®" not in result[0]
    assert "NEUROVIA®" in result[1]
    # Windowed, not the whole block.
    assert "for adults" not in result[0]
    assert "as maintenance" not in result[1]


def test_window_is_one_word_each_side():
    blocks = _blocks("one two three four five NEUROVIA six seven eight nine ten")
    [result] = brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"]))
    # One word of context on each side, verbatim, no ellipsis.
    assert result == "five NEUROVIA six"


def test_window_has_no_ellipsis_characters():
    blocks = _blocks("one two three four five NEUROVIA six seven eight nine ten")
    [result] = brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"]))
    assert "…" not in result


def test_short_block_keeps_one_word_each_side():
    blocks = _blocks("NEUROVIA is indicated for adults")
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"])) == [
        "NEUROVIA is"
    ]


def test_brand_name_with_symbol_still_matches_plain_occurrence():
    blocks = _blocks("NEUROVIA is indicated for adults")
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA®"])) == [
        "NEUROVIA is"
    ]


def test_adjacent_hits_merge_into_one_window():
    blocks = _blocks("Use NEUROVIA or NEUROVIA® consistently across the piece")
    [result] = brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"]))
    assert "NEUROVIA" in result and "NEUROVIA®" in result


def test_word_boundary_avoids_false_matches_inside_other_words():
    blocks = _blocks("The neuroviascular bundle was assessed")
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"])) == []


def test_brand_inside_a_url_is_not_an_occurrence():
    blocks = _blocks(
        "Full Prescribing Information at www.neurovia-hcp.com/pi NVA-US-0042 Page 1"
    )
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"])) == []


def test_sentence_final_brand_is_kept():
    blocks = _blocks("Before initiating NEUROVIA.")
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"])) == [
        "initiating NEUROVIA."
    ]


def test_deduplicates_repeated_windows():
    blocks = _blocks("Ask your doctor about NEUROVIA", "Ask your doctor about NEUROVIA")
    assert brand_occurrences(blocks, ProductNames(brands=["NEUROVIA"])) == [
        "about NEUROVIA"
    ]


def test_no_brands_returns_empty():
    blocks = _blocks("NEUROVIA is indicated for adults")
    assert brand_occurrences(blocks, ProductNames()) == []


def test_page_sized_block_yields_windows_not_the_whole_page():
    page = (
        "Mechanism of action NEUROVIA is a humanized monoclonal antibody. "
        "Binding triggers antibody-dependent cellular cytotoxicity and complement. "
        "Please see Important Safety Information and Boxed Warning within. "
        "Screen all patients before initiating NEUROVIA every cycle. "
        "Full Prescribing Information at www.example.com/pi Page 3."
    )
    result = brand_occurrences(_blocks(page), ProductNames(brands=["NEUROVIA"]))
    assert len(result) == 2
    assert all("NEUROVIA" in r and len(r) < 80 for r in result)
    # Distant, non-brand content (a sentence with no brand) did not come through.
    assert not any("cytotoxicity" in r for r in result)
