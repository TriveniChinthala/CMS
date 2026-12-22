"""Tamper-evident hash chain for the audit log.

Each row's hash covers the previous row's hash plus this row's immutable fields,
so any edit or deletion breaks the chain and ``verify_chain`` returns False.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any


def _canonical(payload: Any) -> str:
    """Stable JSON for hashing: sorted keys, no insignificant whitespace."""
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def row_hash(
    prev_hash: str, *, review_id: str, event_type: str, created_at: str, payload: Any
) -> str:
    """SHA-256 over (prev_hash, review_id, event_type, created_at, canonical payload)."""
    material = "\x1f".join(
        [prev_hash, review_id, event_type, created_at, _canonical(payload)]
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def verify_chain(rows: list[dict]) -> bool:
    """True if every row's stored ``row_hash`` matches a recompute and links to
    the previous row's hash. ``rows`` must be in insertion order."""
    prev = ""
    for r in rows:
        if r.get("prev_hash", "") != prev:
            return False
        expected = row_hash(
            prev,
            review_id=r["review_id"],
            event_type=r["event_type"],
            created_at=str(r["created_at"]),
            payload=r["payload"],
        )
        if r.get("row_hash") != expected:
            return False
        prev = expected
    return True
