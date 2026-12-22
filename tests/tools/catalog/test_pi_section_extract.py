"""Unit and regression tests for `pi_section_extract@2.0.0`."""

from __future__ import annotations

import base64

import pymupdf

from agent_studio.contracts.section import SectionTaxonomy, TaxonomyEntry
from agent_studio.tools.catalog.pi_section_extract.tool import PiSectionExtractTool
from agent_studio.tools.context import ToolContext
from agent_studio.tools.document.pdf_extraction.canonical_v2_tool import (
    CanonicalPdfV2Tool as PdfExtractTool,
)


def _ctx() -> ToolContext:
    return ToolContext(job_id="job-pi-1", step_id="sections")


def _pdf_b64(builder) -> str:
    with pymupdf.open() as doc:
        builder(doc)
        return base64.b64encode(doc.tobytes()).decode("ascii")


async def test_numbered_pi_sections_with_subsections_and_table():
    def build(doc):
        page = doc.new_page()
        y = 50
        for line in (
            "1 INDICATIONS AND USAGE",
            "Novara is indicated for adults with perennial allergic rhinitis across all seasons.",
            "2 DOSAGE AND ADMINISTRATION",
            "2.1 Recommended Dosage",
            "Administer one tablet (12 SQ-HDM) once daily sublingually.",
            "4 CONTRAINDICATIONS",
            "4.1 Hypersensitivity",
            "Known hypersensitivity to any of the excipients listed in the formulation.",
        ):
            is_h = line[0].isdigit()
            page.insert_text((45, y), line, fontsize=10, fontname="hebo" if is_h else "helv")
            y += 22
        # Add a ruled table inside Section 4.1
        for ty in (240, 270, 300):
            page.draw_line((45, ty), (320, ty), color=(0, 0, 0))
        for tx in (45, 180, 320):
            page.draw_line((tx, 240), (tx, 300), color=(0, 0, 0))
        for tx, ty, txt in (
            (52, 260, "Population"),
            (190, 260, "Status"),
            (52, 290, "Severe asthma"),
            (190, 290, "Contraindicated"),
        ):
            page.insert_text((tx, ty), txt, fontsize=10)

    pdf_tool = PdfExtractTool()
    pdf_out = await pdf_tool.invoke(
        {}, {"pdf_base64": _pdf_b64(build), "document_id": "pi-synth-1"}, _ctx()
    )

    taxonomy = SectionTaxonomy(
        taxonomy_id="us-pi-v1",
        version="1.0.0",
        entries=[
            TaxonomyEntry(code="1", title="Indications and Usage"),
            TaxonomyEntry(code="2.1", title="Recommended Dosage", parent_code="2"),
            TaxonomyEntry(code="4.1", title="Hypersensitivity", parent_code="4"),
        ],
    )
    pi_tool = PiSectionExtractTool()
    res = await pi_tool.invoke(
        {"granularity": "sub"},
        {"document": pdf_out.document, "layout": pdf_out.layout, "taxonomy": taxonomy},
        _ctx(),
    )

    assert res.document_id == "pi-synth-1"
    assert res.taxonomy_id == "us-pi-v1"
    codes = [s.section_number for s in res.sections]
    assert codes == ["1", "2.1", "4.1"]
    assert all(s.source_block_ids for s in res.sections)
    # Table preserved inline in section 4.1
    sec_4_1 = res.sections[-1]
    assert "Severe asthma\tContraindicated" in sec_4_1.content


async def test_repeated_headings_and_front_matter_unassigned_blocks():
    def build(doc):
        p1 = doc.new_page()
        p1.insert_text((45, 50), "Unassigned promotional cover note before headings.", fontsize=10)
        p1.insert_text((45, 90), "1 INDICATIONS AND USAGE", fontsize=11)
        p1.insert_text(
            (45, 115),
            "Indicated for adults with seasonal allergic rhinitis in controlled clinical studies.",
            fontsize=10,
        )
        p1.insert_text((45, 145), "4 CONTRAINDICATIONS", fontsize=11)
        p1.insert_text(
            (45, 170),
            "Contraindicated in patients with severe unstable asthma or prior anaphylaxis.",
            fontsize=10,
        )
        # A longer repeated heading on page 2 must resolve without a title collision.
        p2 = doc.new_page()
        p2.insert_text((45, 50), "2 DOSAGE AND ADMINISTRATION", fontsize=11)
        p2.insert_text(
            (45, 75),
            "Administer sublingually once daily under clinical supervision for 30 minutes.",
            fontsize=10,
        )
        p2.insert_text((45, 105), "5 WARNINGS AND PRECAUTIONS", fontsize=11)
        p2.insert_text(
            (45, 130),
            "Monitor patients for systemic allergic reactions following initial dose.",
            fontsize=10,
        )

    pdf_out = await PdfExtractTool().invoke(
        {}, {"pdf_base64": _pdf_b64(build), "document_id": "pi-synth-2"}, _ctx()
    )
    res = await PiSectionExtractTool().invoke(
        {"granularity": "top"},
        {"document": pdf_out.document, "layout": pdf_out.layout},
        _ctx(),
    )
    assert [s.section_number for s in res.sections] == ["1", "4", "2", "5"]
    assert len({s.title for s in res.sections}) == len(res.sections)
    # Front-matter cover note was not part of sections 1..5 -> retained in unassigned_block_ids
    assert "p1_b1" in res.unassigned_block_ids


async def test_unrecognized_document_reports_notes_and_unassigned_blocks():
    def build(doc):
        p1 = doc.new_page()
        p1.insert_text(
            (45, 60),
            "An unfamiliar unnumbered leaflet paragraph without standard headings.",
            fontsize=10,
        )

    pdf_out = await PdfExtractTool().invoke(
        {}, {"pdf_base64": _pdf_b64(build), "document_id": "pi-unrec"}, _ctx()
    )
    res = await PiSectionExtractTool().invoke(
        {"include_remaining": False},
        {"document": pdf_out.document, "layout": pdf_out.layout},
        _ctx(),
    )
    assert res.sections == []
    assert res.unassigned_block_ids == ["p1_b1"]
    assert res.warnings
