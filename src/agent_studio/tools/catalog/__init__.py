"""Delivered CMS reusable tools on the existing Agent Studio foundation."""

from agent_studio.tools.base import BaseTool

_DOCUMENT_DESCRIPTIONS = {
    "ExtractedDocument": (
        "Actual ExtractedDocument contract from agent-studio/contracts/document.py."
    ),
    "NormalizedDocument": (
        "Actual NormalizedDocument contract from agent-studio/contracts/document.py."
    ),
    "PdfLayout": (
        "Actual PdfLayout contract from agent-studio/tools/document/pdf_extraction/schemas.py."
    ),
}


class CatalogTool(BaseTool):
    """C06 tools eligible for isolated catalog execution."""

    production_ready = False
    registration_status = "isolated_catalog"

    @classmethod
    def input_schema(cls) -> dict:
        schema = super().input_schema()
        definitions = schema.get("$defs", {})
        # The C06 schema uses the same models with frozen descriptive annotations.
        for name, description in _DOCUMENT_DESCRIPTIONS.items():
            if name in definitions:
                definitions[name]["description"] = description
        return schema
