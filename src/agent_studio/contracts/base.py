"""Base class for every shared contract and tool payload."""

from pydantic import BaseModel, ConfigDict


class ContractModel(BaseModel):
    """Strict model: unknown fields are rejected so contracts cannot drift silently."""

    model_config = ConfigDict(extra="forbid")
