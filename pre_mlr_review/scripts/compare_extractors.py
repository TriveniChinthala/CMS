"""One-off: compare pdfplumber vs unstructured extraction on a sample PDF."""

from __future__ import annotations

import sys

from mlr_backend.ingestion.pdf_extractor import (
    _extract_with_pdfplumber,
    extract_blocks,
)

pdf = sys.argv[1] if len(sys.argv) > 1 else (
    r"assets\KB_C029_PatientLeaflet_DERMACLAR_CLEAN.pdf"
)

old = _extract_with_pdfplumber(pdf)
print(f"pdfplumber fallback : {len(old)} block(s)")
for b in old:
    print(f"  [{len(b.text):>5} chars] {b.text[:60]!r}")

print()
new = extract_blocks(pdf)
print(f"unstructured (fast) : {len(new)} block(s)")
for b in new:
    kind = b.element_type or "?"
    print(f"  [{kind:<14}] [{len(b.text):>4} chars] {b.text[:60]!r}")
