import json
from pathlib import Path

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/harvest_validation.json"


@pytest.fixture
def harvest_claims():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))["input"]["claims"]


async def check(claims):
    return await execute_tool(
        build_registry(), "duplicate.check", "1.0.0", {"claims": claims}, ToolContext("test")
    )


async def test_existing_distinct_claims_and_empty_inputs_have_no_duplicates(harvest_claims):
    assert (await check(harvest_claims)).groups == []
    assert (await check([])).groups == []


@pytest.mark.parametrize("same_page", [False, True], ids=["different-pages", "different-blocks"])
async def test_repeated_quote_preserves_each_citation(harvest_claims, same_page):
    original, other = harvest_claims
    quote = "\n".join(original["source_quote"].upper().split())
    repeat = {**other, "source_quote": quote}
    if same_page:
        repeat["page_number"] = original["page_number"]
    claims = [original, repeat]

    result = await check(claims)

    assert len(result.groups) == 1
    assert [occurrence.model_dump() for occurrence in result.groups[0].occurrences] == [
        {
            field: claim[field]
            for field in ("claim_id", "page_number", "source_block_ids", "source_quote")
        }
        for claim in claims
    ]


async def test_same_source_location_is_not_counted_twice(harvest_claims):
    original, other = harvest_claims
    repeat = {**original, "claim_id": other["claim_id"]}

    assert (await check([original, repeat])).groups == []


@pytest.mark.parametrize("change", ["blank", "punctuation", "number"])
async def test_distinct_or_blank_quotes_do_not_match(harvest_claims, change):
    original, other = harvest_claims
    if change == "blank":
        original = {**original, "source_quote": " "}
        other = {**other, "source_quote": "\n"}
    elif change == "punctuation":
        other = {**other, "source_quote": original["source_quote"].rstrip(".")}
    else:
        original = {**original, "source_quote": original["source_quote"] + " 1"}
        other = {**other, "source_quote": original["source_quote"][:-1] + "2"}

    assert (await check([original, other])).groups == []
