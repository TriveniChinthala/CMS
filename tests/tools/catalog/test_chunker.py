"""Standalone tests for `chunker` covering all required edge cases."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page
from agent_studio.contracts.section import Section
from agent_studio.core.exceptions import ToolConfigError
from agent_studio.tools.catalog.chunker.tool import ChunkerTool
from agent_studio.tools.context import ToolContext

FIXTURES = Path(__file__).parent / "fixtures" / "chunker"


def _ctx() -> ToolContext:
    return ToolContext(job_id="j1", tenant_id=1, step_id="chunk")


async def test_unbroken_unicode_and_reserved_token_spellings_remain_source_text():
    source = "🙂漢😊Ω" * 40 + "<|endoftext|>"
    result = await ChunkerTool().invoke(
        {"max_tokens": 16, "overlap_tokens": 0},
        {"blocks": [{"block_id": "source", "type": "paragraph", "page_number": 1, "text": source}]},
        _ctx(),
    )
    assert "".join(segment.text for chunk in result.chunks for segment in chunk.segments) == source
    assert all(
        chunk.source_block_ids == ["source"] and chunk.token_count <= 16 for chunk in result.chunks
    )


async def test_fixture_and_single_paragraph():
    sample = json.loads((FIXTURES / "sample_input.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected_output.json").read_text(encoding="utf-8"))
    out = await ChunkerTool().invoke(sample["config"], sample["data"], _ctx())
    assert out.document_id == expected["document_id"]
    assert out.total_chunks == expected["total_chunks"]
    assert out.source_blocks_count == expected["source_blocks_count"]
    assert out.covered_block_ids == expected["covered_block_ids"]
    assert out.chunks[0].token_count_is_estimate is True
    assert any("estimate" in w.lower() for w in out.warnings)


async def test_empty_input():
    doc = NormalizedDocument(document_id="empty", page_count=0, pages=[], reading_order=[])
    out = await ChunkerTool().invoke({}, {"document": doc.model_dump()}, _ctx())
    assert out.total_chunks == 0
    assert out.chunks == []
    assert "empty_input" in out.warnings


async def test_multiple_pages_and_complete_content_coverage():
    doc = NormalizedDocument(
        document_id="multi",
        page_count=3,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(
                        block_id="p1_b1",
                        type=BlockType.PARAGRAPH,
                        text="Alpha sentence one.",
                        page_number=1,
                    )
                ],
            ),
            Page(
                page_number=2,
                blocks=[
                    Block(
                        block_id="p2_b1",
                        type=BlockType.PARAGRAPH,
                        text="Beta sentence two.",
                        page_number=2,
                    )
                ],
            ),
            Page(
                page_number=3,
                blocks=[
                    Block(
                        block_id="p3_b1",
                        type=BlockType.PARAGRAPH,
                        text="Gamma sentence three.",
                        page_number=3,
                    )
                ],
            ),
        ],
        reading_order=["p1_b1", "p2_b1", "p3_b1"],
    )
    out = await ChunkerTool().invoke(
        {"max_tokens": 20, "overlap_tokens": 0}, {"document": doc.model_dump()}, _ctx()
    )
    assert out.covered_block_ids == ["p1_b1", "p2_b1", "p3_b1"]
    all_text = " ".join(c.text for c in out.chunks)
    for phrase in ("Alpha sentence one.", "Beta sentence two.", "Gamma sentence three."):
        assert phrase in all_text


async def test_oversized_paragraph_splits_without_dropping():
    sentences = [
        f"Clinical sentence number {i} shows 42% response in adults." for i in range(1, 35)
    ]
    big_para = " ".join(sentences)
    doc = NormalizedDocument(
        document_id="big",
        page_count=1,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(block_id="p1_b1", type=BlockType.PARAGRAPH, text=big_para, page_number=1)
                ],
            )
        ],
        reading_order=["p1_b1"],
    )
    out = await ChunkerTool().invoke(
        {"max_tokens": 60, "overlap_tokens": 15}, {"document": doc.model_dump()}, _ctx()
    )
    assert out.total_chunks > 2
    assert all(c.token_count <= 60 for c in out.chunks)
    joined = " ".join(c.text for c in out.chunks)
    assert "Clinical sentence number 1 " in joined
    assert "Clinical sentence number 34 " in joined


async def test_multiple_sections_and_overlapping_chunks():
    sections = [
        Section(
            section_id="s1",
            title="Indications",
            content="Indicated for adults aged 18 years and older. " * 6,
            page_start=1,
            page_end=1,
            source_block_ids=["p1_b1"],
        ),
        Section(
            section_id="s2",
            title="Dosage",
            content="Administer 10 mg once daily with water. " * 6,
            page_start=2,
            page_end=2,
            source_block_ids=["p2_b1"],
        ),
    ]
    out = await ChunkerTool().invoke(
        {"max_tokens": 60, "overlap_tokens": 20},
        {"document_id": "sec-doc", "sections": [s.model_dump() for s in sections]},
        _ctx(),
    )
    assert out.total_chunks >= 2
    assert "s1" in out.chunks[0].section_ids
    assert any("s2" in c.section_ids for c in out.chunks)


async def test_unicode_and_table_content():
    doc = NormalizedDocument(
        document_id="uni-tbl",
        page_count=1,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(
                        block_id="p1_b1",
                        type=BlockType.PARAGRAPH,
                        text="Dosage ≥ 50 μg at 2–8°C for naïve patients (β-blocker) — verified.",
                        page_number=1,
                    ),
                    Block(
                        block_id="p1_b2",
                        type=BlockType.TABLE,
                        text="",
                        page_number=1,
                        table_rows=[["Outcome", "Drug", "Placebo"], ["Response", "42%", "25%"]],
                    ),
                ],
            )
        ],
        reading_order=["p1_b1", "p1_b2"],
    )
    out = await ChunkerTool().invoke(
        {"max_tokens": 200, "overlap_tokens": 0}, {"document": doc.model_dump()}, _ctx()
    )
    combined = "\n".join(c.text for c in out.chunks)
    assert "μg" in combined
    assert "2–8°C" in combined
    assert "42%\t25%" in combined
    assert out.chunks[0].segments[1].table_rows == [
        ["Outcome", "Drug", "Placebo"],
        ["Response", "42%", "25%"],
    ]


async def test_invalid_chunk_size_and_overlap():
    doc = NormalizedDocument(document_id="d", page_count=0, pages=[], reading_order=[])
    with pytest.raises(ToolConfigError):
        await ChunkerTool().invoke(
            {"max_tokens": 0, "overlap_tokens": 0}, {"document": doc.model_dump()}, _ctx()
        )
    with pytest.raises(ToolConfigError):
        await ChunkerTool().invoke(
            {"max_tokens": 100, "overlap_tokens": 100}, {"document": doc.model_dump()}, _ctx()
        )
    with pytest.raises(ToolConfigError):
        await ChunkerTool().invoke(
            {"max_tokens": 100, "overlap_tokens": -1}, {"document": doc.model_dump()}, _ctx()
        )
