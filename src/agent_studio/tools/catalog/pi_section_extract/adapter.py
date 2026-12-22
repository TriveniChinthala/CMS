"""Map PDF layout to the existing PI splitter and section output contract."""

from __future__ import annotations

from agent_studio.contracts.document import Block, BlockType, DocumentWarning, NormalizedDocument
from agent_studio.contracts.section import Section, SectionExtractionResult, SectionTaxonomy
from agent_studio.tools.catalog.pi_section_extract.models import (
    PiSectionExtractConfig,
    PiSectionExtractInput,
)
from agent_studio.tools.pharma.section_extraction.layout_splitter import (
    Line,
    TableAnchor,
    join_headings,
    split_document,
)


def _ordered_blocks(data: PiSectionExtractInput) -> list[Block]:
    doc = data.document
    by_id = {b.block_id: b for p in doc.pages for b in p.blocks}
    if isinstance(doc, NormalizedDocument) and doc.reading_order:
        return [by_id[bid] for bid in doc.reading_order if bid in by_id]
    return [b for p in doc.pages for b in p.blocks]


def _match_taxonomy_code(
    section_code: str | None,
    title: str,
    taxonomy: SectionTaxonomy | None,
) -> str | None:
    if taxonomy is None:
        return section_code
    norm_title = " ".join(title.lower().split())
    for entry in taxonomy.entries:
        if section_code and entry.code == section_code:
            return entry.code
        if entry.title.strip().lower() == norm_title:
            return entry.code
        if any(a.strip().lower() == norm_title for a in entry.aliases):
            return entry.code
    return section_code


def extract_pi_sections(
    config: PiSectionExtractConfig,
    data: PiSectionExtractInput,
) -> SectionExtractionResult:
    """Convert extracted document/layout into ordered PI `SectionExtractionResult`."""
    doc = data.document
    layout = data.layout
    blocks = _ordered_blocks(data)
    positions = {block.block_id: index for index, block in enumerate(blocks)}

    lines: list[Line] = []
    anchors: list[TableAnchor] = []
    table_texts: list[str] = []
    table_block_ids: list[str] = []
    all_content_block_ids: list[str] = []

    for blk_idx, blk in enumerate(blocks):
        if blk.type in {BlockType.HEADER, BlockType.FOOTER}:
            continue
        all_content_block_ids.append(blk.block_id)
        col = 0
        if layout and blk.block_id in layout.columns_by_block:
            col = 0 if layout.columns_by_block[blk.block_id] == 1 else 1

        if blk.type == BlockType.TABLE or blk.table_rows:
            t_text = (
                "\n".join("\t".join(r) for r in blk.table_rows)
                if blk.table_rows
                else blk.text.strip()
            )
            table_texts.append(t_text)
            table_block_ids.append(blk.block_id)
            anchors.append(
                TableAnchor(
                    table_index=len(table_texts) - 1,
                    before_line=len(lines),
                    page=blk.page_number,
                    column=col,
                )
            )
            continue

        layout_lines = layout.lines_by_block.get(blk.block_id) if layout else None
        if layout_lines:
            for ln in layout_lines:
                txt = " ".join(ln.text.split())
                if not txt:
                    continue
                idx = len(lines)
                lines.append(
                    Line(
                        page=blk.page_number,
                        text=txt,
                        h=ln.height,
                        y=ln.y,
                        x=ln.x,
                        column=col,
                        block=blk_idx,
                        bold=ln.bold,
                        source_index=idx,
                        source_end=idx,
                    )
                )
        else:
            raw_lines = [ln.strip() for ln in blk.text.splitlines() if ln.strip()]
            total = max(len(raw_lines), 1)
            for l_i, txt in enumerate(raw_lines):
                idx = len(lines)
                lines.append(
                    Line(
                        page=blk.page_number,
                        text=txt,
                        h=0.015 if blk.type == BlockType.HEADING else 0.012,
                        y=min(0.95, 0.08 + (l_i / total) * 0.05),
                        x=0.07,
                        column=col,
                        block=blk_idx,
                        bold=(blk.type == BlockType.HEADING),
                        source_index=idx,
                        source_end=idx,
                    )
                )

    table_offsets = {a.before_line for a in anchors}
    joined = join_headings(lines, table_offsets)
    split = split_document(
        joined,
        doc.page_count,
        config.granularity,
        anchors,
        config.include_remaining,
    )

    sections: list[Section] = []
    assigned_blocks: set[str] = set()
    used_table_indices: set[int] = set()

    for idx, (_, raw_sec) in enumerate(split.sections, start=1):
        preview = raw_sec.pop("preview_blocks", None)
        if preview is not None:
            parts: list[str] = []
            for item in preview:
                if item["kind"] == "text":
                    if item["content"]:
                        parts.append(item["content"])
                elif item["kind"] == "table":
                    t_idx = item["table_index"]
                    used_table_indices.add(t_idx)
                    if table_texts[t_idx]:
                        parts.append(table_texts[t_idx])
            content = "\n\n".join(parts)
        else:
            content = raw_sec["content"]

        sec_warnings = list(raw_sec.get("warnings", []))
        if content.strip():
            sec_warnings = [w for w in sec_warnings if w != "No text was found under this heading."]

        text_ids = {
            blocks[lines[index].block].block_id
            for index in (*raw_sec["heading_line_indices"], *raw_sec["body_line_indices"])
        }
        block_ids = sorted(
            text_ids | {table_block_ids[index] for index in raw_sec["table_indices"]},
            key=positions.__getitem__,
        )
        assigned_blocks.update(block_ids)

        tax_code = _match_taxonomy_code(
            raw_sec.get("section_code"),
            raw_sec["section_name"],
            data.taxonomy,
        )
        sections.append(
            Section(
                section_id=f"sec-{idx:03d}",
                taxonomy_code=tax_code,
                section_number=raw_sec.get("section_code"),
                title=raw_sec["section_name"],
                content=content,
                page_start=raw_sec["page_start"],
                page_end=raw_sec["page_end"],
                source_block_ids=block_ids,
                review_required=bool(sec_warnings),
                review_reasons=sec_warnings,
            )
        )

    unassigned = [bid for bid in all_content_block_ids if bid not in assigned_blocks]
    warnings: list[DocumentWarning] = [
        DocumentWarning(code="pi_extraction_note", message=note) for note in split.notes
    ]
    unassigned_tables = [a for a in anchors if a.table_index not in used_table_indices]
    if unassigned_tables:
        warnings.append(
            DocumentWarning(
                code="unassigned_tables",
                message=(
                    f"{len(unassigned_tables)} table(s) were not assigned to recognized PI "
                    "sections; review before import."
                ),
            )
        )

    tax_id = data.taxonomy.taxonomy_id if data.taxonomy else config.taxonomy_id
    tax_ver = data.taxonomy.version if data.taxonomy else config.taxonomy_version

    return SectionExtractionResult(
        document_id=doc.document_id,
        taxonomy_id=tax_id,
        taxonomy_version=tax_ver,
        sections=sections,
        unassigned_block_ids=unassigned,
        warnings=warnings,
    )
