from pathlib import Path

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import ToolInputError
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.section_extraction.schemas import SectionExtractInput

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/section_extraction.json"


@pytest.fixture
async def output_validate_input():
    parsed = SectionExtractInput.model_validate_json(FIXTURE.read_text(encoding="utf-8"))
    extracted = await execute_tool(
        build_registry(), "section.extract", "1.0.0", parsed.model_dump(), ToolContext("test")
    )
    return {
        "source": parsed.document.model_dump(),
        "sections": [section.model_dump() for section in extracted.sections],
    }


async def validate(payload):
    return await execute_tool(
        build_registry(), "output.validate", "1.0.0", payload, ToolContext("test")
    )


async def test_valid_sections_can_share_a_page_with_distinct_boundaries(output_validate_input):
    first, second = output_validate_input["sections"]
    assert first["page_end"] == second["page_start"] == 2

    report = await validate(output_validate_input)

    assert report.model_dump() == {"passed": True, "issues": []}


@pytest.mark.parametrize(
    ("changes", "codes"),
    [
        ({"page_end": 1}, {"section_page_range_mismatch"}),
        ({"page_end": 3}, {"invalid_section_page", "section_page_range_mismatch"}),
        ({"source_block_ids": []}, {"missing_source_blocks"}),
        ({"source_block_ids": ["missing"]}, {"unknown_source_block"}),
        ({"source_block_ids": ["p1_drop", "p2_footer"]}, {"excluded_source_block"}),
        (
            {"source_block_ids": ["p1_indications", "p1_body", "p1_body", "p2_continued"]},
            {"duplicate_source_block"},
        ),
        ({"source_block_ids": ["p1_indications", "p2_continued"]}, {"section_source_gap"}),
        (
            {"source_block_ids": ["p1_body", "p1_indications", "p2_continued"]},
            {"source_block_order"},
        ),
    ],
)
async def test_reports_invalid_section_fields(output_validate_input, changes, codes):
    section = output_validate_input["sections"][0]
    section.update(changes)

    report = await validate(output_validate_input)

    assert not report.passed
    assert {issue.code for issue in report.issues} == codes
    assert all(issue.ref == section["section_id"] for issue in report.issues)


async def test_overlapping_sections_report_the_later_section(output_validate_input):
    first, second = output_validate_input["sections"]
    first["source_block_ids"].append(second["source_block_ids"][0])

    report = await validate(output_validate_input)

    assert not report.passed
    assert [(issue.code, issue.ref) for issue in report.issues] == [
        ("overlapping_sections", second["section_id"])
    ]


async def test_reversed_page_range_is_rejected_by_the_section_contract(output_validate_input):
    output_validate_input["sections"][0].update(page_start=2, page_end=1)
    with pytest.raises(ToolInputError, match="page_end before page_start"):
        await validate(output_validate_input)


async def test_no_extracted_sections_cannot_pass(output_validate_input):
    output_validate_input["sections"] = []
    report = await validate(output_validate_input)
    assert not report.passed
    assert [issue.code for issue in report.issues] == ["missing_sections"]


async def test_claim_mode_requires_an_evidence_result_list(output_validate_input):
    output_validate_input["claims"] = []
    report = await validate(output_validate_input)
    assert not report.passed
    assert [issue.code for issue in report.issues] == ["missing_evidence"]
