import json
from collections.abc import Iterator
from dataclasses import dataclass
from importlib.resources import files
from uuid import NAMESPACE_URL, uuid5

from pydantic import Field, ValidationError

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import Claim, ClaimType
from agent_studio.contracts.document import Block, BlockType, DocumentWarning
from agent_studio.core.exceptions import ToolInputError, ToolOutputError
from agent_studio.ports.llm import LLMRequest
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.claim_extraction.schemas import ClaimExtractInput, ClaimExtractOutput

_EXCLUDED_TYPES = {BlockType.HEADER, BlockType.FOOTER}


class _Config(ContractModel):
    model_alias: str = Field(default="default-large", min_length=1)
    max_tokens: int = Field(default=2000, ge=1, le=8192)
    max_chunk_chars: int = Field(default=6000, ge=128, le=24_000)


class _Candidate(ContractModel):
    source_block_id: str = Field(min_length=1)
    source_quote: str = Field(min_length=1)
    claim_type: ClaimType


class _Candidates(ContractModel):
    claims: list[_Candidate]


@dataclass(frozen=True)
class _Excerpt:
    block: Block
    text: str


def _chunks(blocks: list[Block], limit: int) -> Iterator[list[_Excerpt]]:
    batch: list[_Excerpt] = []
    size = 0
    overlap = min(200, limit // 4)
    for block in blocks:
        for start in range(0, len(block.text), limit - overlap):
            end = min(start + limit, len(block.text))
            excerpt = block.text[start:end]
            if batch and (
                batch[0].block.page_number != block.page_number
                or size + len(excerpt) > limit
                or len(batch) == 32
            ):
                yield batch
                batch, size = [], 0
            batch.append(_Excerpt(block, excerpt))
            size += len(excerpt)
            if end == len(block.text):
                break
    if batch:
        yield batch


class ClaimExtract(Tool):
    name = "claim.extract"
    version = "1.0.0"
    description = "Extract candidate claims grounded in verbatim source text"
    input_schema = ClaimExtractInput
    output_schema = ClaimExtractOutput
    config_schema = _Config
    uses_llm = True

    async def execute(self, inputs: ClaimExtractInput, context: ToolContext) -> ClaimExtractOutput:
        try:
            config = _Config.model_validate(context.config)
        except ValidationError as exc:
            raise ToolInputError(f"Invalid claim.extract configuration: {exc}") from exc

        document = inputs.document
        warnings = list(document.warnings)
        by_id = {block.block_id: block for page in document.pages for block in page.blocks}
        source_blocks = [by_id[block_id] for block_id in document.reading_order]
        source_blocks = [
            block
            for block in source_blocks
            if block.type not in _EXCLUDED_TYPES and block.text.strip()
        ]
        if not source_blocks:
            warnings.append(
                DocumentWarning(code="no_claim_source_text", message="No source text to scan")
            )
            return ClaimExtractOutput(
                document_id=document.document_id, claims=[], warnings=warnings
            )

        llm = context.require_llm()
        instructions = files(__package__).joinpath("prompts", "v1.txt").read_text(encoding="utf-8")
        output_schema = _Candidates.model_json_schema()
        claims: dict[tuple[str, str], Claim] = {}
        for chunk in _chunks(source_blocks, config.max_chunk_chars):
            page_number = chunk[0].block.page_number
            response = await llm.generate(
                LLMRequest(
                    model_alias=config.model_alias,
                    instructions=instructions,
                    untrusted_data=json.dumps(
                        [{"source_block_id": e.block.block_id, "text": e.text} for e in chunk],
                        ensure_ascii=False,
                    ),
                    output_schema=output_schema,
                    max_tokens=config.max_tokens,
                )
            )
            try:
                candidates = (
                    _Candidates.model_validate(response.parsed)
                    if response.parsed is not None
                    else _Candidates.model_validate_json(response.text)
                )
            except ValidationError as exc:
                raise ToolOutputError(
                    f"Invalid claim model response for page {page_number}"
                ) from exc

            rejected = 0
            for candidate in candidates.claims:
                block_id, quote = candidate.source_block_id, candidate.source_quote
                if not quote.strip() or not any(
                    e.block.block_id == block_id and quote in e.text for e in chunk
                ):
                    rejected += 1
                    continue
                if (block_id, quote) not in claims:
                    claim_id = uuid5(
                        NAMESPACE_URL, json.dumps([document.document_id, block_id, quote])
                    )
                    claims[block_id, quote] = Claim(
                        claim_id=str(claim_id),
                        claim_text=quote,
                        claim_type=candidate.claim_type,
                        page_number=by_id[block_id].page_number,
                        source_block_ids=[block_id],
                        source_quote=quote,
                    )
            if rejected:
                warnings.append(
                    DocumentWarning(
                        code="invalid_claim_source",
                        message=f"Discarded {rejected} candidate(s) without a matching quote",
                        page_number=page_number,
                    )
                )

        positions = {block.block_id: index for index, block in enumerate(source_blocks)}
        ordered_claims = sorted(
            claims.values(),
            key=lambda claim: (
                positions[claim.source_block_ids[0]],
                by_id[claim.source_block_ids[0]].text.index(claim.source_quote),
            ),
        )
        return ClaimExtractOutput(
            document_id=document.document_id, claims=ordered_claims, warnings=warnings
        )
