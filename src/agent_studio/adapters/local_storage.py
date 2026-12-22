"""Storage on the local disk, so tools can be developed and tested without AWS."""

import asyncio
from hashlib import sha256
from pathlib import Path

from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import StorageError


class LocalStorage:
    def __init__(self, root: Path) -> None:
        self.root = Path(root).resolve()

    def _safe(self, relative: str) -> Path:
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root):
            raise StorageError("Path escapes the storage root")
        return path

    async def read_document(self, ref: DocumentRef) -> bytes:
        return await asyncio.to_thread(self._read_document, ref)

    def _read_document(self, ref: DocumentRef) -> bytes:
        path = self._safe(ref.object_key)
        if not path.is_file():
            raise StorageError(f"Document not found: {ref.object_key}")
        data = path.read_bytes()
        if ref.sha256 is not None and sha256(data).hexdigest() != ref.sha256.lower():
            raise StorageError("Local document SHA-256 does not match its reference")
        return data

    async def write_artifact(
        self, execution_id: str, name: str, data: bytes, content_type: str
    ) -> str:
        key = f"artifacts/{execution_id}/{name}"
        path = self._safe(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread(path.write_bytes, data)
        return key
