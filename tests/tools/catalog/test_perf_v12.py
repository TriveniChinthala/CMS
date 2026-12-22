"""Deterministic tests for claim_finder@1.2.0 bounded concurrency and evidence_evaluator@1.2.0 cache warm-up."""

from __future__ import annotations

import asyncio
import json

import pytest

from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page
from agent_studio.core.exceptions import RetryableError, ToolOutputError
from agent_studio.ports.llm import LLMRequest, LLMResponse
from agent_studio.tools.catalog.chunker.models import ChunkSegment, TextChunk
from agent_studio.tools.catalog.claim_finder.tool import (
    ClaimFinderTool,
    ClaimFinderV1_1Tool,
    ClaimFinderV1_2Tool,
)
from agent_studio.tools.catalog.evidence_evaluator.tool import (
    EvidenceEvaluatorTool,
    EvidenceEvaluatorV1_1Tool,
    EvidenceEvaluatorV1_2Tool,
)
from agent_studio.tools.context import ApprovedPiSectionRecord, ToolContext


def _ctx(llm=None) -> ToolContext:
    return ToolContext(job_id="j-perf", tenant_id=2, step_id="perf", llm=llm)


def _chunks(count: int) -> list[TextChunk]:
    out = []
    for i in range(count):
        bid = f"p{i+1}_b1"
        txt = f"ProductZ reduces score by {10 + i}% in adults."
        out.append(
            TextChunk(
                chunk_index=i + 1,
                text=txt,
                token_count=20,
                pages=[i + 1],
                source_block_ids=[bid],
                segments=[
                    ChunkSegment(
                        block_id=bid,
                        page_number=i + 1,
                        block_type=BlockType.PARAGRAPH,
                        text=txt,
                        char_start=0,
                        char_end=len(txt),
                    )
                ],
            )
        )
    return out


class _DelayedChunkLLM:
    def __init__(self, delays: dict[int, float], *, fail_once: int | None = None, fail_perm: int | None = None) -> None:
        self.delays = delays
        self.fail_once = fail_once
        self.fail_perm = fail_perm
        self.failed_once_done = False
        self.in_flight = 0
        self.max_in_flight = 0
        self.start_order: list[int] = []
        self.finish_order: list[int] = []

    async def generate(self, request: LLMRequest) -> LLMResponse:
        payload = json.loads(request.untrusted_data)
        idx = int(payload["chunk_index"])
        self.start_order.append(idx)
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            await asyncio.sleep(self.delays.get(idx, 0.01))
            if self.fail_perm == idx:
                raise ToolOutputError(f"Permanent failure on chunk {idx}")
            if self.fail_once == idx and not self.failed_once_done:
                self.failed_once_done = True
                raise RetryableError(f"Transient failure on chunk {idx}")
            self.finish_order.append(idx)
            seg = payload["excerpts"][0]
            return LLMResponse(
                text="{}",
                parsed={
                    "claims": [
                        {
                            "claim_text": seg["text"],
                            "claim_type": "efficacy",
                            "source_block_id": seg["source_block_id"],
                            "source_quote": seg["text"],
                        }
                    ]
                },
                input_tokens=100 + idx,
                output_tokens=20 + idx,
            )
        finally:
            self.in_flight -= 1


async def test_claim_finder_v12_bounds_concurrency_to_4_and_merges_deterministically():
    chunks = _chunks(6)
    # Reverse completion order so chunk 1 finishes LAST
    delays = {1: 0.08, 2: 0.06, 3: 0.04, 4: 0.02, 5: 0.01, 6: 0.01}
    llm_v11 = _DelayedChunkLLM({i: 0.001 for i in range(1, 7)})
    llm_v12 = _DelayedChunkLLM(delays)

    out_v11 = await ClaimFinderV1_1Tool().invoke(
        {}, {"document_id": "d-p", "chunks": [c.model_dump() for c in chunks]}, _ctx(llm_v11)
    )
    out_v12 = await ClaimFinderV1_2Tool().invoke(
        {}, {"document_id": "d-p", "chunks": [c.model_dump() for c in chunks]}, _ctx(llm_v12)
    )

    assert llm_v11.max_in_flight == 1  # historical 1.1.0 stays sequential
    assert 2 <= llm_v12.max_in_flight <= 4  # v1.2.0 concurrent, bounded at 4
    assert llm_v12.finish_order[0] != 1  # genuinely completed out of order
    # Output claims, IDs, pages, and token totals must match v1.1.0 EXACTLY
    assert [c.claim_id for c in out_v12.claims] == [c.claim_id for c in out_v11.claims]
    assert [c.page_number for c in out_v12.claims] == [1, 2, 3, 4, 5, 6]
    assert out_v12.input_tokens == out_v11.input_tokens
    assert out_v12.output_tokens == out_v11.output_tokens
    assert out_v12.chunks_processed == 6


async def test_claim_finder_v12_retries_transient_error_and_fails_loudly_on_permanent_error():
    chunks = _chunks(4)
    llm_retry = _DelayedChunkLLM({i: 0.01 for i in range(1, 5)}, fail_once=3)
    out = await ClaimFinderV1_2Tool().invoke(
        {"max_retries": 2, "retry_backoff_seconds": 0.0},
        {"document_id": "d-r", "chunks": [c.model_dump() for c in chunks]},
        _ctx(llm_retry),
    )
    assert out.chunks_processed == 4
    assert [c.page_number for c in out.claims] == [1, 2, 3, 4]

    llm_fail = _DelayedChunkLLM({i: 0.01 for i in range(1, 5)}, fail_perm=2)
    with pytest.raises(ToolOutputError, match="Permanent failure on chunk 2"):
        await ClaimFinderV1_2Tool().invoke(
            {"max_retries": 1, "retry_backoff_seconds": 0.0},
            {"document_id": "d-f", "chunks": [c.model_dump() for c in chunks]},
            _ctx(llm_fail),
        )


async def test_claim_finder_v12_propagates_cancellation_cleanly():
    chunks = _chunks(5)
    started = asyncio.Event()

    class _SlowCancelLLM:
        async def generate(self, request: LLMRequest) -> LLMResponse:
            started.set()
            await asyncio.sleep(10)
            return LLMResponse(text="{}", parsed={"claims": []})

    task = asyncio.create_task(
        ClaimFinderV1_2Tool().invoke(
            {}, {"document_id": "d-c", "chunks": [c.model_dump() for c in chunks]}, _ctx(_SlowCancelLLM())
        )
    )
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


async def test_claim_finder_v10_remains_sequential():
    llm = _DelayedChunkLLM({i: 0.01 for i in range(4)})
    out = await ClaimFinderTool().invoke(
        {}, {"document_id": "d-s", "chunks": [c.model_dump() for c in _chunks(4)]}, _ctx(llm)
    )
    assert llm.max_in_flight == 1
    assert out.chunks_processed == 4


class _CacheTrackingEvalLLM:
    def __init__(self, *, fail_first_once: bool = False, fail_claim_id: str | None = None) -> None:
        self.fail_first_once = fail_first_once
        self.fail_claim_id = fail_claim_id
        self.failed_once = False
        self.in_flight = 0
        self.max_in_flight = 0
        self.first_finished_before_second_started = False
        self.seen_order: list[str] = []
        self.cache_warmed = False
        self.cache_writes = 0
        self.cache_reads = 0

    async def generate(self, request: LLMRequest) -> LLMResponse:
        claim = json.loads(request.untrusted_data)["claim"]
        cid = claim["claim_id"]
        if len(self.seen_order) == 1 and self.in_flight == 0:
            self.first_finished_before_second_started = True
        self.seen_order.append(cid)
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        was_warm = self.cache_warmed
        try:
            await asyncio.sleep(0.02)
            if self.fail_claim_id == cid:
                raise ToolOutputError(f"Hard fail on {cid}")
            if self.fail_first_once and not self.failed_once:
                self.failed_once = True
                raise RetryableError("Transient error on warmup claim")
            if not was_warm:
                self.cache_writes += 1
            else:
                self.cache_reads += 1
            self.cache_warmed = True
            return LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {"pi_section_id": 44, "quote": "ProductZ is indicated for adults."}
                    ],
                    "qualifier_notes": [f"Evaluated {cid}"],
                },
                input_tokens=100,
                output_tokens=20,
            )
        finally:
            self.in_flight -= 1


def _eval_payload(count: int) -> dict:
    return {
        "claims": [
            {"claim_id": f"c{i}", "claim_text": f"ProductZ claim {i} for adults."}
            for i in range(count)
        ],
        "pi_sections": [
            ApprovedPiSectionRecord(
                pi_section_id=44,
                pi_document_id=6,
                section_code="4.1",
                section_name="Indications",
                pi_version="1.0",
                market_verified=True,
                content="ProductZ is indicated for adults.",
            ).model_dump()
        ],
    }


async def test_evidence_evaluator_v12_warms_cache_once_then_fans_out_at_6():
    llm_v11 = _CacheTrackingEvalLLM()
    llm_v12 = _CacheTrackingEvalLLM()
    payload = _eval_payload(10)

    out_v11 = await EvidenceEvaluatorV1_1Tool().invoke({}, payload, _ctx(llm_v11))
    out_v12 = await EvidenceEvaluatorV1_2Tool().invoke({}, payload, _ctx(llm_v12))

    # Historical v1.1.0 launches first wave immediately (multiple cold cache writes)
    assert llm_v11.first_finished_before_second_started is False
    assert llm_v11.cache_writes > 1
    # v1.2.0 finishes claim 0 BEFORE starting claim 1 (exactly 1 cold cache write), then caps at 6
    assert llm_v12.first_finished_before_second_started is True
    assert llm_v12.cache_writes == 1
    assert llm_v12.cache_reads == 9
    assert 2 <= llm_v12.max_in_flight <= 6
    # Identical outputs and deterministic ordering
    assert [r.claim_id for r in out_v12.results] == [f"c{i}" for i in range(10)]
    assert [r.support_status for r in out_v12.results] == [r.support_status for r in out_v11.results]


async def test_evidence_evaluator_v12_empty_single_retry_and_failure():
    # Empty claims
    out_empty = await EvidenceEvaluatorV1_2Tool().invoke({}, _eval_payload(0), _ctx(_CacheTrackingEvalLLM()))
    assert out_empty.results == []

    # Single claim
    llm_one = _CacheTrackingEvalLLM()
    out_one = await EvidenceEvaluatorV1_2Tool().invoke({}, _eval_payload(1), _ctx(llm_one))
    assert len(out_one.results) == 1
    assert llm_one.cache_writes == 1

    # Retry on warmup claim succeeds and still warms cache before fan-out
    llm_retry = _CacheTrackingEvalLLM(fail_first_once=True)
    out_retry = await EvidenceEvaluatorV1_2Tool().invoke(
        {"max_retries": 2, "retry_backoff_seconds": 0.0}, _eval_payload(5), _ctx(llm_retry)
    )
    assert len(out_retry.results) == 5
    assert llm_retry.cache_writes == 1
    assert llm_retry.cache_reads == 4

    # Hard failure on warmup aborts without launching remaining calls
    llm_fail = _CacheTrackingEvalLLM(fail_claim_id="c0")
    with pytest.raises(ToolOutputError, match="Hard fail on c0"):
        await EvidenceEvaluatorV1_2Tool().invoke({}, _eval_payload(5), _ctx(llm_fail))
    assert llm_fail.seen_order == ["c0"]

    # Historical v1.0.0 remains non-warmup
    llm_v10 = _CacheTrackingEvalLLM()
    await EvidenceEvaluatorTool().invoke({}, _eval_payload(4), _ctx(llm_v10))
    assert llm_v10.first_finished_before_second_started is False
