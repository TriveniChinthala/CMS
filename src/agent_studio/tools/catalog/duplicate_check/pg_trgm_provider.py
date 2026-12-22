"""PostgreSQL pg_trgm ScopedClaimsProvider for `duplicate_check`.

Queries `agent.v_claims` with explicit `SET LOCAL app.current_tenant_id` scoping
and PostgreSQL trigram `similarity(claim_text, %s)` prefiltering so candidate
pairs still undergo full CMS deterministic quantity/comparator/polarity guards.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from typing import Any

from agent_studio.tools.context import ExistingClaimRecord


class PgTrgmClaimsProvider:
    """ScopedClaimsProvider backed by PostgreSQL `pg_trgm` over `agent.v_claims`."""

    backend_name: str = "pg_trgm_plus_cms_guards"

    def __init__(
        self,
        connection_factory: Callable[[], Any],
        *,
        similarity_threshold: float = 0.35,
        limit_per_query: int = 25,
    ) -> None:
        self._connection_factory = connection_factory
        self._similarity_threshold = similarity_threshold
        self._limit_per_query = limit_per_query

    def _query_sync(
        self,
        *,
        tenant_id: int,
        brand_id: int | None,
        molecule_id: int | None,
        query_texts: Sequence[str],
    ) -> list[ExistingClaimRecord]:
        if not query_texts:
            return []
        conn = self._connection_factory()
        seen_ids: set[int | str] = set()
        records: list[ExistingClaimRecord] = []
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT set_config('app.current_tenant_id', %s, true)", (str(int(tenant_id)),)
                )
                for q_text in query_texts:
                    clean_q = q_text.strip()
                    if not clean_q:
                        continue
                    sql = """
                        SELECT
                            c.id,
                            c.claim_text,
                            c.claim_type,
                            c.approval_status,
                            c.tenant_id,
                            c.brand_id,
                            c.molecule_id,
                            similarity(c.claim_text, %s) AS sim_score
                        FROM agent.v_claims c
                        WHERE c.tenant_id = %s
                          AND (%s::integer IS NULL OR c.brand_id IS NULL OR c.brand_id = %s)
                          AND (%s::integer IS NULL OR c.molecule_id IS NULL OR c.molecule_id = %s)
                          AND (similarity(c.claim_text, %s) >= %s
                               OR LOWER(c.claim_text) = LOWER(%s))
                        ORDER BY
                            CASE c.approval_status
                                WHEN 'approved' THEN 0 WHEN 'under_review' THEN 1 ELSE 2 END,
                            sim_score DESC,
                            c.id ASC
                        LIMIT %s
                    """
                    params = (
                        clean_q,
                        int(tenant_id),
                        brand_id,
                        brand_id,
                        molecule_id,
                        molecule_id,
                        clean_q,
                        float(self._similarity_threshold),
                        clean_q,
                        int(self._limit_per_query),
                    )
                    cur.execute(sql, params)
                    for row in cur.fetchall():
                        cid = row[0]
                        if cid in seen_ids:
                            continue
                        seen_ids.add(cid)
                        records.append(
                            ExistingClaimRecord(
                                id=cid,
                                claim_text=row[1],
                                claim_type=row[2],
                                approval_status=row[3],
                                tenant_id=row[4],
                                brand_id=row[5],
                                molecule_id=row[6],
                                similarity_score=round(float(row[7]), 4)
                                if row[7] is not None
                                else None,
                            )
                        )
        finally:
            conn.close()
        return records

    async def list_claims(
        self,
        *,
        tenant_id: int,
        brand_id: int | None = None,
        molecule_id: int | None = None,
        query_texts: Sequence[str] | None = None,
    ) -> list[ExistingClaimRecord]:
        return await asyncio.to_thread(
            self._query_sync,
            tenant_id=tenant_id,
            brand_id=brand_id,
            molecule_id=molecule_id,
            query_texts=list(query_texts or []),
        )
