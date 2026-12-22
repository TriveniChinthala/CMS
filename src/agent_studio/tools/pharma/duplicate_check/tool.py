from collections import defaultdict
from unicodedata import normalize

from agent_studio.contracts.claim import Claim
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.duplicate_check.schemas import (
    ClaimOccurrence,
    DuplicateCheckInput,
    DuplicateCheckOutput,
    DuplicateGroup,
)


class DuplicateCheck(Tool):
    name = "duplicate.check"
    version = "1.0.0"
    description = "Flag repeated claim quotes across source locations"
    input_schema = DuplicateCheckInput
    output_schema = DuplicateCheckOutput

    async def execute(
        self, inputs: DuplicateCheckInput, context: ToolContext
    ) -> DuplicateCheckOutput:
        by_quote: dict[str, list[Claim]] = defaultdict(list)
        for claim in inputs.claims:
            key = " ".join(normalize("NFC", claim.source_quote).casefold().split())
            if key:
                by_quote[key].append(claim)

        groups = []
        for claims in by_quote.values():
            locations = {(claim.page_number, frozenset(claim.source_block_ids)) for claim in claims}
            if len(locations) < 2:
                continue
            groups.append(
                DuplicateGroup(
                    occurrences=[
                        ClaimOccurrence(
                            claim_id=claim.claim_id,
                            page_number=claim.page_number,
                            source_block_ids=claim.source_block_ids,
                            source_quote=claim.source_quote,
                        )
                        for claim in claims
                    ]
                )
            )
        return DuplicateCheckOutput(groups=groups)
