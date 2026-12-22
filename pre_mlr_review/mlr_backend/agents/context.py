"""Per-review context shared (read-only) by all check agents."""

from __future__ import annotations

from dataclasses import dataclass

from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType


@dataclass(frozen=True)
class TextLocation:
    """Location metadata for a text occurrence."""
    page: int
    bbox: tuple[float, float, float, float] | None = None


class ReviewContext:
    """Immutable view of one review's classified content, queryable by group.

    Content is held as a ``group -> verbatim texts`` map for the whole document
    (no per-block segmentation). Each check reads only the groups it validates.
    
    Optionally tracks text locations (page, bbox) for cross-page deduplication
    and reporting via ``_text_locations``.
    """

    def __init__(
        self,
        material_type: MaterialType,
        document_name: str,
        groups: dict[Group, list[str]],
        *,
        style_facts: list[str] | None = None,
        text_locations: dict[str, list[TextLocation]] | None = None,
        cms_context: dict | None = None,
        applicable_item_numbers: set[int] | None = None,
    ) -> None:
        self.material_type = material_type
        self.document_name = document_name
        self._groups = groups
        self.style_facts = list(style_facts or [])
        # Maps normalized text -> list of locations where it appears
        self._text_locations = text_locations or {}
        self.cms_context = cms_context or {}
        self.applicable_item_numbers = applicable_item_numbers

    def texts_for(self, *groups: Group) -> list[str]:
        """Return the verbatim texts across the given ``groups`` (de-duplicated).

        Groups are iterated in canonical (sorted by value) order for
        deterministic prompt construction; text order within each group is
        preserved as-is from the classified document.
        """
        out: list[str] = []
        seen: set[str] = set()
        for group in sorted(groups, key=lambda g: g.value):
            for text in self._groups.get(group, []):
                if text not in seen:
                    seen.add(text)
                    out.append(text)
        return out
    
    def get_locations(self, text: str) -> list[TextLocation]:
        """Return all page/bbox locations where this text appears."""
        return list(self._text_locations.get(text, []))

    def texts_by_group(self, *groups: Group) -> dict[Group, list[str]]:
        """Return a ``{group: texts}`` map for the given groups (non-empty only).

        Groups are iterated in canonical (sorted by value) order so that prompt
        and RAG-query construction is deterministic across runs; text order
        within each group is preserved from the classified document.
        """
        result: dict[Group, list[str]] = {}
        for group in sorted(groups, key=lambda g: g.value):
            texts = self._groups.get(group)
            if texts:
                result[group] = list(texts)
        return result

    def group_counts(self) -> dict[str, int]:
        """Return a ``{group_value: count}`` map for the report summary."""
        return {g.value: len(texts) for g, texts in self._groups.items() if texts}

    def groups_map(self) -> dict[str, list[str]]:
        """Return the full ``{group_value: texts}`` map for the report."""
        return {g.value: list(texts) for g, texts in self._groups.items() if texts}

    def with_group(self, group: Group, texts: list[str]) -> "ReviewContext":
        """A copy of this context with ``texts`` added under ``group``."""
        groups = dict(self._groups)
        groups[group] = list(texts)
        return ReviewContext(
            self.material_type, self.document_name, groups,
            style_facts=self.style_facts,
            text_locations=self._text_locations,
            cms_context=self.cms_context,
            applicable_item_numbers=self.applicable_item_numbers,
        )
