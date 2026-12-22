"""Shared services injected into every check agent."""

from __future__ import annotations

from dataclasses import dataclass, field

from mlr_backend.core.config import Settings
from mlr_backend.llm.client import LLMClient
from mlr_backend.rag.client import RagClient


@dataclass
class Services:
    """Dependencies an agent may use during ``run``."""

    llm: LLMClient
    rag: RagClient
    settings: Settings
    # Cheaper model for the high-volume per-sentence check calls. Falls back to
    # ``llm`` when unset (tests, or check_model not configured).
    check_llm: LLMClient | None = None
    # Review-level seed forwarded to all agent LLM calls for best-effort
    # reproducibility (same document -> same verdicts across reruns).
    # Derived from settings.check_seed at review start; None disables seeding.
    check_seed: int | None = None

