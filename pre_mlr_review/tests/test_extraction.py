"""
Debug/exploration script - not a test file.
Kept for reference but skipped by pytest.
"""

import pytest
pytest.skip("This is a debug script, not a test", allow_module_level=True)

# from mlr_backend.ingestion.pdf_extractor import extract_blocks
# blocks = extract_blocks(r'C:/Users/Ajay Jeevan Jose/Downloads/NEUROVIA_DetailAid.pdf')   # fix the path
# for b in blocks:
#     if b.page in (6, 7):                # 6 = safety/AE table, 7 = dosing table
#         print(b.id, b.page, b.element_type, repr(b.text))

from unstructured.partition.pdf import partition_pdf

els = partition_pdf(
    filename=r"C:/Users/Ajay Jeevan Jose/Downloads/NEUROVIA_DetailAid.pdf",
    strategy="hi_res",
    infer_table_structure=True,
)
for e in els:
    if type(e).__name__ == "Table":
        print("PAGE", e.metadata.page_number)
        print(e.metadata.text_as_html, "\n", "-" * 40)
