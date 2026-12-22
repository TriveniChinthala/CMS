"""Contract for tool `claim.extract`."""

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import ClaimExtractionResult
from agent_studio.contracts.document import NormalizedDocument


class ClaimExtractInput(ContractModel):
    document: NormalizedDocument


class ClaimExtractOutput(ClaimExtractionResult):
    pass
