"""Product-scoped retrieval: discover the product's source docs, then filter.

Source documents are not named after the product they cover (TRASTUBIO's files
are ``TRZ_...``), so scoping is content-based: each collection is probed with
the promoted product's brand/molecule names, and only documents whose returned
chunk text LITERALLY contains one of those names are allowed. That literal
check matters — hybrid search always returns the nearest chunks, even when no
document mentions the product at all.

``ProductScopedRagClient`` wraps the real client per review so every check
agent's retrieval is restricted to the allowed documents, without touching the
agent code. An empty allowed set yields zero evidence, which the agents
already surface as "no source document for this product".
"""

from __future__ import annotations

import logging

from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import EvidenceChunk, RagClient

log = logging.getLogger(__name__)

# None means "discovery failed for this collection - leave it unscoped" so a
# RAG hiccup degrades to today's behaviour instead of silently zeroing evidence.
AllowedDocs = dict[SourceDoc, set[str] | None]


async def discover_documents(
    rag: RagClient,
    names: list[str],
    *,
    probe_top_k: int = 10,
) -> AllowedDocs:
    """Find, per collection, the stored doc names that mention the product."""
    allowed: AllowedDocs = {}
    if not names:
        return allowed
    query = " ".join(names)
    lowered = [name.casefold() for name in names]
    for source_doc in SourceDoc:
        if source_doc == SourceDoc.NONE:
            continue
        try:
            pairs = await rag.probe(query, source_doc, top_k=probe_top_k)
        except Exception:
            log.exception(
                "Product-doc discovery failed for %s; leaving it unscoped.",
                source_doc.value,
            )
            allowed[source_doc] = None
            continue
        matched = {
            stored_name
            for stored_name, chunk_text in pairs
            if stored_name
            and any(name in chunk_text.casefold() for name in lowered)
        }
        allowed[source_doc] = matched
        log.info(
            "Product-doc discovery %s: %d candidate chunk(s) -> %d doc(s) %s",
            source_doc.value, len(pairs), len(matched), sorted(matched),
        )
    return allowed


class ProductScopedRagClient:
    """RagClient wrapper restricting retrieval to the product's documents.

    Implements the same interface agents use (``retrieve`` / ``health``); a
    collection whose discovery failed (``None``) falls through to unscoped
    retrieval, protected by the agents' product-match guardrail.
    """

    def __init__(self, inner: RagClient, allowed: AllowedDocs) -> None:
        self._inner = inner
        self._allowed = allowed

    async def retrieve(
        self,
        query: str,
        source_doc: SourceDoc,
        *,
        top_k: int | None = None,
    ) -> list[EvidenceChunk]:
        allowed = self._allowed.get(source_doc)
        if allowed is None:
            return await self._inner.retrieve(query, source_doc, top_k=top_k)
        return await self._inner.retrieve_scoped(
            query, source_doc, allowed, top_k=top_k
        )

    async def health(self) -> bool:
        return await self._inner.health()
