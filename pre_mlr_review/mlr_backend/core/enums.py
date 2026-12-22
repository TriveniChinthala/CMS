"""Shared enums, kept in their own module to avoid circular imports."""

from __future__ import annotations

from enum import Enum


class MaterialType(str, Enum):
    """The five promotional material types supported in this build."""

    DETAIL_AID = "detail_aid"
    APPROVED_EMAIL = "approved_email"
    WEBPAGE = "webpage"
    PATIENT_LEAFLET = "patient_leaflet"
    CONFERENCE_POSTER = "conference_poster"


class SourceDoc(str, Enum):
    """Source-document types a check agent can validate against (via the RAG)."""

    CSR = "csr"                       # Clinical Study Report
    LABEL = "label"                   # Approved Prescribing Information / SmPC
    CLAIMS = "claims"                 # Approved claims library
    LITERATURE = "literature"         # Published peer-reviewed papers
    BRAND_GUIDELINES = "brand_guidelines"
    REGULATIONS = "regulations"       # FDA/EMA/PMDA regulatory guidelines
    IP_RIGHTS = "ip_rights"
    PRIVACY_POLICY = "privacy_policy" # Privacy policies and data protection documents
    RIGHTS = "rights"                 # Rights, permissions, and authorization documents
    NONE = "none"                     # No external source needed



class ReviewScope(str, Enum):
    """Which review areas to run for a review request.

    ``ALL`` runs every registered check; the others restrict the run to a single
    review area (matched against each agent's ``review_area``).
    """

    ALL = "all"
    MEDICAL = "medical"
    LEGAL = "legal"
    REGULATORY = "regulatory"
    MARKETING = "marketing"


class CheckStatus(str, Enum):
    """Outcome of a single check agent."""

    PASS = "pass"
    FAIL = "fail"
    NEEDS_REVIEW = "needs_review"
    NOT_APPLICABLE = "not_applicable"  # No relevant content found for this check
    ERROR = "error"


class JobStatus(str, Enum):
    """Lifecycle state of a review job."""

    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
