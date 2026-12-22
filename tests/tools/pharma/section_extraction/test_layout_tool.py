import json

from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.normalization.schemas import NormalizeInput
from agent_studio.tools.document.normalization.tool import DocumentNormalize
from agent_studio.tools.document.pdf_extraction.reader import extract_pdf_with_layout
from agent_studio.tools.pharma.section_extraction.layout_tool import SectionExtractWithLayout
from agent_studio.tools.pharma.section_extraction.schemas import SectionExtractLayoutInput
from tests.pi_pdf_worker import PI_PDF, PI_PDF_JOB, pi_pdf_inputs


async def test_joined_heading_keeps_both_pdf_block_ids():
    inputs = pi_pdf_inputs()
    expected = json.loads(PI_PDF_JOB.read_text(encoding="utf-8"))["expected"]["sections"][0]
    heading_id, *rest = expected["source_block_ids"]
    pdf = extract_pdf_with_layout(PI_PDF.read_bytes(), inputs["document"]["document_id"])
    page = pdf.document.pages[expected["page_start"] - 1]
    position = next(
        index for index, block in enumerate(page.blocks) if block.block_id == heading_id
    )
    heading = page.blocks[position]
    lines = pdf.layout.lines_by_block[heading_id]
    first_line = lines[0]
    number, title = first_line.text.split(maxsplit=1)
    number_id = f"{heading_id}_number"
    page.blocks.insert(position, heading.model_copy(update={"block_id": number_id, "text": number}))
    pdf.layout.lines_by_block[number_id] = [first_line.model_copy(update={"text": number})]
    lines[0] = first_line.model_copy(update={"text": title, "x": first_line.x + 0.06})
    heading.text = "\n".join(line.text for line in lines)

    context = ToolContext(execution_id="joined-heading-test", config={"granularity": "sub"})
    document = await DocumentNormalize().execute(NormalizeInput(document=pdf.document), context)
    payload = SectionExtractLayoutInput(
        document=document, layout=pdf.layout, taxonomy=inputs["taxonomy"]
    )
    output = await SectionExtractWithLayout().execute(payload, context)

    section = output.sections[0]
    assert section.taxonomy_code == expected["taxonomy_code"]
    assert section.source_block_ids == [number_id, heading_id, *rest]
    assert section.content == expected["content"]
