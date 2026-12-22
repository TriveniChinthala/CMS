"""Pydantic input, config, and output models for `safety_check`."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import NormalizedDocument
from agent_studio.contracts.section import Section


class SafetyInputItem(ContractModel):
    source_ref: str
    text: str
    page_number: int | None = Field(default=None, ge=1)
    block_id: str | None = None


class SafetyCheckConfig(ContractModel):
    detect_email: bool = True
    detect_phone: bool = True
    detect_ssn: bool = True
    detect_payment_card: bool = True
    detect_secret_tokens: bool = True
    custom_patterns: dict[str, str] = Field(
        default_factory=dict,
        description="Optional map of rule_id -> regex for tenant-configured sensitive identifiers.",
    )
    fail_on_severities: list[Literal["low", "medium", "high"]] = Field(
        default_factory=lambda: ["medium", "high"]
    )
    use_llm_check: bool = False
    require_llm_when_enabled: bool = False
    model_alias: str = Field(default="default-small", min_length=1)
    max_tokens: int = Field(default=1024, ge=1, le=8192)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)


class SafetyCheckInput(ContractModel):
    document_id: str | None = None
    text: str | None = None
    texts: list[str] | None = None
    items: list[SafetyInputItem] | None = None
    document: NormalizedDocument | None = None
    sections: list[Section] | None = None

    @model_validator(mode="after")
    def _require_any_content(self) -> SafetyCheckInput:
        if (
            self.text is None
            and self.texts is None
            and self.items is None
            and self.document is None
            and self.sections is None
        ):
            raise ValueError("Provide one of `text`, `texts`, `items`, `document`, or `sections`")
        return self


class SafetyFlag(ContractModel):
    rule_id: str
    category: str
    severity: Literal["low", "medium", "high"]
    source_ref: str
    page_number: int | None = None
    block_id: str | None = None
    redacted_preview: str = Field(
        description="Masked preview; never contains full sensitive value."
    )
    reason: str


class SafetyCheckOutput(ContractModel):
    document_id: str | None = None
    safe: bool
    assessment: Literal["safe", "flagged", "unsafe"]
    flags: list[SafetyFlag] = Field(default_factory=list)
    items_checked: int = Field(default=0, ge=0)
    llm_checked: bool = False
    limitations: list[str] = Field(default_factory=list)
