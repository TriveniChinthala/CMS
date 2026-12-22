"""SQLite-backed cache for classification results.

Reuses the existing ``db_path`` SQLite file (``mlr_reviews.db`` by default) so
no new infrastructure is required.

Cache key = SHA-256(
    sorted block texts            # deterministic regardless of extraction order
    + prompt_version              # invalidated when prompts change
    + llm_model                   # invalidated when the model changes
    + classification_seed         # invalidated when seed changes
)

The serialised :class:`ClassificationResult` is stored as JSON.  ``product``
is omitted from the cache key because it is derived from the same content.
``text_locations`` are **not** cached – they are always rebuilt from the live
blocks after a cache hit, so page/bbox information stays accurate.
"""

from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
from typing import TYPE_CHECKING

from mlr_backend.classification.groups import Group
from mlr_backend.classification.product import ProductNames
from mlr_backend.core.enums import MaterialType
from mlr_backend.ingestion.pdf_extractor import ContentBlock

if TYPE_CHECKING:
    from mlr_backend.classification.classifier import ClassificationResult

log = logging.getLogger(__name__)

_TABLE_DDL = """
CREATE TABLE IF NOT EXISTS classification_cache (
    cache_key   TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at  TEXT NOT NULL
)
"""


# ---------------------------------------------------------------------------
# Key computation
# ---------------------------------------------------------------------------

def _sorted_block_fingerprint(blocks: list[ContentBlock]) -> str:
    """Return a stable string that represents the document content.

    Blocks are sorted by (page, bbox, text) so the key is independent of the
    order in which the extractor yields them.
    """
    parts: list[str] = []
    for block in sorted(blocks, key=lambda b: (b.page or 0, str(b.bbox), b.text)):
        text = " ".join(block.text.split())
        if text:
            parts.append(text)
    return "\n".join(parts)


def compute_cache_key(
    blocks: list[ContentBlock],
    *,
    prompt_version: str,
    llm_model: str,
    classification_seed: int | None,
) -> str:
    """Return a hex SHA-256 that uniquely identifies this classification request."""
    fingerprint = _sorted_block_fingerprint(blocks)
    composite = "|".join([
        fingerprint,
        prompt_version,
        llm_model,
        str(classification_seed),
    ])
    return hashlib.sha256(composite.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Serialisation helpers
# ---------------------------------------------------------------------------

def _result_to_json(result: ClassificationResult) -> str:
    """Serialise a :class:`ClassificationResult` to JSON (no text_locations)."""
    payload = {
        "material_type": result.material_type.value if result.material_type else None,
        "product": {
            "brands": list(result.product.brands),
            "molecules": list(result.product.molecules),
        },
        "groups": {
            group.value: texts
            for group, texts in result.groups.items()
        },
    }
    return json.dumps(payload, ensure_ascii=False, sort_keys=True)


def _result_from_json(data: str) -> ClassificationResult:
    """Deserialise a cached JSON string back to a :class:`ClassificationResult`.

    ``text_locations`` is always left empty – the caller rebuilds it from the
    live blocks so page numbers / bounding boxes stay accurate.
    """
    # Import here to avoid a circular import at module level.
    from mlr_backend.classification.classifier import ClassificationResult  # noqa: PLC0415
    from mlr_backend.classification.classifier import _parse_group_value  # noqa: PLC0415

    payload = json.loads(data)

    raw_mt = payload.get("material_type")
    material_type: MaterialType | None = None
    if isinstance(raw_mt, str):
        by_value = {mt.value: mt for mt in MaterialType}
        material_type = by_value.get(raw_mt)

    raw_product = payload.get("product") or {}
    product = ProductNames(
        brands=set(raw_product.get("brands", [])),
        molecules=set(raw_product.get("molecules", [])),
    )

    groups: dict[Group, list[str]] = {}
    for key, texts in (payload.get("groups") or {}).items():
        group = _parse_group_value(key)
        if group is not None and isinstance(texts, list):
            groups[group] = [t for t in texts if isinstance(t, str)]

    return ClassificationResult(
        material_type=material_type,
        groups=groups,
        product=product,
        text_locations={},
    )


# ---------------------------------------------------------------------------
# Cache store
# ---------------------------------------------------------------------------

class ClassificationCache:
    """Thread-safe, SQLite-backed classification cache.

    A single instance is created at startup and reused across reviews.
    """

    def __init__(self, db_path: str) -> None:
        self._db_path = db_path
        self._init_table()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_table(self) -> None:
        """Ensure the cache table exists (idempotent)."""
        conn = self._connect()
        try:
            with conn:
                conn.execute(_TABLE_DDL)
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def get(self, cache_key: str) -> ClassificationResult | None:
        """Return the cached result, or ``None`` if not found / corrupt."""
        conn = self._connect()
        try:
            with conn:
                row = conn.execute(
                    "SELECT result_json FROM classification_cache WHERE cache_key = ?",
                    (cache_key,),
                ).fetchone()
            if row is None:
                return None
            result = _result_from_json(row["result_json"])
            log.info("Classification cache HIT (key=%.12s…)", cache_key)
            return result
        except Exception:  # noqa: BLE001
            log.warning("Classification cache read failed; will re-classify", exc_info=True)
            return None
        finally:
            conn.close()

    def put(self, cache_key: str, result: ClassificationResult) -> None:
        """Persist ``result`` under ``cache_key`` (insert or replace)."""
        from datetime import datetime, timezone  # noqa: PLC0415
        conn = self._connect()
        try:
            data = _result_to_json(result)
            now = datetime.now(timezone.utc).isoformat()
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO classification_cache "
                    "(cache_key, result_json, created_at) VALUES (?, ?, ?)",
                    (cache_key, data, now),
                )
            log.info("Classification cache STORED (key=%.12s…)", cache_key)
        except Exception:  # noqa: BLE001
            log.warning("Classification cache write failed; continuing without cache", exc_info=True)
        finally:
            conn.close()

