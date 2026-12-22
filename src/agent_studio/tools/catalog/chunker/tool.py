"""Token-based document chunker preserving reading order, tables, pages, and sections."""

from __future__ import annotations

import asyncio
import re
from bisect import bisect_left, bisect_right
from dataclasses import dataclass

import tiktoken

from agent_studio.contracts.document import Block, BlockType, NormalizedDocument
from agent_studio.core.exceptions import ToolConfigError, ToolInputError
from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.chunker.models import (
    ChunkerConfig,
    ChunkerInput,
    ChunkerOutput,
    ChunkSegment,
    TextChunk,
)
from agent_studio.tools.context import ToolContext

_EXCLUDED_TYPES = {BlockType.HEADER, BlockType.FOOTER}
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")

CLAUDE_TOKEN_ESTIMATE_WARNING = (
    "Token counts are estimated with tiktoken (cl100k_base) and are approximate for Claude."
)


@dataclass(frozen=True)
class _SourceUnit:
    block_id: str
    page_number: int
    block_type: BlockType
    text: str
    section_id: str | None = None
    section_title: str | None = None
    table_rows: list[list[str]] | None = None


def _block_to_text(block: Block) -> str:
    text = block.text.strip()
    if block.table_rows:
        table_text = "\n".join("\t".join(cell for cell in row) for row in block.table_rows).strip()
        if not text:
            return table_text
        if table_text and "\t" not in text:
            return f"{text}\n{table_text}"
    return text


def _collect_units(
    data: ChunkerInput, config: ChunkerConfig
) -> tuple[str | None, list[_SourceUnit]]:
    units: list[_SourceUnit] = []
    doc_id = data.document_id

    if data.document is not None:
        doc: NormalizedDocument = data.document
        doc_id = doc_id or doc.document_id
        by_id = {b.block_id: b for p in doc.pages for b in p.blocks}
        ordered_ids = doc.reading_order or [b.block_id for p in doc.pages for b in p.blocks]
        for bid in ordered_ids:
            block = by_id.get(bid)
            if block is None:
                continue
            if not config.include_headers_footers and block.type in _EXCLUDED_TYPES:
                continue
            text = _block_to_text(block)
            if not text:
                continue
            units.append(
                _SourceUnit(
                    block_id=block.block_id,
                    page_number=block.page_number,
                    block_type=block.type,
                    text=text,
                    table_rows=block.table_rows,
                )
            )
    elif data.sections is not None:
        for sec in data.sections:
            text = sec.content.strip()
            if not text:
                continue
            bid = sec.source_block_ids[0] if sec.source_block_ids else sec.section_id
            units.append(
                _SourceUnit(
                    block_id=bid,
                    page_number=sec.page_start,
                    block_type=BlockType.PARAGRAPH,
                    text=text,
                    section_id=sec.section_id,
                    section_title=sec.title,
                )
            )
    elif data.blocks is not None:
        for block in data.blocks:
            if not config.include_headers_footers and block.type in _EXCLUDED_TYPES:
                continue
            text = _block_to_text(block)
            if not text:
                continue
            units.append(
                _SourceUnit(
                    block_id=block.block_id,
                    page_number=block.page_number,
                    block_type=block.type,
                    text=text,
                    table_rows=block.table_rows,
                )
            )

    return doc_id, units


def _get_encoding(name: str) -> tiktoken.Encoding:
    try:
        return tiktoken.get_encoding(name)
    except ValueError as exc:
        raise ToolConfigError(f"Unknown tiktoken encoding '{name}'") from exc


def _split_long_piece(
    text: str, enc: tiktoken.Encoding, max_tokens: int, overlap: int
) -> list[str]:
    """Split an oversized unit across paragraph -> line -> sentence -> token boundaries."""
    if len(enc.encode_ordinary(text)) <= max_tokens:
        return [text]

    # Try paragraph splits, then line splits, then sentence splits.
    for splitter in (
        lambda s: [p.strip() for p in s.split("\n\n") if p.strip()],
        lambda s: [p.strip() for p in s.splitlines() if p.strip()],
        lambda s: [p.strip() for p in _SENTENCE_SPLIT_RE.split(s) if p.strip()],
    ):
        parts = splitter(text)
        if len(parts) > 1:
            grouped: list[str] = []
            buf: list[str] = []
            for part in parts:
                if len(enc.encode_ordinary(part)) > max_tokens:
                    if buf:
                        grouped.append(" ".join(buf))
                        buf = []
                    grouped.extend(_split_long_piece(part, enc, max_tokens, overlap))
                    continue
                candidate = " ".join([*buf, part])
                if buf and len(enc.encode_ordinary(candidate)) > max_tokens:
                    grouped.append(" ".join(buf))
                    # Carry trailing whole sub-parts within overlap budget
                    tail: list[str] = []
                    if overlap > 0:
                        for prev in reversed(buf):
                            trial = " ".join([prev, *tail])
                            if len(enc.encode_ordinary(trial)) <= overlap:
                                tail.insert(0, prev)
                            else:
                                break
                    buf = [*tail, part]
                else:
                    buf.append(part)
            if buf:
                grouped.append(" ".join(buf))
            return grouped

    # A token can contain only part of a Unicode character. Cut at complete characters.
    tokens = enc.encode_ordinary(text)
    source_bytes = text.encode("utf-8")
    cursor = 0
    boundaries = [0]
    for index, token in enumerate(enc.decode_tokens_bytes(tokens), start=1):
        cursor += len(token)
        if cursor == len(source_bytes) or source_bytes[cursor] & 0xC0 != 0x80:
            boundaries.append(index)
    slices: list[str] = []
    start = 0
    while start < len(tokens):
        end = boundaries[bisect_right(boundaries, start + max_tokens) - 1]
        if end == start:
            raise ToolInputError("Chunk token budget has no complete Unicode boundary")
        piece = enc.decode(tokens[start:end], errors="strict").strip()
        if piece:
            slices.append(piece)
        if end == len(tokens):
            break
        start = boundaries[bisect_left(boundaries, max(start + 1, end - overlap))]
    return slices


def chunk_content(config: ChunkerConfig, data: ChunkerInput) -> ChunkerOutput:
    """Core synchronous chunking engine."""
    enc = _get_encoding(config.encoding_name)
    doc_id, units = _collect_units(data, config)

    warnings = [CLAUDE_TOKEN_ESTIMATE_WARNING]
    if not units:
        warnings.append("empty_input")
        return ChunkerOutput(
            document_id=doc_id,
            chunks=[],
            total_chunks=0,
            total_tokens_estimated=0,
            source_blocks_count=0,
            covered_block_ids=[],
            warnings=warnings,
        )

    # Expand any oversized unit into token-safe sub-units preserving exact metadata.
    expanded: list[_SourceUnit] = []
    for unit in units:
        unit_tokens = len(enc.encode_ordinary(unit.text))
        if unit_tokens <= config.max_tokens:
            expanded.append(unit)
        else:
            for piece in _split_long_piece(
                unit.text, enc, config.max_tokens, config.overlap_tokens
            ):
                expanded.append(
                    _SourceUnit(
                        block_id=unit.block_id,
                        page_number=unit.page_number,
                        block_type=unit.block_type,
                        text=piece,
                        section_id=unit.section_id,
                        section_title=unit.section_title,
                        table_rows=unit.table_rows,
                    )
                )

    chunks: list[TextChunk] = []
    current: list[_SourceUnit] = []

    def _flush(items: list[_SourceUnit]) -> None:
        if not items:
            return
        parts: list[str] = []
        segments: list[ChunkSegment] = []
        cursor = 0
        for idx, u in enumerate(items):
            if idx > 0:
                parts.append("\n\n")
                cursor += 2
            start = cursor
            parts.append(u.text)
            cursor += len(u.text)
            segments.append(
                ChunkSegment(
                    block_id=u.block_id,
                    page_number=u.page_number,
                    block_type=u.block_type,
                    section_id=u.section_id,
                    section_title=u.section_title,
                    text=u.text,
                    char_start=start,
                    char_end=cursor,
                    table_rows=u.table_rows,
                )
            )
        combined = "".join(parts)
        tok_count = len(enc.encode_ordinary(combined))
        pages = sorted({u.page_number for u in items})
        sec_ids = list(dict.fromkeys(u.section_id for u in items if u.section_id))
        sec_titles = list(dict.fromkeys(u.section_title for u in items if u.section_title))
        block_ids = list(dict.fromkeys(u.block_id for u in items))
        chunks.append(
            TextChunk(
                chunk_index=len(chunks) + 1,
                text=combined,
                token_count=tok_count,
                token_count_is_estimate=True,
                pages=pages,
                section_ids=sec_ids,
                section_titles=sec_titles,
                source_block_ids=block_ids,
                segments=segments,
            )
        )

    for unit in expanded:
        page_changed = bool(current) and unit.page_number != current[-1].page_number
        candidate_text = "\n\n".join([*(u.text for u in current), unit.text])
        if current and (
            (page_changed and (len(current) >= 4 or len(enc.encode_ordinary("\n\n".join(u.text for u in current))) >= 120))
            or len(enc.encode_ordinary(candidate_text)) > config.max_tokens
        ):
            _flush(current)
            if page_changed:
                # Start a clean page-scoped chunk so dense tables/charts on one page
                # are not diluted by fragments from an earlier page.
                current = [unit]
                continue
            # Build overlap tail from previous units that fit within overlap_tokens
            overlap_tail: list[_SourceUnit] = []
            if config.overlap_tokens > 0:
                for prev in reversed(current):
                    trial = "\n\n".join([prev.text, *(o.text for o in overlap_tail)])
                    trial_with_next = "\n\n".join([trial, unit.text])
                    if (
                        len(enc.encode_ordinary(trial)) <= config.overlap_tokens
                        and len(enc.encode_ordinary(trial_with_next)) <= config.max_tokens
                    ):
                        overlap_tail.insert(0, prev)
                    else:
                        break
            current = [*overlap_tail, unit]
        else:
            current.append(unit)

    _flush(current)

    covered = list(dict.fromkeys(bid for c in chunks for bid in c.source_block_ids))
    return ChunkerOutput(
        document_id=doc_id,
        chunks=chunks,
        total_chunks=len(chunks),
        total_tokens_estimated=sum(c.token_count for c in chunks),
        source_blocks_count=len(units),
        covered_block_ids=covered,
        warnings=warnings,
    )


class ChunkerTool(CatalogTool):
    """Token-based document chunker with full source provenance."""

    name = "chunker"
    version = "1.0.0"
    description = "Split normalized documents or PI sections into overlapping tiktoken chunks"
    input_model = ChunkerInput
    output_model = ChunkerOutput
    config_model = ChunkerConfig
    uses_llm = False

    async def run(
        self, config: ChunkerConfig, data: ChunkerInput, ctx: ToolContext
    ) -> ChunkerOutput:
        return await asyncio.to_thread(chunk_content, config, data)


class ChunkerV1_1Tool(ChunkerTool):
    """Chunker v1.1.0 with page-scoped chunk flushing for dense multi-page layouts."""

    version = "1.1.0"
