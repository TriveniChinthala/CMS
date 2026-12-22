"""Canonical checksum for the authoritative inline result payload."""

from hashlib import sha256
from typing import Any

RESULT_CHECKSUM_ALGORITHM = "jcs-rfc8785-sha256-v1"
_MAX_SAFE_INTEGER = (1 << 53) - 1


def canonical_result_bytes(payload: Any) -> bytes:
    """Match the CMS's ECMAScript numbers and RFC 8785 UTF-8 serialization.

    JSONB can decode an integral binary64 value such as 1e21 as a Python
    integer. Preserve it when it is exactly representable, and reject arbitrary
    precision integers that would silently change when CMS parses the payload.
    """
    import rfc8785

    return rfc8785.dumps(_binary64_json(payload))


def canonical_result_sha256(payload: Any) -> str:
    return sha256(canonical_result_bytes(payload)).hexdigest()


def _binary64_json(value: Any) -> Any:
    if type(value) is int and abs(value) > _MAX_SAFE_INTEGER:
        try:
            number = float(value)
        except OverflowError:
            raise ValueError("Result integer cannot be represented exactly in binary64") from None
        if number != value:
            raise ValueError("Result integer cannot be represented exactly in binary64")
        return number
    if isinstance(value, list):
        return [_binary64_json(item) for item in value]
    if isinstance(value, dict):
        return {key: _binary64_json(item) for key, item in value.items()}
    return value
