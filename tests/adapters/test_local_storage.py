import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import StorageError


async def test_read_and_write(tmp_path):
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "a.pdf").write_bytes(b"%PDF")
    storage = LocalStorage(tmp_path)
    assert (
        await storage.read_document(DocumentRef(document_id="d", object_key="docs/a.pdf"))
        == b"%PDF"
    )
    key = await storage.write_artifact("exec1", "out.json", b"{}", "application/json")
    assert (tmp_path / key).read_bytes() == b"{}"


async def test_path_traversal_blocked(tmp_path):
    storage = LocalStorage(tmp_path / "root")
    with pytest.raises(StorageError):
        await storage.read_document(DocumentRef(document_id="d", object_key="../secret"))
    with pytest.raises(StorageError):
        await storage.read_document(DocumentRef(document_id="d", object_key="/etc/passwd"))
