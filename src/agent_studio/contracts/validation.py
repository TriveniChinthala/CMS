"""Output validation report. Validation is technical, never medical or regulatory approval."""

from enum import StrEnum

from pydantic import Field, computed_field

from agent_studio.contracts.base import ContractModel


class Severity(StrEnum):
    ERROR = "error"
    WARNING = "warning"


class ValidationIssue(ContractModel):
    severity: Severity
    code: str
    message: str
    ref: str | None = Field(default=None, description="Offending section, claim or block id")


class ValidationReport(ContractModel):
    issues: list[ValidationIssue] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def passed(self) -> bool:
        return not any(i.severity == Severity.ERROR for i in self.issues)
