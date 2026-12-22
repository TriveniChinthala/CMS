from agent_studio.contracts.document import Block, BlockType
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.document.normalization.schemas import NormalizeInput, NormalizeOutput

_EXCLUDED_TYPES = {BlockType.HEADER, BlockType.FOOTER}


def _keep_in_reading_order(block: Block) -> bool:
    if block.type in _EXCLUDED_TYPES:
        return False
    return (
        block.type == BlockType.IMAGE
        or bool(block.text.strip())
        or any(cell.strip() for row in (block.table_rows or []) for cell in row)
    )


class DocumentNormalize(Tool):
    name = "document.normalize"
    version = "1.0.0"
    description = "Order retained document blocks while preserving their source IDs and content"
    input_schema = NormalizeInput
    output_schema = NormalizeOutput

    async def execute(self, inputs: NormalizeInput, context: ToolContext) -> NormalizeOutput:
        document = inputs.document
        pages = sorted(document.pages, key=lambda page: page.page_number)
        if len({page.page_number for page in pages}) != len(pages):
            raise ToolInputError("Normalization requires unique page numbers")

        # Keep the extractor's within-page order and use the original block IDs.
        reading_order = [
            block.block_id
            for page in pages
            for block in page.blocks
            if _keep_in_reading_order(block)
        ]
        return NormalizeOutput(
            **document.model_dump(exclude={"pages"}), pages=pages, reading_order=reading_order
        )
