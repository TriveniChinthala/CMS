import json
from pathlib import Path

import pytest

from agent_studio.contracts.result_checksum import (
    RESULT_CHECKSUM_ALGORITHM,
    canonical_result_bytes,
    canonical_result_sha256,
)

pytest.importorskip("rfc8785")


def test_authoritative_result_checksum_is_utf8_and_uses_utf16_key_order():
    value = {"\ue000": 3, "\U0001f600": 2, "a": 1}
    assert canonical_result_bytes(value) == '{"a":1,"😀":2,"\ue000":3}'.encode()
    assert canonical_result_sha256(value) == (
        "8043baa23995777ba780997c1db8282dbe99a54db473636cd9ff149f37e4853e"
    )


def test_integral_jsonb_numbers_preserve_the_binary64_value():
    assert canonical_result_bytes([10**21, -(2**53), -0.0]) == b"[1e+21,-9007199254740992,0]"
    with pytest.raises(ValueError, match="represented exactly"):
        canonical_result_sha256(2**53 + 1)


@pytest.mark.parametrize("value", [float("inf"), float("nan"), "\ud800", {1: "not a JSON key"}])
def test_rejects_invalid_result_values(value):
    with pytest.raises(ValueError):
        canonical_result_sha256(value)


def test_matches_cms_shared_golden_vectors():
    fixture = (
        Path(__file__).resolve().parents[2]
        / "CMS/backend/integration-fixtures/shared-contracts/result-checksum-v1-vectors.json"
    )
    if not fixture.is_file():
        pytest.skip("Requires the sibling CMS codebase containing the shared golden vectors")
    spec = json.loads(fixture.read_bytes())
    assert spec["algorithm"] == RESULT_CHECKSUM_ALGORITHM
    for vector in spec["vectors"]:
        value = json.loads(vector["input_json"])
        assert canonical_result_bytes(value).hex() == vector["utf8_hex"], vector["name"]
        assert canonical_result_sha256(value) == vector["sha256"], vector["name"]
