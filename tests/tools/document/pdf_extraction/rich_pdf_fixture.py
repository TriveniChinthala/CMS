"""Synthetic PDF exercising the original Reader's native extraction stages."""

from pathlib import Path

import pymupdf


def _image_bytes() -> bytes:
    pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 80, 80), False)
    pixmap.clear_with(210)
    pixmap.set_rect(pymupdf.IRect(6, 6, 62, 62), (22, 104, 168))
    pixmap.set_rect(pymupdf.IRect(30, 26, 75, 51), (215, 103, 39))
    return pixmap.tobytes("png")


def _ruled_table(page: pymupdf.Page, image: bytes) -> None:
    # The divider starts below the full-width heading, making that cell a true merge.
    for y in (110, 138, 166, 208, 246):
        page.draw_line((80, y), (460, y))
    for x, y in ((80, 110), (255, 138), (460, 110)):
        page.draw_line((x, y), (x, 246))
    for x, y, text in (
        (90, 128, "Combined heading"),
        (90, 156, "Item"),
        (265, 156, "Value"),
        (90, 190, "Row one"),
        (265, 190, "Alpha"),
        (90, 230, "Row two"),
        (265, 230, "Gamma"),
    ):
        page.insert_text((x, y), text)
    page.insert_image((335, 172, 363, 200), stream=image)


def _chart(page: pymupdf.Page) -> None:
    # Same synthetic two-panel layout used by the upstream chart regression.
    page.insert_text((535, 38), "Page heading")
    page.insert_text((545, 140), "First panel")
    page.insert_text((665, 140), "Second panel")
    for x, height in [(540, 40), (573, 80), (606, 120), (665, 100), (698, 100), (731, 100)]:
        page.draw_rect((x, 280 - height, x + 20, 280), color=None, fill=(0.2, 0.5, 0.8))
        page.insert_text((x, 275 - height), str(height))
    page.draw_line((532, 280), (636, 280))
    page.draw_line((656, 280), (760, 280))
    page.insert_text((570, 302), "Chart notes")
    page.insert_text((535, 370), "Body outside the chart")


def _rows_without_vertical_rules(page: pymupdf.Page) -> None:
    for y in (100, 134, 168, 202):
        page.draw_line((80, y), (455, y))
    for y, (term, definition) in zip(
        (122, 156, 190),
        (
            ("Control method:", "Review the primary source"),
            ("Data ownership:", "Assign a named reviewer"),
            ("Review outcome:", "Record the approved result"),
        ),
        strict=True,
    ):
        page.insert_text((90, y), term)
        page.insert_text((263, y), definition)


def write_rich_pdf_fixture(path: Path) -> None:
    image = _image_bytes()
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=540, height=440)
        page.insert_text((70, 70), "Native text and styled spans")
        page.insert_text((70, 100), "Bold sample", fontname="hebo")
        page.insert_text((70, 125), "Italic sample", fontname="heit")
        words = "Underlined sample"
        page.insert_text((70, 150), words)
        page.draw_line((70, 152), (70 + pymupdf.get_text_length(words, fontsize=11), 152))
        page.insert_text((70, 195), "6.2 Switch [icon] remains visible.")
        page.insert_image((105, 185, 114, 194), stream=image)
        page.insert_image((90, 250, 160, 320), stream=image)

        _ruled_table(pdf.new_page(width=540, height=440), image)

        page = pdf.new_page(width=540, height=440)
        page.insert_text((80, 75), "Abbreviations")
        for row, (term, definition) in enumerate(
            (
                ("SOP:", "Standard operating procedure"),
                ("HMI:", "Human machine interface"),
                ("PPE:", "Personal protective equipment"),
            ),
            start=1,
        ):
            y = 80 + row * 19
            page.insert_text((80, y), term)
            page.insert_text((240, y), definition)

        _chart(pdf.new_page(width=950, height=520))
        pdf.new_page(width=540, height=440)
        page = pdf.new_page(width=540, height=440)
        page.insert_image((85, 85, 205, 205), stream=image)
        page = pdf.new_page(width=540, height=440)
        page.insert_text((80, 82), "Rotated page geometry")
        page.set_rotation(90)
        _rows_without_vertical_rules(pdf.new_page(width=540, height=440))
        pdf.save(path)
