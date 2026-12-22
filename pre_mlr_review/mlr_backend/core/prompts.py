"""Load externalized prompt text from the committed ``prompts/`` directory.

Prompts live outside source code so they can be edited and version-controlled
(via git) without code changes. Files are read once and cached.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

# Repo root: this file is mlr_backend/core/prompts.py -> parents[2] is the root.
_PROMPTS_DIR = Path(__file__).resolve().parents[2] / "prompts"


@lru_cache(maxsize=None)
def load_prompt(name: str) -> str:
    """Return the text of ``prompts/{name}.md`` (or ``prompts/{name}`` if it has
    no suffix), stripped of a trailing newline. Cached; raises FileNotFoundError
    if the file is missing (fail fast at startup, not mid-review)."""
    candidate = _PROMPTS_DIR / name
    if not candidate.exists():
        candidate = _PROMPTS_DIR / f"{name}.md"
    return candidate.read_text(encoding="utf-8").rstrip("\n")


def prompt_version() -> str:
    """The current prompt-set version (contents of ``prompts/VERSION``)."""
    return load_prompt("VERSION")
