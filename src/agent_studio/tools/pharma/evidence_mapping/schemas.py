"""Contract for tool `evidence.map`.

Returns one result per input claim. Empty evidence with `insufficient_evidence`
is a valid answer; the tool must never force a match.
"""

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import Claim
from agent_studio.contracts.evidence import EvidenceMappingResult
from agent_studio.contracts.section import Section


class EvidenceMapInput(ContractModel):
    claims: list[Claim]
    sections: list[Section]


class EvidenceMapOutput(EvidenceMappingResult):
    pass
