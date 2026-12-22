from __future__ import annotations

import pytest

from mlr_backend.core import prompts


def test_load_prompt_reads_file_and_caches():
    text = prompts.load_prompt("VERSION")
    assert text.isdigit()
    assert prompts.load_prompt("VERSION") is text  # cached -> same object


def test_load_prompt_missing_raises():
    with pytest.raises(FileNotFoundError):
        prompts.load_prompt("does_not_exist")


def test_prompt_version_returns_version_string():
    assert prompts.prompt_version().isdigit()


from mlr_backend.agents.base import build_assessment_system_prompt


def test_assessment_system_prompt_unchanged_shape():
    out = build_assessment_system_prompt("specialising in X", "Verify Y.")
    assert "Rules for content_assessments:" in out
    assert '"content_assessments"' in out
    assert out.startswith(
        "You are a senior pharmaceutical Medical, Legal, and Regulatory (MLR) reviewer."
    )
    assert out.rstrip().endswith(
        "For THIS check, you specialise specialising in X. Verify Y."
    )
