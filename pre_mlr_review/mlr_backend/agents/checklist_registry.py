"""The 484-item MLR checklist and its 57 planned agents, loaded as data.

``checklist_registry.json`` is generated from
``documents/MLR_Agent_Consolidation_57agents.xlsx`` by
``scripts/build_checklist_registry.py`` and is the single source of truth for
checklist item numbers, wording, applicability and agent grouping.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from mlr_backend.core.enums import MaterialType

_REGISTRY_PATH = Path(__file__).with_name("checklist_registry.json")


@dataclass(frozen=True)
class ChecklistItem:
    """One numbered checklist requirement."""

    item_number: int
    review_area: str
    agent_id: str
    check_group: str
    sub_check: str
    text: str
    validation_type: str
    applicable_material: str
    material_types: tuple[str, ...]

    def applies_to(self, material_type: MaterialType) -> bool:
        """True when this item applies to the material under review."""
        return material_type.value in self.material_types


@dataclass(frozen=True)
class PlannedAgent:
    """One of the 57 agents the checklist is grouped into."""

    agent_id: str
    review_area: str
    kind: str  # "grounded" | "rule"
    source_docs: tuple[str, ...]
    check_groups: str
    theme: str


@dataclass(frozen=True)
class ChecklistRegistry:
    """All checklist items plus the planned agents, keyed by agent id."""

    items: tuple[ChecklistItem, ...]
    agents: dict[str, PlannedAgent]

    def items_for(self, agent_id: str) -> list[ChecklistItem]:
        """The items assigned to ``agent_id``, in item-number order."""
        return [i for i in self.items if i.agent_id == agent_id]


@lru_cache(maxsize=1)
def load_registry() -> ChecklistRegistry:
    """Load (once) the checklist registry shipped next to this module."""
    data = json.loads(_REGISTRY_PATH.read_text(encoding="utf-8"))
    items = tuple(
        ChecklistItem(**{**i, "material_types": tuple(i["material_types"])}) for i in data["items"]
    )
    agents = {
        a["agent_id"]: PlannedAgent(**{**a, "source_docs": tuple(a["source_docs"])})
        for a in data["agents"]
    }
    return ChecklistRegistry(items=items, agents=agents)
