import json
from pathlib import Path

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.cli import main
from agent_studio.contracts.document import Block, BlockType
from agent_studio.contracts.section import TaxonomyEntry
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.section_extraction.schemas import SectionExtractInput

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/section_extraction.json"


@pytest.fixture
def inputs():
    return SectionExtractInput.model_validate_json(FIXTURE.read_text(encoding="utf-8"))


async def extract(inputs):
    return await execute_tool(
        build_registry(), "section.extract", "1.0.0", inputs.model_dump(), ToolContext("test")
    )


async def test_section_boundaries_and_provenance_from_reading_order(inputs):
    result = await extract(inputs)
    indications, warnings = result.sections
    assert result.document_id == inputs.document.document_id
    assert result.taxonomy_id == inputs.taxonomy.taxonomy_id
    assert result.taxonomy_version == "1"
    assert result.unassigned_block_ids == ["p1_cover"]
    assert result.warnings == inputs.document.warnings
    assert (indications.title, indications.taxonomy_code, indications.section_number) == (
        "Therapeutic indications",
        "4.1",
        "4.1",
    )
    assert (indications.page_start, indications.page_end) == (1, 2)
    assert indications.source_block_ids == ["p1_indications", "p1_body", "p2_continued"]
    assert indications.content == "Synthetic text A.\n\nSynthetic continuation B."
    assert (warnings.taxonomy_code, warnings.section_number) == ("4.4", None)
    assert (warnings.page_start, warnings.page_end) == (2, 2)
    assert warnings.source_block_ids == ["p2_safety", "p2_table"]
    assert warnings.content == "Synthetic inline text.\n\nItem\tValue\nSample\tA"
    assert not indications.review_required and not warnings.review_required
    assert [section.section_id for section in result.sections] == [
        section.section_id for section in (await extract(inputs)).sections
    ]
    for section in result.sections:
        for block_id in section.source_block_ids:
            assert (
                section.page_start
                <= inputs.document.block(block_id).page_number
                <= section.page_end
            )


async def test_ambiguous_alias_requires_review_and_explicit_code_disambiguates(inputs):
    inputs.taxonomy.entries.append(
        TaxonomyEntry(code="4.8", title="Reactions", aliases=["Safety notes"])
    )
    alternative = Block(
        block_id="numbered",
        page_number=2,
        type=BlockType.HEADING,
        text="4.8 Safety notes\nSynthetic text C.",
    )
    inputs.document.pages[1].blocks.append(alternative)
    inputs.document.reading_order.append(alternative.block_id)

    _, ambiguous, numbered = (await extract(inputs)).sections
    assert ambiguous.source_block_ids == ["p2_safety", "p2_table"]
    assert ambiguous.taxonomy_code is None and ambiguous.review_required
    assert ambiguous.review_reasons == ["Heading matches multiple taxonomy entries"]
    assert numbered.taxonomy_code == "4.8" and not numbered.review_required
    assert numbered.content == "Synthetic text C."


async def test_reports_unassigned_text_when_no_heading_is_found(inputs):
    inputs.document.reading_order = ["p1_cover", "p1_body", "p2_continued", "p2_footer"]
    result = await extract(inputs)
    assert result.sections == []
    assert result.unassigned_block_ids == ["p1_cover", "p1_body", "p2_continued"]
    assert result.warnings[-1].code == "no_sections_found"


async def test_conflicting_number_and_label_start_a_separate_review_section(inputs):
    heading = inputs.document.block("p2_safety")
    heading.text = "4.4 Indications"
    result = await extract(inputs)
    indications, conflicting = result.sections
    assert indications.source_block_ids[-1] == "p2_continued"
    assert conflicting.section_number == "4.4"
    assert conflicting.taxonomy_code is None and conflicting.review_required
    assert conflicting.source_block_ids == ["p2_safety", "p2_table"]


def test_section_extract_is_runnable_from_the_cli(capsys):
    main(["run-tool", "section.extract@1.0.0", "--input", str(FIXTURE)])
    result = json.loads(capsys.readouterr().out)
    assert [section["taxonomy_code"] for section in result["sections"]] == ["4.1", "4.4"]
