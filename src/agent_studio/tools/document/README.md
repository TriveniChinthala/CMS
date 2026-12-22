# Generic document tools
Work for any industry. No pharma rules, no CMS knowledge.

| Folder | Tool name | Input -> output | Notes |
|---|---|---|---|
| `pdf_extraction/` | `pdf.extract` | document ref -> `ExtractedDocument` | Reads storage bytes and returns native text, tables, and coordinates in page reading order. |
| `normalization/` | `document.normalize` | `ExtractedDocument` -> `NormalizedDocument` | Sorts pages and records the reading order of retained source blocks. |

The adapter ports native text handling and reading order from `pdf-reader-agent` at
`f35713d`. It reads PDF bytes through the storage port and numbers page blocks in
their emitted order, for example `p2_b1`. Those IDs are stable for the same input and
extractor version. Pages without native text or tables get a `pdf_no_text_layer`
warning. `off` and `auto` use native extraction. `force` reports that OCR is unavailable.

Normalization keeps the extractor's within-page order and preserves the source block IDs,
text, coordinates, tables, and warnings. Blocks marked as headers or footers, along with
empty text fragments, stay available in `pages` for traceability. The `reading_order`
index contains the retained blocks. Repeated wording remains available for claim review.
