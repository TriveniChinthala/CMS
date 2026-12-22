from agent_studio.contracts.document import Block, BlockType, ExtractedDocument, Page


def make_document(texts: list[str] | None = None) -> ExtractedDocument:
    texts = texts or ["4.1 Therapeutic indications", "Body text"]
    blocks = [
        Block(block_id=f"p1_b{i}", type=BlockType.PARAGRAPH, text=t, page_number=1)
        for i, t in enumerate(texts, 1)
    ]
    return ExtractedDocument(
        document_id="doc_001", page_count=1, pages=[Page(page_number=1, blocks=blocks)]
    )
