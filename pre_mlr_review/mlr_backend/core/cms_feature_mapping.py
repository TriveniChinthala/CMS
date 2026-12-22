"""Centralized CMS Feature to Checklist and Agent Mapping Registry.

Implements the requirement:
CMS Feature -> CMS Item ID -> Checklist / Check ID -> Existing Specialized Agent.

Source of Truth:
- pre_mlr_review/mapping/generated/cms_item_mapping.json (108 CMS integration checks)
- pre_mlr_review/mlr_backend/agents/checklist_registry.json (484 checklist items & 57 agents)
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import json
import logging
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from mlr_backend.agents.base import CheckAgent
from mlr_backend.agents.checklist_registry import ChecklistItem, load_registry as load_checklist_registry
from mlr_backend.agents.registry import get_agents, load_all_agents
from mlr_backend.core.cms_mapping import KNOWN_PROVIDERS, _find_premlr_root, load_cms_108_mapping
from mlr_backend.core.enums import MaterialType

logger = logging.getLogger(__name__)


class CmsFeatureMappingError(Exception):
    """Base exception for CMS feature mapping errors."""
    pass


class UnknownProviderError(CmsFeatureMappingError):
    """Raised when an unknown CMS provider name is requested."""
    pass


class UnknownCheckItemError(CmsFeatureMappingError):
    """Raised when an item number is not found in the CMS mapping."""
    pass


@dataclass(frozen=True)
class CmsFeatureCheckLink:
    """Unified link establishing:
    CMS Feature/Provider -> CMS Item ID -> Checklist Item / Check ID -> Specialized Agent.
    """

    # CMS Item Mapping fields (source: cms_item_mapping.json)
    item_number: int
    item_class: str            # 'A', 'B', 'C', 'D'
    providers: tuple[str, ...] # e.g. ('pi_document',)
    payload_path: str
    pre_mlr_action: str
    not_configured_rule: str
    dependency: str

    # Checklist Registry fields (source: checklist_registry.json)
    review_area: str           # 'Medical', 'Legal', 'Regulatory', 'Marketing'
    agent_id: str              # e.g. 'MED-G01', 'LEG-R-DISCLAIMERS-CONTRACT'
    check_group: str           # e.g. '1. Indication & Patient Population Accuracy'
    sub_check: str             # e.g. '1.1 Indication Alignment'
    requirement_text: str      # e.g. 'Is the indication stated exactly as approved...'
    validation_type: str       # 'GROUND TRUTH-DEPENDENT' | 'RULE-BASED'
    material_types: tuple[str, ...]

    def applies_to_material(self, material_type: MaterialType | str) -> bool:
        """Check if this checklist item applies to the given material type."""
        val = material_type.value if hasattr(material_type, "value") else str(material_type).lower()
        return val in self.material_types


class CmsFeatureMappingRegistry:
    """Centralized registry connecting CMS providers/features to checklist checks and agents."""

    def __init__(
        self,
        links: Dict[int, CmsFeatureCheckLink],
        record_only_links: Optional[Dict[int, CmsFeatureCheckLink]] = None,
    ):
        self._links = links
        self._record_only_links = record_only_links or {}

        # Build reverse index: provider -> list of links (108 links)
        self._by_provider: Dict[str, List[CmsFeatureCheckLink]] = {}
        # Build reverse index: agent_id -> list of links
        self._by_agent_id: Dict[str, List[CmsFeatureCheckLink]] = {}
        # Build reverse index: item_class -> list of links
        self._by_class: Dict[str, List[CmsFeatureCheckLink]] = {}

        for link in self._links.values():
            for p in link.providers:
                self._by_provider.setdefault(p, []).append(link)
            self._by_agent_id.setdefault(link.agent_id, []).append(link)
            self._by_class.setdefault(link.item_class, []).append(link)

        # Build reverse index for all 146 links
        self._all_by_provider: Dict[str, List[CmsFeatureCheckLink]] = {}
        for link in list(self._links.values()) + list(self._record_only_links.values()):
            for p in link.providers:
                self._all_by_provider.setdefault(p, []).append(link)

    def __len__(self) -> int:
        return len(self._links)

    def get_link(self, item_number: int) -> Optional[CmsFeatureCheckLink]:
        """Look up unified link by item_number (1 to 484)."""
        return self._links.get(item_number) or self._record_only_links.get(item_number)

    def require_link(self, item_number: int) -> CmsFeatureCheckLink:
        """Look up unified link or raise UnknownCheckItemError."""
        link = self.get_link(item_number)
        if link is None:
            raise UnknownCheckItemError(f"Checklist item #{item_number} is not part of the 146 CMS mapped checks.")
        return link

    def all_links(self) -> List[CmsFeatureCheckLink]:
        """Return all 108 mapped checks sorted deterministically by item_number."""
        return sorted(self._links.values(), key=lambda l: l.item_number)

    def all_146_links(self) -> List[CmsFeatureCheckLink]:
        """Return all 146 checks (108 field-based + 38 record-only)."""
        combined = {**self._links, **self._record_only_links}
        return sorted(combined.values(), key=lambda l: l.item_number)

    def get_record_only_links(self) -> List[CmsFeatureCheckLink]:
        """Return the 38 Class D record-only checks."""
        return sorted(self._record_only_links.values(), key=lambda l: l.item_number)

    def get_items_for_provider(self, provider_name: str, include_record_only: bool = False) -> List[CmsFeatureCheckLink]:
        """Return all links for a given CMS provider."""
        if provider_name not in KNOWN_PROVIDERS:
            raise UnknownProviderError(
                f"Unknown CMS provider '{provider_name}'. Must be one of: {sorted(KNOWN_PROVIDERS)}"
            )
        lookup = self._all_by_provider if include_record_only else self._by_provider
        return list(lookup.get(provider_name, []))

    def get_items_for_providers(self, providers: Iterable[str], include_record_only: bool = False) -> List[CmsFeatureCheckLink]:
        """Return distinct links for a collection of CMS providers."""
        seen_numbers: Set[int] = set()
        result: List[CmsFeatureCheckLink] = []
        for p in providers:
            for link in self.get_items_for_provider(p, include_record_only=include_record_only):
                if link.item_number not in seen_numbers:
                    seen_numbers.add(link.item_number)
                    result.append(link)
        return sorted(result, key=lambda l: l.item_number)

    def get_applicable_checks(
        self,
        material_type: MaterialType | str,
        providers: Optional[Iterable[str]] = None,
        include_record_only: bool = False,
    ) -> List[CmsFeatureCheckLink]:
        """Return checks applicable to material_type, optionally filtered by providers.

        Ensures ONLY relevant checks are selected, adhering to requirement 2 & 4.
        """
        if include_record_only:
            base_pool = self.all_146_links() if providers is None else self.get_items_for_providers(providers, include_record_only=True)
        else:
            base_pool = self.all_links() if providers is None else self.get_items_for_providers(providers, include_record_only=False)
        return [c for c in base_pool if c.applies_to_material(material_type)]

    def get_agent_ids_for_applicable_checks(
        self,
        material_type: MaterialType | str,
        providers: Optional[Iterable[str]] = None,
    ) -> List[str]:
        """Return unique agent IDs (e.g. ['MED-G01', 'LEG-R-DISCLAIMERS-CONTRACT'])

        for the checks applicable to the material type and providers.
        """
        checks = self.get_applicable_checks(material_type, providers)
        agent_ids = sorted(set(c.agent_id for c in checks))
        return agent_ids

    def instantiate_agents_for_ids(self, agent_ids: Iterable[str]) -> List[CheckAgent]:
        """Instantiate only the specialized agents matching the given planned agent IDs.

        Reuses the existing 57 agents without duplicate agent creation.
        """
        load_all_agents()
        all_agents = get_agents()
        target_set = set(agent_ids)

        selected: List[CheckAgent] = []
        for agent in all_agents:
            # Check either agent.checklist_id (e.g. 'MED-G01') or agent.id
            cid = getattr(agent, "checklist_id", None)
            if cid in target_set or agent.id in target_set:
                selected.append(agent)

        selected.sort(key=lambda a: a.id)
        return selected


@lru_cache(maxsize=1)
def load_feature_mapping_registry(
    mapping_path: Optional[Path | str] = None,
) -> CmsFeatureMappingRegistry:
    """Load and join cms_item_mapping.json with checklist_registry.json.

    Single cached source of truth.
    """
    cms_mapping = load_cms_108_mapping(mapping_path)
    chk_registry = load_checklist_registry()
    chk_items_by_num = {i.item_number: i for i in chk_registry.items}

    links: Dict[int, CmsFeatureCheckLink] = {}

    for item in cms_mapping.all_items():
        chk = chk_items_by_num.get(item.item_number)
        if chk is None:
            raise CmsFeatureMappingError(
                f"CMS 108 item #{item.item_number} not found in 484 checklist_registry!"
            )

        links[item.item_number] = CmsFeatureCheckLink(
            item_number=item.item_number,
            item_class=item.item_class,
            providers=tuple(item.providers),
            payload_path=item.payload_path,
            pre_mlr_action=item.pre_mlr_action,
            not_configured_rule=item.not_configured_rule,
            dependency=item.dependency,
            review_area=chk.review_area,
            agent_id=chk.agent_id,
            check_group=chk.check_group,
            sub_check=chk.sub_check,
            requirement_text=chk.text,
            validation_type=chk.validation_type,
            material_types=tuple(chk.material_types),
        )

    logger.info("CmsFeatureMappingRegistry initialized with %d linked items", len(links))

    # Load 38 Class D record-only items from full cms_mapping.json
    full_mapping_path = _find_premlr_root().joinpath("mapping", "generated", "cms_mapping.json")
    record_only_links: Dict[int, CmsFeatureCheckLink] = {}
    if full_mapping_path.exists():
        try:
            with open(full_mapping_path, "r", encoding="utf-8") as f:
                full_data = json.load(f)
            for item in full_data.get("items", []):
                num = item.get("item_number")
                if num and num not in links and item.get("class") == "D":
                    chk = chk_items_by_num.get(num)
                    if chk is not None:
                        cms_srcs = item.get("cms_sources", [])
                        provs = []
                        for src in cms_srcs:
                            src_lower = src.lower()
                            if any(k in src_lower for k in ("esignature", "lifecycle", "retention", "audit", "translation", "version")):
                                provs.append("document_lifecycle_and_re_review")
                            elif any(k in src_lower for k in ("asset_rights", "privacy_consent")):
                                provs.append("asset_rights_and_metadata")
                            elif "claim" in src_lower:
                                provs.append("claims_library")
                            elif any(k in src_lower for k in ("brief", "campaign")):
                                provs.append("briefs_and_campaigns")
                            elif "document" in src_lower:
                                provs.append("document_metadata")
                            elif "pi" in src_lower:
                                provs.append("pi_document")
                        if not provs:
                            provs = ["document_metadata"]

                        record_only_links[num] = CmsFeatureCheckLink(
                            item_number=num,
                            item_class="D",
                            providers=tuple(sorted(set(provs))),
                            payload_path=f"cms_context.record_only.{num}",
                            pre_mlr_action=item.get("usable_level", "Record check only"),
                            not_configured_rule="needs_review (record check only; manual review required)",
                            dependency=item.get("depends_on", "record_only"),
                            review_area=chk.review_area,
                            agent_id=chk.agent_id,
                            check_group=chk.check_group,
                            sub_check=chk.sub_check,
                            requirement_text=chk.text,
                            validation_type=chk.validation_type,
                            material_types=tuple(chk.material_types),
                        )
            logger.info("Loaded %d Class D record-only links for comprehensive 146 audit", len(record_only_links))
        except Exception as e:
            logger.warning("Could not load supplementary Class D record-only items: %s", e)

    return CmsFeatureMappingRegistry(links, record_only_links)

