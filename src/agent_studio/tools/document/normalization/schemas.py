"""Contract for tool `document.normalize`."""

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import ExtractedDocument, NormalizedDocument


class NormalizeInput(ContractModel):
    document: ExtractedDocument


class NormalizeOutput(NormalizedDocument):
    pass
