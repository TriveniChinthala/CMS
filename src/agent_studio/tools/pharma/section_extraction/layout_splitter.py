"""PI heading and layout rules adapted from add-pi-section-extractor at ad220c2."""

import re
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from math import ceil, floor
from typing import Literal

Granularity = Literal["auto", "top", "sub"]
MIN_BODY_CHARS = 40
EMPTY_BODY_CHARS = 15
LONG_SECTION_CHARS = 100_000


def char_count(text: str) -> int:
    """Use UTF-16 code units, as in the CMS character counts."""
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def _truncate(text: str, limit: int) -> str:
    return text.encode("utf-16-le", errors="surrogatepass")[: 2 * limit].decode(
        "utf-16-le", errors="surrogatepass"
    )


@dataclass(frozen=True)
class Line:
    page: int
    text: str
    h: float
    y: float
    x: float
    column: int
    block: int
    bold: bool
    source_index: int
    source_end: int


@dataclass(frozen=True)
class TableAnchor:
    table_index: int
    before_line: int
    page: int
    column: int


@dataclass(frozen=True)
class Candidate:
    index: int
    level: int
    code: str | None
    name: str
    uncertain: bool = False


@dataclass(eq=False)
class RawSection:
    candidate: Candidate
    body: list[Line]
    tables: list[TableAnchor]


@dataclass
class DocumentPart:
    kind: str
    lines: list[Line]
    label: str | None = None


PositionedSection = tuple[float, dict]


@dataclass
class Split:
    layout: str
    used_subsections: bool
    sections: list[PositionedSection]
    notes: list[str]


@dataclass
class DocumentSplit(Split):
    review_blocks: list[dict]
    used_lines: set[int]


def _strip_furniture(lines: list[Line], page_count: int) -> list[Line]:
    def at_edge(line: Line) -> bool:
        return line.y <= 0.12 or line.y >= 0.88

    def key(line: Line) -> tuple[str, int]:
        return line.text.lower(), floor(line.y * 50 + 0.5)

    pages_seen = defaultdict(set)
    for line in lines:
        if at_edge(line) and not re.search(r"[0-9]", line.text):
            pages_seen[key(line)].add(line.page)

    minimum_pages = max(3, ceil(page_count * 0.4))
    kept = []
    for line in lines:
        if at_edge(line):
            if re.search(r"[0-9]", line.text):
                text = line.text.strip()
                if line.y >= 0.88 and re.fullmatch(r"reference\s+id:\s*[0-9]+", text, re.I):
                    continue
                label = re.fullmatch(r"page\s+([0-9]+)(?:\s*(?:of|/)\s*([0-9]+))?", text, re.I)
                if (
                    label
                    and int(label[1]) == line.page
                    and (label[2] is None or int(label[2]) == page_count)
                ):
                    continue
            elif len(pages_seen[key(line)]) >= minimum_pages:
                continue
        kept.append(line)
    return kept


_HEADING_VOCAB = re.compile(
    r"(?:"
    r"indications?( and usage| and use)?|therapeutic indications?|uses?|usage"
    r"|(dosage|dose|posology)( and| and method of) administration|dosage|posology"
    r"|dosage forms? and strengths?|dosage forms?"
    r"|contra-?indications?"
    r"|(special )?warnings?( and precautions?)?( for use)?|precautions?|boxed warning"
    r"|adverse (reactions?|events?|effects?)|undesirable effects?|side effects?"
    r"|drug interactions?|interactions?( with other (medicinal products|drugs)"
    r"( and other forms of interaction)?)?"
    r"|use in specific populations"
    r"|(fertility,? )?(pregnancy|lactation)( and (lactation|breast-?feeding))?"
    r"|paediatric use|pediatric use|geriatric use"
    r"|effects on ability to drive and use machines"
    r"|over-?dos(age|e)"
    r"|description|composition|qualitative and quantitative composition"
    r"|clinical pharmacology|mechanism( of action)?|pharmacodynamics?|pharmacodynamic properties"
    r"|pharmacokinetics?|pharmacokinetic properties|pharmacological properties"
    r"|non-?clinical toxicology|preclinical safety data|carcinogenesis.*"
    r"|clinical (studies|trials|efficacy|experience)|microbiology"
    r"|how supplied|storage and handling|how supplied/? ?storage and handling|presentation"
    r"|packaging|storage|shelf[- ]life|special precautions for storage"
    r"|pharmaceutical (particulars|form)"
    r"|patient counsel+ing information|medication guide|instructions for use"
    r"|patient information|package leaflet"
    r"|incompatibilities|packaging information|storage and handling instructions"
    r"|special precautions for disposal and other handling|nature and contents of container"
    r"|marketing authori[sz]ation (holder|no|number)"
    r"|sponsor|list of excipients|special precautions for disposal"
    r"|date of (first authori[sz]ation|first approval|revision)( of the text)?"
    r"|references?)"
)

# Accept section numbers separated by punctuation or glued to uppercase headings.
_NUMBERED = re.compile(
    r"^([0-9]{1,2})(?:\.([0-9]{1,2}))?(?:\.([0-9]{1,2}))?[.)]?(?:\s+|(?=[A-Z]))(.+)\Z"
)
_TOC_TAIL = re.compile(r"(\.{2,}|…+|\s)\s*[0-9]{1,3}\Z")
_DETACHED_NUMBER = re.compile(r"[0-9]{1,2}(?:\.[0-9]{1,2}){0,2}[.)]?")
_SMALL_WORDS = set("and or of for in on the to with by a an at as".split())


def _normalise_heading(text: str) -> str:
    text = re.sub(r"[*†‡]+", "", text.lower()).replace("&", " and ")
    return re.sub(r"\s+", " ", text.rstrip(":.")).strip()


def _is_vocab_heading(text: str) -> bool:
    name = _normalise_heading(text)
    return 4 <= char_count(name) <= 90 and _HEADING_VOCAB.fullmatch(name) is not None


def _is_all_caps_heading(name: str) -> bool:
    letters = re.sub(r"[^A-Za-z]", "", name)
    if len(letters) < 8 or re.search(r"[0-9]", name):
        return False
    upper = sum("A" <= letter <= "Z" for letter in letters)
    return (
        upper / len(letters) >= 0.9
        and len(name.split()) <= 10
        and not name.rstrip().endswith((".", ",", ";"))
    )


def _is_short_heading(text: str) -> bool:
    return (
        re.match(r"[A-Z]", text) is not None
        and char_count(text) <= 100
        and len(re.split(r"\s+", text)) <= 12
        and not text.endswith((".", "!", "?", ";"))
    )


def _is_detached_heading(number: Line, title: Line) -> bool:
    return (
        number.page == title.page
        and number.column == title.column
        and abs(number.y - title.y) <= max(number.h, title.h) * 0.5
        and 0.008 < title.x - number.x < 0.2
        and _DETACHED_NUMBER.fullmatch(number.text) is not None
        and (
            _is_vocab_heading(title.text)
            or _is_all_caps_heading(title.text)
            or (number.bold and title.bold and _is_short_heading(title.text))
        )
    )


def join_headings(lines: list[Line], table_offsets: set[int]) -> list[Line]:
    joined = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if index + 1 < len(lines) and index + 1 not in table_offsets:
            following = lines[index + 1]
            pair = None
            if _is_detached_heading(line, following):
                pair = line, following
            elif _is_detached_heading(following, line):
                pair = following, line
            if pair:
                number, title = pair
                line = replace(
                    title,
                    text=f"{number.text} {title.text}",
                    source_index=index,
                    source_end=index + 1,
                )
                index += 1
        index += 1

        previous = joined[-1] if joined else None
        heading = _NUMBERED.match(previous.text) if previous else None
        if (
            previous
            and heading
            and previous.bold
            and line.bold
            and line.source_index not in table_offsets
            and previous.page == line.page
            and previous.column == line.column
            and previous.block == line.block
            and not _NUMBERED.match(line.text)
            and not _TOC_TAIL.search(line.text)
        ):
            split_word = heading[4].endswith("-") and re.match(r"[a-z]", line.text)
            title = heading[4][:-1] + line.text if split_word else f"{heading[4]} {line.text}"
            if _is_vocab_heading(title) or _is_all_caps_heading(title):
                joined[-1] = replace(
                    previous,
                    text=previous.text[: heading.start(4)] + title,
                    source_end=line.source_end,
                )
                continue
        joined.append(line)
    return joined


def _find_candidates(lines: list[Line]) -> list[Candidate]:
    candidates = []
    for index, line in enumerate(lines):
        text = line.text.strip()
        if char_count(text) > 110:
            continue
        match = _NUMBERED.match(text)
        if match:
            first, second, third, title = match.groups()
            if int(first) > 25 or (
                _TOC_TAIL.search(title) and char_count(_TOC_TAIL.sub("", title).strip()) > 2
            ):
                continue
            name = title.strip()
            level = 3 if third is not None else 2 if second is not None else 1
            joined = line.source_index != line.source_end
            styled = line.bold and (
                level > 1 or re.match(r"[0-9]{1,2}[.)]", text) is not None or joined
            )
            allowed = (
                _is_vocab_heading(name)
                or _is_all_caps_heading(name)
                or (styled and _is_short_heading(name))
            )
            uncertain = (
                not allowed
                and styled
                and re.match(r"[A-Z]", name) is not None
                and char_count(name) <= 90
            )
            if allowed or uncertain:
                code = ".".join(number for number in (first, second, third) if number is not None)
                candidates.append(Candidate(index, level, code, name, uncertain))
            continue
        if _TOC_TAIL.search(text) and char_count(_TOC_TAIL.sub("", text).strip()) > 2:
            continue
        if _is_vocab_heading(text) and re.match(r"[A-Za-z]", text):
            candidates.append(Candidate(index, 1, None, text))
    return candidates


def _tidy_name(raw: str) -> str:
    name = re.sub(r"\s+", " ", re.sub(r":+\Z", "", re.sub(r"[*†‡]+", "", raw))).strip()
    letters = re.sub(r"[^A-Za-z]", "", name)
    if letters and letters == letters.upper():
        words = re.split(r"(\s+|/)", name.lower())
        name = "".join(
            word if index and word in _SMALL_WORDS else word[:1].upper() + word[1:]
            for index, word in enumerate(words)
        )
    return _truncate(name, 200)


def _join_lines(lines: list[Line]) -> str:
    if not lines:
        return ""
    output = [lines[0].text]
    previous = lines[0]
    for line in lines[1:]:
        big_gap = previous.page == line.page and line.y - previous.y > max(previous.h, 0.008) * 1.9
        if output[-1].endswith("-") and re.match(r"[a-z]", line.text):
            output[-1] = output[-1][:-1]
        elif big_gap or re.match(r"(•|·|▪|-|–|[0-9]+[.)])\s", line.text):
            output.append("\n")
        else:
            output.append(" ")
        output.append(line.text)
        previous = line
    content = re.sub(r"[ \t]+\n", "\n", "".join(output))
    return re.sub(r"\n{3,}", "\n\n", content).strip()


def build_preview(body: list[Line], tables: list[TableAnchor]) -> list[dict]:
    blocks = []
    start = 0
    for table in tables:
        end = start
        while end < len(body) and body[end].source_index < table.before_line:
            end += 1
        content = _join_lines(body[start:end])
        if content:
            blocks.append({"kind": "text", "content": content})
        blocks.append({"kind": "table", "table_index": table.table_index})
        start = end
    if content := _join_lines(body[start:]):
        blocks.append({"kind": "text", "content": content})
    return blocks


def preview_text(blocks: list[dict]) -> str:
    return "\n\n".join(block["content"] for block in blocks if block["kind"] == "text")


_LOW_TEXT_NOTE = (
    "This PDF has very little text. It may be a scan or an image-only file, "
    "which cannot be split into sections."
)
_CONTENTS_CAPTION = re.compile(r"(full prescribing information:?\s*)?(table of )?contents\*?", re.I)
_CONTENTS_DOTS = re.compile(r"\.{2,}|…")
_SMPC_TITLE = re.compile(r"summary of product characteristics", re.I)


def _drop_contents_lines(lines: list[Line]) -> list[Line]:
    kept = []
    for line in lines:
        text = line.text.strip()
        if _CONTENTS_CAPTION.fullmatch(text):
            continue
        match = _NUMBERED.match(text)
        if match and _TOC_TAIL.search(match[4]) and _CONTENTS_DOTS.search(match[4]):
            continue
        if (
            not match
            and _TOC_TAIL.search(text)
            and _CONTENTS_DOTS.search(text)
            and _is_vocab_heading(_TOC_TAIL.sub("", text))
        ):
            continue
        kept.append(line)
    return kept


def _part_heading(line: Line, has_smpc: bool) -> str | None:
    text = line.text.strip()
    if re.match(r"full prescribing information\s*:\s*contents\b", text, re.I) or re.fullmatch(
        r"highlights of prescribing information|(?:table of )?contents\*?", text, re.I
    ):
        return "front_matter"
    if re.fullmatch(r"full prescribing information|summary of product characteristics", text, re.I):
        return "prescribing"
    if re.fullmatch(
        r"(?:[A-Z][.)]\s*)?(?:labell?ing(?: and package leaflet)?"
        r"|(?:outer )?carton labell?ing|principal display panel)",
        text,
        re.I,
    ) or re.fullmatch(
        r"(?:minimum )?particulars to appear on (?:the )?"
        r"(?:outer packaging|immediate packaging|blisters or strips)",
        text,
        re.I,
    ):
        return "labelling"
    if (
        re.fullmatch(
            r"(?:[A-Z][.)]\s*)?package leaflet(?:\s*:\s*information for the (?:patient|user))?",
            text,
            re.I,
        )
        or re.fullmatch(
            r"patient information and instructions for use|patient package insert", text, re.I
        )
        or (
            line.y <= 0.15
            and re.fullmatch(
                r"patient information|instructions for use|medication guide", text, re.I
            )
        )
    ):
        return "patient_leaflet"
    if (
        has_smpc and re.fullmatch(r"annex\s+(?:II|III|IV|V|VI|VII|VIII|IX|X)", text, re.I)
    ) or re.fullmatch(r"summary table of changes", text, re.I):
        return "annex"
    return None


def _document_parts(lines: list[Line]) -> list[DocumentPart]:
    has_smpc = any(_SMPC_TITLE.fullmatch(line.text.strip()) for line in lines)
    parts = []
    part = DocumentPart("prescribing", [])
    for index, line in enumerate(lines):
        following = lines[index + 1] if index + 1 < len(lines) else None
        headed_part = _part_heading(line, has_smpc)
        heading = _NUMBERED.match(line.text)
        starts_pi = (
            heading and heading[1] == "1" and heading[2] is None and _is_vocab_heading(heading[4])
        )
        next_on_page = (
            following and following.page == line.page and not _NUMBERED.match(following.text)
        )
        restarts_after_contents = (
            part.kind == "front_matter"
            and starts_pi
            and not _TOC_TAIL.search(line.text)
            and line.page > part.lines[0].page
            and next_on_page
            and char_count(following.text) >= MIN_BODY_CHARS
        )
        product_heading = re.fullmatch(
            r"1[.)]?\s+(?:name of the medicinal product|product name)", line.text, re.I
        )
        product = following.text.strip() if product_heading and next_on_page else None
        different_product = (
            product
            and part.kind == "prescribing"
            and part.label
            and product.lower() != part.label.lower()
            and line.page > part.lines[0].page
        )
        if (
            (headed_part and headed_part != part.kind)
            or restarts_after_contents
            or different_product
        ):
            if part.lines:
                parts.append(part)
            part = DocumentPart(headed_part or "prescribing", [])
        if part.kind == "prescribing" and product and not part.label:
            part.label = product
        part.lines.append(line)
    if part.lines:
        parts.append(part)
    return parts


def _preserve_review_text(
    source: list[Line], used: set[int], context: dict[int, str]
) -> list[dict]:
    blocks = []
    previous_index = -2
    for index, line in enumerate(source):
        if index in used:
            continue
        kind = context.get(index, "unassigned")
        previous = blocks[-1] if blocks else None
        if (
            previous
            and previous["kind"] == kind
            and previous_index + 1 == index
            and previous["page_end"] + 1 >= line.page
        ):
            previous["content"] += f"\n{line.text}"
            previous["page_end"] = line.page
        else:
            blocks.append(
                {"kind": kind, "content": line.text, "page_start": line.page, "page_end": line.page}
            )
        previous_index = index
    return blocks


def _raw_sections(
    lines: list[Line], chosen: list[Candidate], anchors: list[TableAnchor]
) -> list[RawSection]:
    raws = []
    table_cursor = 0
    for index, candidate in enumerate(chosen):
        end = chosen[index + 1].index if index + 1 < len(chosen) else len(lines)
        heading_position = lines[candidate.index].source_index
        next_position = lines[end].source_index if end < len(lines) else None
        tables = []
        while table_cursor < len(anchors):
            table = anchors[table_cursor]
            if next_position is not None and table.before_line > next_position:
                break
            if table.before_line > heading_position:
                tables.append(table)
            table_cursor += 1
        raws.append(RawSection(candidate, lines[candidate.index + 1 : end], tables))
    return raws


def _select_real_sections(raws: list[RawSection], want_sub: bool) -> list[RawSection]:
    kept = []
    for index, raw in enumerate(raws):
        candidate = raw.candidate
        if candidate.uncertain:
            continue
        if (
            want_sub
            and candidate.code
            and not raw.tables
            and not raw.body
            and index + 1 < len(raws)
        ):
            following = raws[index + 1].candidate
            if (
                following.level > candidate.level
                and following.code
                and following.code.startswith(f"{candidate.code}.")
            ):
                continue
        kept.append(raw)

    # A run of at least four nearly empty headings is a contents list.
    body_lengths = {
        raw: max(char_count(_join_lines(raw.body)), MIN_BODY_CHARS if raw.tables else 0)
        for raw in kept
    }
    in_contents = set()
    index = 0
    while index < len(kept):
        end = index
        while end < len(kept) and body_lengths[kept[end]] < EMPTY_BODY_CHARS:
            end += 1
        if end - index >= 4:
            in_contents.update(kept[index:end])
        index = max(end, index + 1)

    # Compare duplicates within this product only. Numbered sections favor the
    # later occurrence unless it is nearly empty and the earlier one has body text.
    def identity(raw: RawSection) -> tuple[str | None, str]:
        return raw.candidate.code, re.sub(r"[^a-z0-9]", "", _normalise_heading(raw.candidate.name))

    real = [raw for raw in kept if raw not in in_contents]
    winners = {}
    for raw in real:
        key = identity(raw)
        previous = winners.get(key)
        if previous is None:
            winners[key] = raw
        elif raw.candidate.code is not None:
            if not (
                body_lengths[raw] < EMPTY_BODY_CHARS and body_lengths[previous] >= MIN_BODY_CHARS
            ):
                winners[key] = raw
        elif body_lengths[raw] >= body_lengths[previous]:
            winners[key] = raw
    return [raw for raw in real if winners[identity(raw)] is raw]


def _make_sections(
    raws: list[RawSection], lines: list[Line], used: set[int]
) -> list[PositionedSection]:
    sections = []
    used_names = set()
    for raw in raws:
        heading = lines[raw.candidate.index]
        heading_line_indices = list(range(heading.source_index, heading.source_end + 1))
        body_line_indices = [
            index for line in raw.body for index in range(line.source_index, line.source_end + 1)
        ]
        used.update(heading_line_indices)
        used.update(body_line_indices)
        preview = build_preview(raw.body, raw.tables) if raw.tables else None
        content = preview_text(preview) if preview is not None else _join_lines(raw.body)
        title = _tidy_name(raw.candidate.name)
        name = title
        if name.lower() in used_names:
            name = _truncate(f"{name} ({raw.candidate.code or '2'})", 200)
        used_names.add(name.lower())
        length = char_count(content)
        warnings = []
        if preview is None and length < MIN_BODY_CHARS:
            warnings.append("No text was found under this heading.")
        if length > LONG_SECTION_CHARS:
            warnings.append(
                f"Very long ({length:,} characters). "
                "Check where it ends: a following heading may not have been recognised."
            )
        pages = [
            heading.page,
            *(line.page for line in raw.body),
            *(table.page for table in raw.tables),
        ]
        section = {
            "section_code": raw.candidate.code,
            "section_name": name,
            "content": content,
            "page_start": min(pages),
            "page_end": max(pages),
            "char_count": length,
            "warnings": warnings,
            "source_title": title,
            "heading_line_indices": heading_line_indices,
            "body_line_indices": body_line_indices,
            "table_indices": [table.table_index for table in raw.tables],
        }
        if preview is not None:
            section["preview_blocks"] = preview
        sections.append((heading.source_index, section))
    return sections


def _split_prescribing_part(
    lines: list[Line],
    page_count: int,
    granularity: Granularity,
    anchors: list[TableAnchor],
    used: set[int],
    include_remaining: bool,
) -> Split:
    notes = []
    lines = _drop_contents_lines(lines)
    text_chars = sum(char_count(line.text) for line in lines)
    if page_count > 0 and text_chars < 150 * page_count:
        notes.append(_LOW_TEXT_NOTE)

    candidates = _find_candidates(lines)
    numbered_top = sum(
        candidate.level == 1 and candidate.code is not None and not candidate.uncertain
        for candidate in candidates
    )
    if numbered_top >= 3:
        candidates = [candidate for candidate in candidates if candidate.code is not None]
    smpc = any(
        candidate.level == 2
        and re.match(r"therapeutic indications|posology", _normalise_heading(candidate.name), re.I)
        for candidate in candidates
    )
    want_sub = granularity == "sub" or (granularity == "auto" and smpc)
    chosen = [
        candidate
        for candidate in candidates
        if candidate.level == 1 or want_sub or candidate.uncertain
    ]
    single_with_content = len(chosen) == 1 and (
        include_remaining
        or any(table.before_line > lines[chosen[0].index].source_index for table in anchors)
    )
    if len(chosen) < 2 and not single_with_content:
        if text_chars >= 150 * max(page_count, 1):
            notes.append(
                "No standard PI headings were found (for example “Indications and Usage”). "
                "This may be a leaflet or an unusual layout — add the sections by hand."
            )
        return Split("none", False, [], notes)

    raws = _raw_sections(lines, chosen, anchors)
    if sum(char_count(line.text) for line in lines[: chosen[0].index]) > 400:
        notes.append("Text before the first heading is available for review.")
    sections = _make_sections(_select_real_sections(raws, want_sub), lines, used)
    layout = (
        "numbered"
        if numbered_top >= 3 or any(candidate.code is not None for candidate in chosen)
        else "named"
    )
    return Split(layout, want_sub, sections, notes)


def split_document(
    lines: list[Line],
    page_count: int,
    granularity: Granularity,
    anchors: list[TableAnchor],
    include_remaining: bool,
    *,
    review_source: list[Line] | None = None,
) -> DocumentSplit:
    parts = _document_parts(lines)
    body_indices = {line.source_index for line in _strip_furniture(lines, page_count)}
    used = set()
    review_context = {}
    notes = {}
    prescribing = []
    multi_product = sum(part.kind == "prescribing" and bool(part.label) for part in parts) > 1
    for index, part in enumerate(parts):
        if part.kind != "prescribing":
            if review_source is not None:
                for line in part.lines:
                    for source_index in range(line.source_index, line.source_end + 1):
                        review_context[source_index] = part.kind
            continue
        start = part.lines[0].source_index
        end = parts[index + 1].lines[0].source_index if index + 1 < len(parts) else float("inf")
        part_anchors = [table for table in anchors if start < table.before_line <= end]
        filtered = [line for line in part.lines if line.source_index in body_indices]
        split = _split_prescribing_part(
            filtered, page_count, granularity, part_anchors, used, include_remaining
        )
        if multi_product and part.label:
            for _, section in split.sections:
                section["document_part"] = part.label
        prescribing.append(split)
        for note in split.notes:
            if len(parts) == 1 or "very little text" not in note:
                notes[note] = None

    if not lines:
        notes[_LOW_TEXT_NOTE] = None
    elif not prescribing:
        notes[
            "No prescribing sections were recognized. Other document text is available for review."
        ] = None

    sections = [section for split in prescribing for section in split.sections]
    totals = Counter(section["section_name"].lower() for _, section in sections)
    used_names = set()
    for _, section in sections:
        name = section["section_name"]
        document_part = section.get("document_part")
        suffix = (
            f" ({_truncate(document_part, 116)})"
            if document_part and totals[name.lower()] > 1
            else ""
        )
        label = _truncate(name, 200 - char_count(suffix)) + suffix
        unique = label
        number = 2
        while unique.lower() in used_names:
            unique = f"{_truncate(label, 190)} ({number})"
            number += 1
        section["section_name"] = unique
        used_names.add(unique.lower())

    if any(split.layout == "numbered" for split in prescribing):
        layout = "numbered"
    else:
        layout = "named" if sections else "none"
    review_blocks = (
        _preserve_review_text(review_source, used, review_context)
        if review_source is not None
        else []
    )
    return DocumentSplit(
        layout,
        any(split.used_subsections for split in prescribing),
        sections,
        list(notes),
        review_blocks,
        used,
    )
