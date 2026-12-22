"""Thin async client over rag-builder's ``POST /v1/retrieve`` endpoint.

Retrieve-only: source documents (CSR, Label, Claims, Literature) are assumed to
be already ingested into the RAG. This client maps a :class:`SourceDoc` to the
right collection/filters, queries, and normalises results to ``EvidenceChunk``.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass

import httpx

from mlr_backend.core.retry import async_retry

from mlr_backend.core.enums import SourceDoc

log = logging.getLogger(__name__)

# rag-builder's /v1/retrieve caps the query ``text`` at 2048 chars; stay under it.
_MAX_QUERY_CHARS = 2000
# rag-builder's /v1/documents page size cap; the name map pages through it.
_DOC_PAGE = 500
# Re-read the document list on an unknown stored name at most this often.
_NAME_MAP_REFRESH_SECONDS = 60.0


@dataclass
class EvidenceChunk:
    """A retrieved source-document chunk used to ground a verdict."""

    text: str
    doc_name: str
    page: int | None
    score: float
    section_name: str = ""
    document_id: str | None = None
    repository_id: str | None = None
    chunk_id: str | None = None
    page_end: int | None = None
    citation_text: str = ""
    citation_anchor: dict | None = None
    line_range: str = ""


class RagError(RuntimeError):
    """Base class for failures where retrieval did not produce an answer."""


class RagAuthenticationError(RagError):
    """IKM authentication failed or an authenticated request was rejected."""


class RagUnavailableError(RagError):
    """IKM could not be reached or returned a server failure."""


class RagRetrievalTimeout(RagUnavailableError):
    """An IKM request exceeded its configured timeout."""


class RagResponseError(RagError):
    """IKM returned a successful but unusable response body."""


class RagClient:
    """Async HTTP client for semantic retrieval against rag-builder.

    ``transport`` is injectable so tests can drive the client offline via
    ``httpx.MockTransport`` without a running RAG service.
    """

    def __init__(
        self,
        base_url: str,
        default_collection: str,
        default_top_k: int,
        *,
        collections: dict[SourceDoc, str] | None = None,
        auth_user: str | None = None,
        auth_password: str | None = None,
        repository_id: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 60.0,
        max_retries: int = 0,
        retry_wait_seconds: float = 0.0,
        retry_backoff: float = 1.0,
        retry_max_wait: float = 0.0,
        max_concurrent: int = 10,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._default_collection = default_collection
        self._default_top_k = default_top_k
        self._collections = collections or {}
        self._auth_user = auth_user
        self._auth_password = auth_password
        self._repository_id = repository_id
        self._token: str | None = None
        self._token_expires_at: float = 0.0
        self._token_lock: asyncio.Lock | None = None
        self._transport = transport
        self._timeout = timeout
        self._max_retries = max_retries
        self._retry_wait_seconds = retry_wait_seconds
        self._retry_backoff = retry_backoff
        self._retry_max_wait = retry_max_wait
        self._max_concurrent = max_concurrent
        self._sem: asyncio.Semaphore | None = None
        # Cache of stored-name -> original filename; refreshed on unknown names.
        self._doc_names: dict[str, str] | None = None
        self._doc_names_at = 0.0

    def _retrieve_url(self) -> str:
        if "ikm-api" in self._base_url or "/api" in self._base_url:
            return "/api/v1/retrieve"
        return "/v1/retrieve"

    def _documents_url(self) -> str:
        if "ikm-api" in self._base_url or "/api" in self._base_url:
            return "/api/v1/documents"
        return "/v1/documents"

    async def _ensure_token(self, *, force_refresh: bool = False) -> str | None:
        if not self._auth_user or not self._auth_password:
            return None
        if self._token_lock is None:
            self._token_lock = asyncio.Lock()
        async with self._token_lock:
            now = time.monotonic()
            if not force_refresh and self._token and now < self._token_expires_at - 60:
                return self._token
            try:
                # Authentication has the same configurable timeout as retrieval;
                # it must not be capped at 15 seconds.
                async with httpx.AsyncClient(
                    base_url=self._base_url,
                    transport=self._transport,
                    timeout=self._timeout,
                ) as client:
                    resp = await client.post(
                        "/api/v1/auth/token",
                        json={"user_id": self._auth_user, "password": self._auth_password},
                    )
            except httpx.TimeoutException as exc:
                raise RagRetrievalTimeout("IKM authentication timed out") from exc
            except httpx.HTTPError as exc:
                raise RagUnavailableError("IKM authentication is unavailable") from exc
            if resp.status_code in (401, 403):
                raise RagAuthenticationError("IKM authentication was rejected")
            if resp.status_code >= 500:
                raise RagUnavailableError(f"IKM authentication returned HTTP {resp.status_code}")
            if resp.status_code != 200:
                raise RagAuthenticationError(f"IKM authentication returned HTTP {resp.status_code}")
            try:
                data = resp.json()
            except ValueError as exc:
                raise RagResponseError("IKM authentication returned invalid JSON") from exc
            token = data.get("access_token") if isinstance(data, dict) else None
            if not isinstance(token, str) or not token:
                raise RagResponseError("IKM authentication response omitted access_token")
            self._token = token
            try:
                expires_in = float(data.get("expires_in", 3600))
            except (TypeError, ValueError):
                expires_in = 3600.0
            self._token_expires_at = now + max(0.0, expires_in)
            return self._token

    def _client(self, token: str | None = None) -> httpx.AsyncClient:
        headers = {"ngrok-skip-browser-warning": "true"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return httpx.AsyncClient(
            base_url=self._base_url,
            transport=self._transport,
            timeout=self._timeout,
            headers=headers,
        )

    async def retrieve(
        self,
        query: str,
        source_doc: SourceDoc,
        *,
        top_k: int | None = None,
    ) -> list[EvidenceChunk]:
        """Retrieve evidence chunks for ``query`` scoped to ``source_doc``."""
        # Normalize query whitespace to improve cache hit rate and determinism
        # (eliminates trailing/leading spaces and inconsistent internal spacing)
        normalized_query = " ".join(query.split()).strip()
        
        collection, filters = self._collection_and_filters(source_doc)
        body = self._retrieve_body(normalized_query, collection, top_k, filters)
        log.debug(
            "RAG retrieve source=%s collection=%s top_k=%s",
            source_doc.value, collection, body["top_k"],
        )
        token = await self._ensure_token()
        try:
            async with self._client(token) as client:
                await self._document_name_map(client)
                items = await self._post_retrieve(client, body)
                name_map = await self._document_name_map(
                    client, needed={str(i.get("doc_name") or "") for i in items}
                )
        except RagAuthenticationError:
            # A token can be revoked before its advertised expiry. Refresh once.
            token = await self._ensure_token(force_refresh=True)
            async with self._client(token) as client:
                items = await self._post_retrieve(client, body)
                name_map = await self._document_name_map(client, needed={str(i.get("doc_name") or "") for i in items})
        chunks = [_to_chunk(item, name_map) for item in items]
        log.debug("RAG retrieve source=%s -> %d chunk(s)", source_doc.value, len(chunks))
        return chunks

    async def retrieve_scoped(
        self,
        query: str,
        source_doc: SourceDoc,
        allowed_docs: set[str],
        *,
        top_k: int | None = None,
    ) -> list[EvidenceChunk]:
        """Retrieve only from the given stored document names.

        rag-builder's retrieve filter is exact-equal on a single ``doc_name``,
        so one filtered call is made per allowed document and the results are
        merged by score. An empty ``allowed_docs`` returns no evidence — the
        caller has determined no source document covers this product.
        """
        if not allowed_docs:
            return []
        collection, filters = self._collection_and_filters(source_doc)
        limit = top_k if top_k is not None else self._default_top_k
        merged: list[EvidenceChunk] = []
        token = await self._ensure_token()
        async with self._client(token) as client:
            name_map = await self._document_name_map(client, needed=allowed_docs)
            
            async def _fetch_one_doc(stored_name: str) -> list[EvidenceChunk]:
                body = self._retrieve_body(
                    query, collection, limit, {**filters, "doc_name": stored_name}
                )
                items = await self._post_retrieve(client, body)
                return [_to_chunk(item, name_map) for item in items]
            
            results = await asyncio.gather(*(_fetch_one_doc(stored_name) for stored_name in sorted(allowed_docs)))
            for chunks in results:
                merged.extend(chunks)
        merged.sort(key=lambda chunk: chunk.score, reverse=True)
        log.debug(
            "RAG scoped retrieve source=%s docs=%d -> %d chunk(s)",
            source_doc.value, len(allowed_docs), len(merged),
        )
        return merged[:limit]

    async def probe(
        self,
        text: str,
        source_doc: SourceDoc,
        *,
        top_k: int = 10,
    ) -> list[tuple[str, str]]:
        """Probe a collection; return ``(stored_doc_name, chunk_text)`` pairs.

        Used for product-scoped document discovery: stored names (not resolved
        original filenames) are returned because they are what the retrieve
        filter matches on.
        """
        collection, filters = self._collection_and_filters(source_doc)
        body = self._retrieve_body(text, collection, top_k, filters)
        token = await self._ensure_token()
        async with self._client(token) as client:
            items = await self._post_retrieve(client, body)
        return [
            (str(item.get("doc_name", "")), str(item.get("text", "")))
            for item in items
        ]

    def _retrieve_body(
        self, query: str, collection: str, top_k: int | None, filters: dict
    ) -> dict:
        """Build the retrieve body (query truncated to the cap)."""
        text = query
        if len(query) > _MAX_QUERY_CHARS:
            log.debug(
                "RAG query truncated from %d to %d chars",
                len(query), _MAX_QUERY_CHARS,
            )
            truncated = query[:_MAX_QUERY_CHARS].rsplit(" ", 1)[0]
            text = truncated if truncated else query[:_MAX_QUERY_CHARS]
        req_filters = {"collection_name": collection, **filters} if filters else {"collection_name": collection}
        return {
            "query": text,
            "text": text,
            "search_mode": "hybrid",
            "top_k": top_k if top_k is not None else self._default_top_k,
            "filters": req_filters,
            **({"repository_id": self._repository_id} if self._repository_id else {}),
        }

    async def _post_retrieve(
        self, client: httpx.AsyncClient, body: dict
    ) -> list[dict]:
        if self._sem is None:
            self._sem = asyncio.Semaphore(self._max_concurrent)

        async def _do() -> list[dict]:
            url = self._retrieve_url()
            try:
                response = await client.post(url, json=body)
                if response.status_code == 404 and url != "/v1/retrieve":
                    response = await client.post("/v1/retrieve", json=body)
            except httpx.TimeoutException as exc:
                raise RagRetrievalTimeout("IKM retrieval timed out") from exc
            except httpx.HTTPError as exc:
                raise RagUnavailableError("IKM retrieval is unavailable") from exc
            if response.status_code in (401, 403):
                raise RagAuthenticationError("IKM retrieval was not authorized")
            if response.status_code >= 500:
                raise RagUnavailableError(f"IKM retrieval returned HTTP {response.status_code}")
            if response.status_code >= 400:
                raise RagResponseError(f"IKM retrieval returned HTTP {response.status_code}")
            try:
                data = response.json()
            except ValueError as exc:
                raise RagResponseError("IKM retrieval returned invalid JSON") from exc
            if not isinstance(data, dict):
                raise RagResponseError("IKM retrieval response was not an object")
            results = data.get("results") if "results" in data else data.get("chunks")
            if results is None:
                return []
            if not isinstance(results, list) or not all(isinstance(item, dict) for item in results):
                raise RagResponseError("IKM retrieval response contained invalid results")
            return results

        async with self._sem:
            return await async_retry(
                _do,
                retries=self._max_retries,
                wait_seconds=self._retry_wait_seconds,
                backoff=self._retry_backoff,
                max_wait=self._retry_max_wait,
                what="RAG retrieve",
                exclude_exceptions=(httpx.ReadTimeout,),
            )

    async def _document_name_map(
        self, client: httpx.AsyncClient, *, needed: set[str] | frozenset[str] = frozenset()
    ) -> dict[str, str]:
        """Return a stored-name -> original-filename map (cached, best-effort)."""
        if self._doc_names is not None:
            unknown = {n for n in needed if n} - self._doc_names.keys()
            if not unknown or time.monotonic() - self._doc_names_at < _NAME_MAP_REFRESH_SECONDS:
                return self._doc_names
        mapping: dict[str, str] = {}
        try:
            offset = 0
            url = self._documents_url()
            while True:
                params = {"limit": _DOC_PAGE, "offset": offset}
                if self._repository_id:
                    params["repository_id"] = self._repository_id
                response = await client.get(url, params=params)
                if response.status_code == 404 and url != "/v1/documents":
                    response = await client.get("/v1/documents", params=params)
                response.raise_for_status()
                data = response.json()
                docs = data.get("documents", data) if isinstance(data, dict) else data
                if not isinstance(docs, list):
                    break
                for doc in docs:
                    if isinstance(doc, dict):
                        stored = doc.get("document_name") or doc.get("document_id")
                        orig = doc.get("original_file_name") or doc.get("original_filename") or stored
                        if stored and orig:
                            mapping[str(stored)] = str(orig)
                if len(docs) < _DOC_PAGE:
                    break
                offset += _DOC_PAGE
        except (httpx.HTTPError, ValueError):
            mapping = dict(self._doc_names or {})
        self._doc_names = mapping
        self._doc_names_at = time.monotonic()
        return mapping

    async def health(self) -> bool:
        """Return True if the RAG service is reachable and ready."""
        try:
            token = await self._ensure_token()
            headers = {"ngrok-skip-browser-warning": "true"}
            if token:
                headers["Authorization"] = f"Bearer {token}"
            async with httpx.AsyncClient(
                base_url=self._base_url,
                transport=self._transport,
                timeout=8.0,
                headers=headers,
            ) as client:
                response = await client.get("/health")
                if response.status_code == 200:
                    return True
                resp_ready = await client.get("/ready")
                return resp_ready.status_code == 200
        except Exception:
            return False

    def _collection_and_filters(
        self, source_doc: SourceDoc
    ) -> tuple[str, dict]:
        """Map a source-doc type to a RAG collection name and filter dict.

        Each source-doc type is ingested into its own collection (e.g. CSRs in
        ``MlrCsr``, labels in ``MlrLabel``), so scoping is by collection name —
        which the rag-builder upload API supports. Unmapped types fall back to
        the default collection. No category filter is used.
        """
        collection = self._collections.get(source_doc, self._default_collection)
        return collection, {}


def _to_chunk(item: dict, name_map: dict[str, str] | None = None) -> EvidenceChunk:
    """Map a RAG chunk dict to an :class:`EvidenceChunk`.

    ``doc_name`` is resolved to the original filename via ``name_map`` when known.
    """
    metadata = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    anchor = item.get("citation_anchor") if isinstance(item.get("citation_anchor"), dict) else None
    page = item.get("page") or metadata.get("page")
    # IKM can put an internal UUID filename in doc_name. Prefer the human
    # filename returned in document_name or metadata when it is available.
    stored_name = str(item.get("doc_name") or item.get("document_name") or metadata.get("document_id") or "")
    preferred_name = item.get("document_name") or metadata.get("original_file_name") or metadata.get("original_filename")
    doc_name = str(preferred_name or (name_map or {}).get(stored_name, stored_name))
    text = str(item.get("text") or item.get("content") or item.get("chunk_text") or "")
    score_val = item.get("score") or item.get("similarity") or item.get("relevance") or 0.0
    return EvidenceChunk(
        text=text,
        doc_name=doc_name,
        page=page if isinstance(page, int) else None,
        score=float(score_val),
        section_name=str(item.get("section_name") or metadata.get("section_name") or ""),
        document_id=_string_or_none(item.get("document_id") or metadata.get("document_id") or (anchor or {}).get("document_id")),
        repository_id=_string_or_none(item.get("repository_id") or metadata.get("repository_id")),
        chunk_id=_string_or_none(item.get("chunk_id") or item.get("id") or metadata.get("chunk_id")),
        page_end=_int_or_none(item.get("page_end") or metadata.get("page_end")),
        citation_text=str(item.get("citation_text") or metadata.get("citation_text") or ""),
        citation_anchor=anchor,
        line_range=str(item.get("line_range") or metadata.get("line_range") or ""),
    )


def _string_or_none(value: object) -> str | None:
    return str(value) if value is not None and str(value) else None


def _int_or_none(value: object) -> int | None:
    return value if isinstance(value, int) else None
