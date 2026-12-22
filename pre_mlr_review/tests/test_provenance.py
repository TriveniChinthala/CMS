"""Tests for evidence provenance helpers (quote verification + version parse)."""

from __future__ import annotations

from mlr_backend.agents.provenance import match_quote_to_chunk, parse_version_token
from mlr_backend.rag.client import EvidenceChunk


def _chunks():
    return [
        EvidenceChunk(
            text=(
                "DERMACLAR (dermaclarib) is indicated for the treatment of "
                "moderate-to-severe plaque psoriasis in adults who are candidates "
                "for systemic therapy."
            ),
            doc_name="SRC_DERMACLAR_03_ApprovedLabel_2024.pdf",
            page=3,
            score=0.87,
            section_name="Indications and Usage",
        ),
        EvidenceChunk(
            text="The most common adverse reactions were nasopharyngitis and URI.",
            doc_name="SRC_DERMACLAR_01_ClinicalStudyReport.pdf",
            page=42,
            score=0.74,
        ),
    ]


def test_exact_quote_matches_its_chunk():
    chunk = match_quote_to_chunk(
        "indicated for the treatment of moderate-to-severe plaque psoriasis",
        _chunks(),
    )
    assert chunk is not None
    assert chunk.page == 3
    assert chunk.doc_name == "SRC_DERMACLAR_03_ApprovedLabel_2024.pdf"


def test_quote_matching_ignores_whitespace_and_case():
    chunk = match_quote_to_chunk(
        "  Indicated  for the\ntreatment of MODERATE-to-severe plaque psoriasis ",
        _chunks(),
    )
    assert chunk is not None and chunk.page == 3


def test_quote_matching_ignores_trademark_symbols():
    # The model quotes the label through the material's typography ("DERMACLAR®").
    chunk = match_quote_to_chunk(
        '"DERMACLAR® (dermaclarib) is indicated for the treatment of moderate-to-severe',
        _chunks(),
    )
    assert chunk is not None and chunk.page == 3


def test_quote_matching_ignores_terminal_punctuation_for_source_fragments():
    chunk = match_quote_to_chunk(
        "The most common adverse reactions were nasopharyngitis.", _chunks()
    )
    assert chunk is not None and chunk.page == 42


def test_paraphrased_quote_does_not_match():
    assert match_quote_to_chunk(
        "DERMACLAR is approved to treat serious plaque psoriasis", _chunks()
    ) is None
    assert match_quote_to_chunk("", _chunks()) is None
    assert match_quote_to_chunk("anything", []) is None


def test_best_scoring_chunk_wins_when_quote_appears_in_several():
    chunks = [
        EvidenceChunk(text="dose is 300 mg once daily", doc_name="a.pdf",
                      page=1, score=0.5),
        EvidenceChunk(text="The dose is 300 mg once daily for adults.",
                      doc_name="b.pdf", page=2, score=0.9),
    ]
    chunk = match_quote_to_chunk("dose is 300 mg once daily", chunks)
    assert chunk is not None and chunk.doc_name == "b.pdf"


def test_parse_version_token():
    assert parse_version_token("SRC_DERMACLAR_03_ApprovedLabel_2024.pdf") == "2024"
    assert parse_version_token("GLUCERAN_PI_v2.1.pdf") == "v2.1"
    assert parse_version_token("label_V3.pdf") == "V3"
    assert parse_version_token("SRC_NEUROVIA_02_Claims.pdf") is None
    assert parse_version_token("") is None
