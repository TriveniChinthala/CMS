"""Locate bar charts drawn from PDF paths and positioned text."""

from __future__ import annotations

import re
from collections.abc import Sequence
from statistics import median

import pymupdf

from ..document import BBox

MIN_BARS = 3
NUMERIC_LABEL = re.compile(r"[+−-]?\d+(?:[.,]\d+)*\s*%?")


def find_bar_charts(
    page: pymupdf.Page,
    drawings: Sequence[dict],
    page_box: BBox,
    tables: Sequence[BBox],
) -> list[tuple[BBox, list[str]]]:
    """Find repeated bars on a shared baseline and include nearby chart labels."""
    fills: list[BBox] = []
    rules: list[BBox] = []
    for drawing in drawings:
        if drawing.get("rect") is None:
            continue
        if drawing.get("fill") is not None and drawing.get("fill_opacity", 1) > 0:
            items = drawing["items"]
            rectangles = [BBox.from_rect(item[1]) for item in items if item[0] == "re"]
            boxes = (
                rectangles if len(rectangles) == len(items) else [BBox.from_rect(drawing["rect"])]
            )
            fills.extend(
                box
                for box in boxes
                if box.overlap_ratio(page_box) >= 0.95
                and not any(box.overlap_ratio(table) >= 0.5 for table in tables)
            )
        if "s" in drawing.get("type", ""):
            for item in drawing["items"]:
                if item[0] == "l":
                    start, end = item[1:3]
                    rules.append(
                        BBox(
                            min(start.x, end.x),
                            min(start.y, end.y),
                            max(start.x, end.x),
                            max(start.y, end.y),
                        )
                    )

    if len(fills) < MIN_BARS:
        return []

    text = page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT)
    labels = [
        (BBox(*line["bbox"]), "".join(span["text"] for span in line["spans"]).strip())
        for block in text["blocks"]
        for line in block.get("lines", [])
    ]

    charts: list[tuple[BBox, list[str]]] = []
    for horizontal in (False, True):
        area = _orient(page_box, horizontal)
        marks = [_orient(box, horizontal) for box in fills]
        axes = [_orient(box, horizontal) for box in rules]
        lines = [(_orient(box, horizontal), label) for box, label in labels if label]
        for bars in _bar_groups(marks, area):
            result = _chart_bounds(bars, axes, lines, area)
            if result is None:
                continue
            bounds, chart_labels = result
            if horizontal:
                bounds = BBox(-bounds.y1, bounds.x0, -bounds.y0, bounds.x1)
            if any(table.overlap_ratio(bounds) >= 0.5 for table in tables):
                continue
            if any(bounds.overlap_ratio(other) >= 0.7 for other, _ in charts):
                continue
            charts.append((bounds, chart_labels))
    return charts


def _orient(box: BBox, horizontal: bool) -> BBox:
    """Map horizontal bars to the same geometry as upward vertical bars."""
    if horizontal:
        return BBox(box.y0, -box.x1, box.y1, -box.x0)
    return box


def _bar_groups(marks: Sequence[BBox], page: BBox) -> list[list[BBox]]:
    possible = sorted(
        (
            box
            for box in marks
            if 3 <= box.width <= page.width * 0.15
            and max(5, box.width * 0.4) <= box.height <= page.height * 0.8
        ),
        key=lambda box: (box.y1, box.x0),
    )
    bands: list[list[BBox]] = []
    for box in possible:
        if bands and box.y1 - bands[-1][0].y1 <= max(2.0, box.width * 0.1):
            bands[-1].append(box)
        else:
            bands.append([box])

    groups: list[list[BBox]] = []
    for band in bands:
        if len(band) < MIN_BARS:
            continue
        runs: list[list[BBox]] = [[]]
        for box in sorted(band, key=lambda mark: (mark.x0, -mark.height)):
            if not runs[-1]:
                runs[-1].append(box)
                continue
            last = runs[-1][-1]
            narrow, wide = sorted((box.width, last.width))
            overlap = min(box.x1, last.x1) - max(box.x0, last.x0)
            if overlap >= narrow * 0.8:
                if box.height > last.height:
                    runs[-1][-1] = box
            elif wide <= narrow * 2 and box.x0 - last.x1 <= wide * 3:
                runs[-1].append(box)
            else:
                runs.append([box])
        groups.extend(run for run in runs if len(run) >= MIN_BARS)
    return groups


def _chart_bounds(
    bars: Sequence[BBox],
    rules: Sequence[BBox],
    labels: Sequence[tuple[BBox, str]],
    page: BBox,
) -> tuple[BBox, list[str]] | None:
    plot = BBox.union_all(bars)
    assert plot is not None
    thickness = median(bar.width for bar in bars)
    baseline = median(bar.y1 for bar in bars)
    label_window = BBox(
        plot.x0 - thickness * 2.5,
        plot.y0 - thickness * 4.25,
        plot.x1 + thickness * 1.25,
        plot.y1 + thickness * 1.3,
    )
    nearby_labels = [(box, text) for box, text in labels if box.overlap_ratio(label_window) >= 0.95]
    baselines = [
        rule
        for rule in rules
        if abs(rule.y1 - baseline) <= max(2, thickness * 0.12)
        and rule.height <= 2
        and rule.width >= thickness * 2
        and label_window.x0 <= rule.x0 < rule.x1 <= label_window.x1
        and rule.x0 < plot.x1
        and rule.x1 > plot.x0
    ]
    numbers = [box for box, text in nearby_labels if NUMERIC_LABEL.fullmatch(text)]
    labelled_tips = sum(
        any(
            _aligned_with_bar(box, bar) and -thickness * 0.25 <= bar.y0 - box.y1 <= thickness
            for box in numbers
        )
        for bar in bars
    )
    ticks = sum(box.x1 <= plot.x0 and plot.y0 <= box.y1 <= plot.y1 + thickness for box in numbers)
    categories = sum(
        any(
            _aligned_with_bar(box, bar) and baseline - 2 <= box.y0 <= baseline + thickness
            for box, _ in nearby_labels
        )
        for bar in bars
    )
    bars_on_axis = sum(
        any(rule.x0 <= (bar.x0 + bar.x1) / 2 <= rule.x1 for rule in baselines) for bar in bars
    )
    if labelled_tips < MIN_BARS and not (
        bars_on_axis >= MIN_BARS and ticks >= 2 and categories >= 2
    ):
        return None

    bounds = BBox.union_all([plot, *baselines, *(box for box, _ in nearby_labels)])
    assert bounds is not None
    margin = max(2.0, thickness * 0.18)
    padded = BBox(bounds.x0 - margin, bounds.y0 - margin, bounds.x1 + margin, bounds.y1 + margin)
    return padded.intersection(page), [text for _, text in nearby_labels]


def _aligned_with_bar(label: BBox, bar: BBox) -> bool:
    center = (label.x0 + label.x1) / 2
    return bar.x0 - bar.width * 0.2 <= center <= bar.x1 + bar.width * 0.2
