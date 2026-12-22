import json
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass
from uuid import NAMESPACE_URL, uuid5

from agent_studio.contracts.document import Block, BlockType, DocumentWarning
from agent_studio.contracts.section import Section, TaxonomyEntry
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.section_extraction.schemas import (
    SectionExtractInput,
    SectionExtractOutput,
)

_NUMBERED_HEADING = re.compile(r"^(\d+(?:\.\d+)*)(?:[.)])?(?=\s|[:–—-]|$)[\s:–—-]*(.*)$")
_HEADING_TYPES = {BlockType.HEADING, BlockType.PARAGRAPH, BlockType.OTHER}
_IGNORED_TYPES = {BlockType.HEADER, BlockType.FOOTER}


def _key(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text)
    return " ".join(normalized.split()).rstrip(":").rstrip().casefold()


@dataclass(frozen=True)
class _Heading:
    block: Block
    title: str
    number: str | None
    code: str | None
    inline_content: str
    review_reason: str | None = None


def _parse_heading(
    block: Block, codes: dict[str, TaxonomyEntry], labels: dict[str, set[str]]
) -> _Heading | None:
    if block.type not in _HEADING_TYPES:
        return None

    first_line, _, inline_content = block.text.lstrip().partition("\n")
    first_line = first_line.strip()
    if not first_line:
        return None

    marked = block.type == BlockType.HEADING or block.heading_level is not None
    number, label = None, first_line
    numbered = _NUMBERED_HEADING.fullmatch(unicodedata.normalize("NFKC", first_line))
    if numbered:
        number, label = numbered.groups()
    elif _key(first_line) in codes:
        number, label = first_line.rstrip(":"), ""
    else:
        token, _, remainder = first_line.partition(" ")
        token = token.rstrip(".:)")
        if _key(token) in codes:
            number, label = token, remainder.lstrip(" :–—-")

    code_entry = codes.get(_key(number)) if number is not None else None
    label_codes = labels.get(_key(label), set())
    if not marked and not label_codes:
        return None
    if not marked and number is None and inline_content.strip():
        return None

    if code_entry is not None and (not label or code_entry.code in label_codes):
        return _Heading(block, code_entry.title, number, code_entry.code, inline_content)
    if number is None and len(label_codes) == 1:
        code = next(iter(label_codes))
        return _Heading(block, codes[_key(code)].title, None, code, inline_content)

    if len(label_codes) > 1:
        reason = "Heading matches multiple taxonomy entries"
    elif code_entry is not None or label_codes:
        reason = "Section number and heading do not match the same taxonomy entry"
    else:
        reason = "Heading does not match the configured taxonomy"
    return _Heading(block, label or first_line, number, None, inline_content, reason)


def _block_text(block: Block) -> str:
    if block.text.strip():
        return block.text
    return "\n".join("\t".join(row) for row in (block.table_rows or []))


def _section_id(document_id: str, heading_block_id: str, line_offset: int = 0) -> str:
    source = (
        [document_id, heading_block_id, line_offset]
        if line_offset
        else [document_id, heading_block_id]
    )
    return str(uuid5(NAMESPACE_URL, json.dumps(source)))


def _build_section(document_id: str, heading: _Heading, body: list[Block]) -> Section:
    text = [heading.inline_content, *(_block_text(block) for block in body)]
    content = "\n\n".join(part for part in text if part.strip())
    blocks = [heading.block, *body]
    reasons = [heading.review_reason] if heading.review_reason else []
    if not content:
        reasons.append("Section has no text content")
    return Section(
        section_id=_section_id(document_id, heading.block.block_id),
        taxonomy_code=heading.code,
        section_number=heading.number,
        title=heading.title,
        content=content,
        page_start=min(block.page_number for block in blocks),
        page_end=max(block.page_number for block in blocks),
        source_block_ids=[block.block_id for block in blocks],
        review_required=bool(reasons),
        review_reasons=reasons,
    )


class SectionExtract(Tool):
    name = "section.extract"
    version = "1.0.0"
    description = "Extract PI sections with page ranges and source block references"
    input_schema = SectionExtractInput
    output_schema = SectionExtractOutput

    async def execute(
        self, inputs: SectionExtractInput, context: ToolContext
    ) -> SectionExtractOutput:
        document, taxonomy = inputs.document, inputs.taxonomy
        blocks = {block.block_id: block for page in document.pages for block in page.blocks}
        codes = {_key(entry.code): entry for entry in taxonomy.entries}
        if len(codes) != len(taxonomy.entries):
            raise ToolInputError("Taxonomy codes must be distinct after heading normalization")
        labels: dict[str, set[str]] = defaultdict(set)
        for entry in taxonomy.entries:
            for label in (entry.title, *entry.aliases):
                key = _key(label)
                if key:
                    labels[key].add(entry.code)

        sections: list[Section] = []
        unassigned: list[str] = []
        heading: _Heading | None = None
        body: list[Block] = []
        for block_id in document.reading_order:
            block = blocks[block_id]
            if block.type in _IGNORED_TYPES:
                continue
            candidate = _parse_heading(block, codes, labels)
            if candidate is not None:
                if heading is not None:
                    sections.append(_build_section(document.document_id, heading, body))
                heading, body = candidate, []
            elif heading is not None:
                body.append(block)
            else:
                unassigned.append(block_id)
        if heading is not None:
            sections.append(_build_section(document.document_id, heading, body))

        counts = Counter(section.taxonomy_code for section in sections)
        for section in sections:
            if section.taxonomy_code is not None and counts[section.taxonomy_code] > 1:
                section.review_required = True
                section.review_reasons.append("Taxonomy section appears more than once")

        warnings = list(document.warnings)
        if not sections:
            warnings.append(
                DocumentWarning(code="no_sections_found", message="No section headings found")
            )
        return SectionExtractOutput(
            document_id=document.document_id,
            taxonomy_id=taxonomy.taxonomy_id,
            taxonomy_version=taxonomy.version,
            sections=sections,
            unassigned_block_ids=unassigned,
            warnings=warnings,
        )
