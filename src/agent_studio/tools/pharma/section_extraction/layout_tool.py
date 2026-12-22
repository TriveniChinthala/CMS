import asyncio
from collections import Counter, defaultdict

from agent_studio.contracts.document import Block, BlockType, DocumentWarning
from agent_studio.contracts.section import Section
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.section_extraction.layout_splitter import (
    Line,
    TableAnchor,
    join_headings,
    split_document,
)
from agent_studio.tools.pharma.section_extraction.schemas import (
    SectionExtractLayoutConfig,
    SectionExtractLayoutInput,
    SectionExtractOutput,
)
from agent_studio.tools.pharma.section_extraction.tool import _block_text, _key, _section_id


def _extract_sections(
    inputs: SectionExtractLayoutInput, config: SectionExtractLayoutConfig
) -> SectionExtractOutput:
    document, layout, taxonomy = inputs.document, inputs.layout, inputs.taxonomy
    blocks = {block.block_id: block for page in document.pages for block in page.blocks}
    layout_ids = layout.lines_by_block.keys() | layout.columns_by_block.keys()
    if document.document_id != layout.document_id or layout_ids - blocks.keys():
        raise ToolInputError("PDF layout does not belong to the normalized document")

    positions = {block_id: index for index, block_id in enumerate(document.reading_order)}
    lines: list[Line] = []
    line_sources: list[tuple[str, int]] = []
    tables: list[Block] = []
    anchors: list[TableAnchor] = []
    for block_id in document.reading_order:
        block = blocks[block_id]
        column = layout.columns_by_block.get(block_id, 0)
        if block.type == BlockType.TABLE:
            anchors.append(TableAnchor(len(tables), len(lines), block.page_number, column))
            tables.append(block)
            continue
        layout_lines = layout.lines_by_block.get(block_id, [])
        if "\n".join(line.text for line in layout_lines) != block.text:
            raise ToolInputError(f"PDF layout text differs from normalized block {block_id}")
        for offset, line in enumerate(layout_lines):
            index = len(lines)
            lines.append(
                Line(
                    page=block.page_number,
                    text=line.text,
                    h=line.height,
                    y=line.y,
                    x=line.x,
                    column=column,
                    block=positions[block_id],
                    bold=line.bold,
                    source_index=index,
                    source_end=index,
                )
            )
            line_sources.append((block_id, offset))

    split = split_document(
        join_headings(lines, {anchor.before_line for anchor in anchors}),
        document.page_count,
        config.granularity,
        anchors,
        include_remaining=True,
    )
    codes = {_key(entry.code): entry for entry in taxonomy.entries}
    if len(codes) != len(taxonomy.entries):
        raise ToolInputError("Taxonomy codes must be distinct after heading normalization")
    labels: dict[str, set[str]] = defaultdict(set)
    for entry in taxonomy.entries:
        for label in (entry.title, *entry.aliases):
            if key := _key(label):
                labels[key].add(entry.code)

    sections: list[Section] = []
    assigned: set[str] = set()
    for _, section in split.sections:
        heading = section["heading_line_indices"]
        body = section["body_line_indices"]
        heading_block, heading_offset = line_sources[heading[0]]
        body_parts: dict[str, list[str]] = defaultdict(list)
        for index in body:
            body_parts[line_sources[index][0]].append(lines[index].text)
        for index in section["table_indices"]:
            table = tables[index]
            body_parts[table.block_id].append(_block_text(table))
        source_ids = sorted(
            {line_sources[index][0] for index in heading} | body_parts.keys(),
            key=positions.__getitem__,
        )
        assigned.update(source_ids)

        number = section["section_code"]
        title = section["source_title"]
        matching = labels.get(_key(title), set())
        entry = codes.get(_key(number)) if number else None
        if entry is not None and entry.code not in matching:
            entry = None
        if number is None and len(matching) == 1:
            entry = codes[_key(next(iter(matching)))]
        reasons = list(section["warnings"])
        if entry is None:
            reasons.append("Heading does not match a unique configured taxonomy section")
        passage = "\n\n".join(
            "\n".join(body_parts[block_id]) for block_id in source_ids if block_id in body_parts
        )
        source_pages = [blocks[block_id].page_number for block_id in source_ids]
        sections.append(
            Section(
                section_id=_section_id(document.document_id, heading_block, heading_offset),
                taxonomy_code=entry.code if entry else None,
                section_number=number,
                title=entry.title if entry else section["section_name"],
                content=passage,
                page_start=min(source_pages),
                page_end=max(source_pages),
                source_block_ids=source_ids,
                review_required=bool(reasons),
                review_reasons=reasons,
            )
        )

    counts = Counter(section.taxonomy_code for section in sections)
    for section in sections:
        if section.taxonomy_code is not None and counts[section.taxonomy_code] > 1:
            section.review_required = True
            section.review_reasons.append("Taxonomy section appears more than once")
    return SectionExtractOutput(
        document_id=document.document_id,
        taxonomy_id=taxonomy.taxonomy_id,
        taxonomy_version=taxonomy.version,
        sections=sections,
        unassigned_block_ids=[
            block_id for block_id in document.reading_order if block_id not in assigned
        ],
        warnings=[
            *document.warnings,
            *(DocumentWarning(code="pi_layout_note", message=note) for note in split.notes),
        ],
    )


class SectionExtractWithLayout(Tool):
    name = "section.extract"
    version = "2.0.0"
    description = "Extract PI sections using PDF layout with original source block IDs"
    input_schema = SectionExtractLayoutInput
    output_schema = SectionExtractOutput
    config_schema = SectionExtractLayoutConfig

    async def execute(
        self, inputs: SectionExtractLayoutInput, context: ToolContext
    ) -> SectionExtractOutput:
        config = SectionExtractLayoutConfig.model_validate(context.config)
        return await asyncio.to_thread(_extract_sections, inputs, config)
