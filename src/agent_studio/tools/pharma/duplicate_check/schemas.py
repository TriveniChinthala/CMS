from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import Claim


class DuplicateCheckInput(ContractModel):
    claims: list[Claim] = Field(description="Extracted claims from one source document")


class ClaimOccurrence(ContractModel):
    claim_id: str
    page_number: int = Field(ge=1)
    source_block_ids: list[str] = Field(min_length=1)
    source_quote: str


class DuplicateGroup(ContractModel):
    occurrences: list[ClaimOccurrence] = Field(min_length=2)


class DuplicateCheckOutput(ContractModel):
    groups: list[DuplicateGroup]
