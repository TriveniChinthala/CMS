"""Tests for classification sanitization (engine-agnostic, deterministic)."""

from __future__ import annotations

from mlr_backend.classification.classifier import ClassificationResult
from mlr_backend.classification.groups import Group
from mlr_backend.classification.sanitize import sanitize_classification
from mlr_backend.core.enums import MaterialType
from mlr_backend.ingestion.pdf_extractor import ContentBlock


def _blocks():
    return [
        ContentBlock(id="b0", text="Understanding DERMACLAR", page=1),
        ContentBlock(
            id="b1",
            text=(
                "DERMACLAR reduced PASI-90 events; 73.8% of patients responded "
                "versus placebo (p<0.001)."
            ),
            page=1,
        ),
        ContentBlock(id="b2", text="DMC-US-0056-L1 2024", page=2),
    ]


def _result(groups) -> ClassificationResult:
    return ClassificationResult(material_type=MaterialType.DETAIL_AID, groups=groups)


def test_drops_bare_numbers_and_single_word_fragments():
    result = _result(
        {
            Group.STATISTICAL_DATA: [
                "73.8%",  # bare number - junk
                "73.8% of patients responded versus placebo (p<0.001)",
            ],
            Group.INDICATION_STATEMENT: ["Understanding"],  # heading fragment
        }
    )
    clean = sanitize_classification(result, _blocks())
    assert clean.groups[Group.STATISTICAL_DATA] == [
        "73.8% of patients responded versus placebo (p<0.001)"
    ]
    # Group left with no texts disappears entirely.
    assert Group.INDICATION_STATEMENT not in clean.groups


def test_drops_texts_not_found_verbatim_in_the_document():
    result = _result(
        {
            Group.EFFICACY_CLAIM: [
                "DERMACLAR reduced PASI-90 events",          # verbatim - kept
                "DERMACLAR is amazingly effective for all",  # hallucinated - dropped
            ]
        }
    )
    clean = sanitize_classification(result, _blocks())
    assert clean.groups[Group.EFFICACY_CLAIM] == ["DERMACLAR reduced PASI-90 events"]


def test_short_text_groups_keep_single_word_entries():
    result = _result(
        {
            Group.TRADEMARK_BRAND: ["DERMACLAR"],
            Group.FOOTER_METADATA: ["DMC-US-0056-L1"],
        }
    )
    clean = sanitize_classification(result, _blocks())
    assert clean.groups[Group.TRADEMARK_BRAND] == ["DERMACLAR"]
    assert clean.groups[Group.FOOTER_METADATA] == ["DMC-US-0056-L1"]


def test_trademark_kept_when_symbol_not_in_document_text():
    # The PDF text layer rendered the mark as plain text; the classifier emitted
    # it with a ® symbol. The verbatim guarantee must tolerate that difference.
    blocks = [ContentBlock(id="b0", text="NEUROVIA is indicated for adults", page=1)]
    result = _result({Group.TRADEMARK_BRAND: ["NEUROVIA®"]})
    clean = sanitize_classification(result, blocks)
    assert clean.groups[Group.TRADEMARK_BRAND] == ["NEUROVIA®"]


def test_trademark_kept_across_differing_symbol_encodings():
    # Document uses the ASCII "(R)" form; classifier used the ® glyph.
    blocks = [ContentBlock(id="b0", text="Ask about NEUROVIA(R) today", page=1)]
    result = _result({Group.TRADEMARK_BRAND: ["NEUROVIA®"]})
    clean = sanitize_classification(result, blocks)
    # Original (symbol-bearing) text is preserved; only the comparison is tolerant.
    assert clean.groups[Group.TRADEMARK_BRAND] == ["NEUROVIA®"]


def test_material_type_and_product_pass_through_unchanged():
    result = _result({Group.EFFICACY_CLAIM: ["DERMACLAR reduced PASI-90 events"]})
    result.product.brands = ["DERMACLAR"]
    clean = sanitize_classification(result, _blocks())
    assert clean.material_type is MaterialType.DETAIL_AID
    assert clean.product.brands == ["DERMACLAR"]
