"""Quick test script for PaddleOCR V1 integration."""

import os
os.environ["OCR_BACKEND"] = "auto"
os.environ["OCR_DRY_RUN"] = "false"
os.environ["PADDLEOCR_USE_GPU"] = "false"
os.environ["OCR_TEXT_DENSITY_THRESHOLD"] = "40"
os.environ["OCR_SCANNED_PAGE_RATIO"] = "0.7"

from mlr_backend.ingestion.pdf_extractor import (
    ContentBlock,
    extract_blocks,
    classify_pdf_type,
    _load_paddleocr,
)

print("=" * 60)
print("PaddleOCR V1 Integration Test")
print("=" * 60)

# Test 1: ContentBlock with extractor field
print("\n1. Testing ContentBlock with extractor field...")
block = ContentBlock(
    id="b0",
    text="Test text",
    page=1,
    bbox=(0, 0, 100, 100),
    element_type="OCR",
    extractor="paddleocr"
)
assert block.extractor == "paddleocr"
print("   ✓ ContentBlock.extractor field works")

# Test 2: ContentBlock backward compatibility (extractor=None default)
print("\n2. Testing backward compatibility...")
block_old = ContentBlock(
    id="b1",
    text="Old style block",
    page=1
)
assert block_old.extractor is None
print("   ✓ Backward compatibility maintained (extractor defaults to None)")

# Test 3: Check if PaddleOCR can be loaded
print("\n3. Checking PaddleOCR availability...")
try:
    import paddleocr
    import paddlepaddle
    print(f"   ✓ paddleocr package found (version: {paddleocr.__version__ if hasattr(paddleocr, '__version__') else 'unknown'})")
    print(f"   ✓ paddlepaddle package found")
    
    # Try loading the engine
    engine = _load_paddleocr()
    if engine is not None:
        print("   ✓ PaddleOCR engine loaded successfully")
    else:
        print("   ⚠ PaddleOCR engine returned None (may need manual installation)")
except ImportError as e:
    print(f"   ⚠ PaddleOCR packages not installed: {e}")
    print("   → Run: pip install pymupdf paddleocr paddlepaddle")

# Test 4: Check PyMuPDF
print("\n4. Checking PyMuPDF (fitz) availability...")
try:
    import fitz
    print(f"   ✓ PyMuPDF (fitz) found (version: {fitz.version if hasattr(fitz, 'version') else 'unknown'})")
except ImportError:
    print("   ⚠ PyMuPDF not installed")
    print("   → Run: pip install pymupdf")

# Test 5: Test classify_pdf_type with a mock
print("\n5. Testing PDF type classification...")
print("   (Requires a real PDF file to test)")

print("\n" + "=" * 60)
print("Integration test complete!")
print("=" * 60)
print("\nNext steps:")
print("1. Install packages: pip install pymupdf paddleocr paddlepaddle")
print("2. Test with real PDF: python -c \"from mlr_backend.ingestion.pdf_extractor import extract_blocks; blocks = extract_blocks('path/to/test.pdf'); print(f'Extracted {len(blocks)} blocks')\"")
print("3. Check extractor field: blocks[0].extractor")
