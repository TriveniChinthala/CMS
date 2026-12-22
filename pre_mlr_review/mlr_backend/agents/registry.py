"""Agent registry — the extensibility mechanism.

``load_all_agents`` builds the 57 checklist agents from the checklist registry
(see ``planned_agents``) and registers them with ``register_agent``. The
orchestrator and the ``/checks`` endpoint then enumerate the registered agents.
"""

from __future__ import annotations

import logging

from mlr_backend.agents.base import CheckAgent
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType, ReviewScope

log = logging.getLogger(__name__)

_REGISTRY: list[type[CheckAgent]] = []

# Guard so load_all_agents() is a true no-op on subsequent calls.
_AGENTS_LOADED: bool = False


def register_agent(cls: type[CheckAgent]) -> type[CheckAgent]:
    """Class decorator: add a :class:`CheckAgent` subclass to the registry.

    Idempotent - re-importing a module will not create duplicate entries
    because we guard against the same class object appearing twice.

    Usage::

        @register_agent
        class MyCheck(GroundedCheckAgent):
            ...
    """
    if cls not in _REGISTRY:
        _REGISTRY.append(cls)
        log.debug("Registered agent: %s (%s)", cls.id, cls.__qualname__)
    return cls


def load_all_agents() -> None:
    """Build and register the 57 checklist agents. Idempotent.

    The function is safe to call multiple times; subsequent calls are no-ops
    so startup code (e.g. FastAPI lifespan) can call it unconditionally.
    """
    global _AGENTS_LOADED  # noqa: PLW0603
    if _AGENTS_LOADED:
        return

    # The 57 checklist agents, built from the checklist registry.
    from mlr_backend.agents.planned_agents import register_planned_agents

    register_planned_agents()
    _AGENTS_LOADED = True
    log.info("Agent registry ready: %d agent(s) registered.", len(_REGISTRY))


def get_agents() -> list[CheckAgent]:
    """Instantiate and return one of every registered agent.

    Each call returns fresh instances so agents remain stateless across runs.
    Calls :func:`load_all_agents` automatically to guarantee all modules
    have been imported.
    """
    load_all_agents()
    return [cls() for cls in _REGISTRY]


def get_agents_for(
    material_type: MaterialType,
    scope: ReviewScope = ReviewScope.ALL,
) -> list[CheckAgent]:
    """Return agents applicable to ``material_type`` and within ``scope``.

    ``scope`` restricts the run to a single review area (medical / legal /
    regulatory); :attr:`ReviewScope.ALL` keeps every applicable agent. The scope
    is matched case-insensitively against each agent's ``review_area``.

    Uses the same fresh-instantiation strategy as :func:`get_agents`.
    
    .. deprecated::
        Use :func:`get_relevant_agents` for content-aware agent selection.
        This function is retained for backward compatibility only.
    """
    load_all_agents()
    agents = [
        cls()
        for cls in _REGISTRY
        if material_type in cls.applicable_material_types
        and (scope is ReviewScope.ALL or cls.review_area.lower() == scope.value)
    ]
    # Sort by agent ID for deterministic execution order
    agents.sort(key=lambda agent: agent.id)
    return agents


def get_relevant_agents(
    detected_groups: set[Group],
    material_type: MaterialType,
    scope: ReviewScope = ReviewScope.ALL,
) -> list[CheckAgent]:
    """Return agents relevant to detected content groups.
    
    This is the content-aware agent selection function that filters agents
    based on the actual content groups present in the document.
    
    Selection logic:
        1. Get all agents for material_type and scope (existing filtering)
        2. Sort agents by ID for deterministic execution order
        3. Keep agents where:
           - agent.always_run is True (e.g., red flags, quality checks), OR
           - agent.target_groups intersects with detected_groups
    
    Args:
        detected_groups: Set of content groups classified in the document
        material_type: Document type (detail aid, email, etc.)
        scope: Review domain filter (medical, legal, regulatory, all)
    
    Returns:
        List of instantiated agents relevant to the document content.
        Typically reduces from ~18 to ~6-7 agents per review.
    
    Example:
        >>> detected = {Group.EFFICACY_CLAIM, Group.SAFETY_INFORMATION}
        >>> agents = get_relevant_agents(detected, MaterialType.DETAIL_AID, ReviewScope.MEDICAL)
        >>> # Returns only agents that check efficacy/safety + always-run agents
    
    See Also:
        - :func:`get_agents_for` - Legacy function without content filtering
        - :class:`CheckAgent` - Base class with always_run and target_groups
    """
    load_all_agents()
    # Step 1: Get all potentially applicable agents (existing logic)
    all_candidates = [
        cls()
        for cls in _REGISTRY
        if material_type in cls.applicable_material_types
        and (scope is ReviewScope.ALL or cls.review_area.lower() == scope.value)
    ]
    
    # Step 2: Sort candidates by agent ID to ensure deterministic execution order
    all_candidates.sort(key=lambda agent: agent.id)
    
    # Step 3: Filter by content relevance
    relevant = []
    for agent in all_candidates:
        # Always-run agents (red flags, quality checks)
        if getattr(agent, 'always_run', False):
            relevant.append(agent)
            log.debug("[%s] Selected (always_run=True)", agent.id)
            continue
        
        # Content-specific agents (check target_groups intersection)
        if hasattr(agent, 'target_groups') and agent.target_groups:
            if agent.target_groups & detected_groups:
                relevant.append(agent)
                matching_groups = agent.target_groups & detected_groups
                log.debug(
                    "[%s] Selected (groups match: %s)", 
                    agent.id,
                    ', '.join(g.value for g in matching_groups)
                )
    
    log.info(
        "Selected %d/%d agents for detected groups: %s",
        len(relevant), len(all_candidates),
        ', '.join(sorted(g.value for g in detected_groups)) if detected_groups else "none"
    )
    
    return relevant
