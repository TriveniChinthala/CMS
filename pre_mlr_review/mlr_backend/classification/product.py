"""The promoted product's identity (brand + molecule names).

Extracted as part of the single document classification call (no separate LLM
request — the document content is already in that prompt). Source documents
are not reliably named after the product (e.g. TRASTUBIO's source files are
named ``TRZ_...``), so retrieval scoping uses these names to discover which
source documents in the RAG actually mention the product.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class ProductNames:
    """The promoted product's brand and molecule names."""

    brands: list[str] = field(default_factory=list)
    molecules: list[str] = field(default_factory=list)

    def all_names(self) -> list[str]:
        """All distinct names, brands first (order preserved)."""
        out: list[str] = []
        seen: set[str] = set()
        for name in [*self.brands, *self.molecules]:
            key = name.casefold()
            if key and key not in seen:
                seen.add(key)
                out.append(name)
        return out

    def merged_with(self, other: ProductNames) -> ProductNames:
        """Union of two extractions, order-preserving and case-insensitive."""
        return ProductNames(
            brands=_dedupe([*self.brands, *other.brands]),
            molecules=_dedupe([*self.molecules, *other.molecules]),
        )


def product_from_payload(value: Any) -> ProductNames:
    """Build :class:`ProductNames` from a parsed JSON ``product`` value.

    Tolerant: anything that is not ``{"brand_names": [...], "molecule_names":
    [...]}`` yields empty lists.
    """
    if not isinstance(value, dict):
        return ProductNames()
    return ProductNames(
        brands=_clean_names(value.get("brand_names")),
        molecules=_clean_names(value.get("molecule_names")),
    )


def _clean_names(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return _dedupe(
        " ".join(item.split())
        for item in value
        if isinstance(item, str)
    )


def _dedupe(names: Any) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for name in names:
        key = name.casefold()
        if len(name) >= 3 and key not in seen:
            seen.add(key)
            out.append(name)
    return out
