"""Claim contracts. A claim is only a candidate: identifying it says nothing about support."""

from enum import StrEnum

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentWarning


class ClaimType(StrEnum):
    EFFICACY = "efficacy"
    SAFETY = "safety"
    DOSAGE = "dosage"
    COMPARATIVE = "comparative"
    OTHER = "other"


class Claim(ContractModel):
    claim_id: str
    claim_text: str
    claim_type: ClaimType = ClaimType.OTHER
    page_number: int = Field(ge=1)
    source_block_ids: list[str] = Field(min_length=1)
    source_quote: str = Field(description="Verbatim text from the source document")
    review_required: bool = True
    review_reasons: list[str] = Field(default_factory=list)


class ClaimExtractionResult(ContractModel):
    document_id: str
    claims: list[Claim]
    warnings: list[DocumentWarning] = Field(default_factory=list)


class CmsClaimType(StrEnum):
    """Verified Claims Library types from CMS backend/src/services/ai/claims-harvest.ts."""

    EFFICACY = "efficacy"
    SAFETY = "safety"
    MECHANISM = "mechanism"
    PATIENT_POPULATION = "patient_population"
    COMPARATIVE = "comparative"
    ECONOMIC = "economic"


class CmsClaimCategory(StrEnum):
    """Verified Claim categories from CMS backend/src/services/ai/claims-harvest.ts."""

    EFFICACY = "efficacy"
    SAFETY = "safety"
    DOSAGE = "dosage"
    ADMINISTRATION = "administration"
    INDICATION = "indication"
    CONTRAINDICATION = "contraindication"
    TREATMENT_DURATION = "treatment_duration"
    PATIENT_POPULATION = "patient_population"
    AGE_RESTRICTION = "age_restriction"
    CLINICAL_STUDY = "clinical_study"
    COMPARATIVE = "comparative"
    PRODUCT_CHARACTERISTIC = "product_characteristic"
    STORAGE_HANDLING = "storage_handling"
    ECONOMIC = "economic"
