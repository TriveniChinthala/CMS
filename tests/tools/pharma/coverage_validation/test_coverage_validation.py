from pathlib import Path

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.section_extraction.schemas import SectionExtractInput

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/section_extraction.json"


@pytest.fixture
async def coverage_inputs():
    sample = SectionExtractInput.model_validate_json(FIXTURE.read_text(encoding="utf-8"))
    extraction = await execute_tool(
        build_registry(), "section.extract", "1.0.0", sample.model_dump(), ToolContext("test")
    )
    return {
        "extraction": extraction.model_dump(),
        "taxonomy": sample.taxonomy.model_dump(),
        "required_codes": [entry.code for entry in sample.taxonomy.entries],
    }


async def validate(inputs):
    return await execute_tool(
        build_registry(), "coverage.validate", "1.0.0", inputs, ToolContext("test")
    )


async def test_reports_required_pi_sections_in_configured_order(coverage_inputs):
    required = list(reversed(coverage_inputs["required_codes"]))
    coverage_inputs["required_codes"] = [*required, required[0]]

    result = await validate(coverage_inputs)

    assert result.passed
    assert result.covered_codes == required
    assert result.missing_codes == result.review_codes == result.issues == []


async def test_only_required_codes_count_and_missing_sections_are_reported(coverage_inputs):
    missing, present = coverage_inputs["required_codes"]
    coverage_inputs["extraction"]["sections"].pop(0)

    result = await validate(coverage_inputs)

    assert not result.passed
    assert result.covered_codes == [present]
    assert result.missing_codes == [missing]
    assert [(issue.code, issue.ref) for issue in result.issues] == [
        ("coverage_missing_section", missing)
    ]

    coverage_inputs["required_codes"] = [present]
    assert (await validate(coverage_inputs)).passed


@pytest.mark.parametrize("case", ["flagged", "repeated", "empty"])
async def test_sections_that_need_review_are_reported_separately(coverage_inputs, case):
    section = coverage_inputs["extraction"]["sections"][0]
    if case == "flagged":
        section["review_required"] = True
    elif case == "repeated":
        coverage_inputs["extraction"]["sections"].append(section.copy())
    else:
        section["content"] = " "

    result = await validate(coverage_inputs)

    assert not result.passed
    assert result.missing_codes == []
    assert result.review_codes == [section["taxonomy_code"]]
    assert [issue.code for issue in result.issues] == ["coverage_section_needs_review"]


@pytest.mark.parametrize(
    ("case", "issue_code"),
    [
        ("unknown", "coverage_unknown_code"),
        ("empty_policy", "coverage_no_required_codes"),
        ("taxonomy_version", "coverage_taxonomy_mismatch"),
    ],
)
async def test_invalid_coverage_policy_reports_failure(coverage_inputs, case, issue_code):
    if case == "unknown":
        coverage_inputs["required_codes"] = [coverage_inputs["required_codes"][0] + ".unknown"]
    elif case == "empty_policy":
        coverage_inputs["required_codes"] = []
    else:
        coverage_inputs["taxonomy"]["version"] += "-different"

    result = await validate(coverage_inputs)

    assert not result.passed
    assert result.covered_codes == result.missing_codes == result.review_codes == []
    assert [issue.code for issue in result.issues] == [issue_code]
