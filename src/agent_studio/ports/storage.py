from typing import Protocol

from agent_studio.contracts.document import DocumentRef


class StoragePort(Protocol):
    """Tools read source documents and write artifacts only through this interface."""

    async def read_document(self, ref: DocumentRef) -> bytes: ...

    async def write_artifact(
        self, execution_id: str, name: str, data: bytes, content_type: str
    ) -> str:
        """Store an artifact under an agent-owned prefix and return its key."""
        ...
