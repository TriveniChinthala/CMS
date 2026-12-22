"""Contract for tool `output.validate` (deterministic checks, no LLM)."""

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import Claim
from agent_studio.contracts.document import NormalizedDocument
from agent_studio.contracts.evidence import EvidenceMappingResult
from agent_studio.contracts.section import Section
from agent_studio.contracts.validation import ValidationReport


class OutputValidateInput(ContractModel):
    source: NormalizedDocument
    sections: list[Section] | None = None
    claims: list[Claim] | None = None
    evidence: EvidenceMappingResult | None = None


class OutputValidateOutput(ValidationReport):
    pass
