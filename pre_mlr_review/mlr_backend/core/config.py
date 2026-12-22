"""Environment-driven configuration."""

from __future__ import annotations

from functools import lru_cache

# pyrefly: ignore [missing-import]
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict, YamlConfigSettingsSource

from mlr_backend.core.enums import SourceDoc


class Settings(BaseSettings):
    """All runtime configuration, loaded from environment / ``.env``.

    The LLM provider is auto-selected at client-build time: Azure is used when
    ``azure_openai_api_key`` is set, otherwise plain OpenAI.
    """

    model_config = SettingsConfigDict(env_file=".env", extra="ignore", yaml_file="config/settings.yaml")

    # --- LLM ---
    llm_provider: str = "auto"          # auto | azure | openai
    openai_api_key: str | None = None
    azure_openai_api_key: str | None = None
    azure_openai_endpoint: str | None = None
    azure_openai_deployment: str | None = None
    azure_openai_api_version: str = "2024-06-01"
    # General / classification model (the stronger one). ``check_model`` is the
    # cheaper model for the high-volume per-sentence check calls; empty reuses
    # ``llm_model``.
    llm_model: str = "gpt-5.4-mini"
    check_model: str = ""
    # LLM call retries are handled by the OpenAI/Azure SDK (exponential backoff).
    llm_max_retries: int = 2
    # Retries for our other external calls (RAG, classifier service, Veeva):
    # count, base wait (seconds), exponential backoff multiplier, and a cap on
    # the per-retry wait. backoff=1.0 = fixed interval; 2.0 = double each retry.
    request_max_retries: int = 2
    request_retry_wait_seconds: float = 2.0
    request_retry_backoff: float = 2.0
    request_retry_max_wait: float = 30.0

    # --- Classification ---
    # Which engine classifies content: "llm" | "hybrid" | "biobert" | "service"
    classifier_backend: str = "llm"
    classifier_base_url: str = "http://localhost:8090"
    classifier_timeout_seconds: float = 300.0
    # Engine the remote service should use: "llm" | "setfit" | "biobert".
    classifier_engine: str = "llm"
    # Local BioBERT model settings
    biobert_model_path: str = "models/biobert_classifier"
    # Path to per-label threshold file (used by hybrid_biobert and biobert backends).
    # If relative, resolved from the working directory at startup.
    biobert_thresholds_path: str = "models/biobert_classifier/thresholds.json"
    # Legacy uniform-threshold fallback (used only when thresholds.json is absent)
    biobert_threshold: float = 0.5
    # Seed sent on the classification LLM call for best-effort reproducibility
    # (same document -> same grouping). Set to null/empty to disable.
    classification_seed: int | None = 42
    # Seed used for all agent check LLM calls (per-sentence verdicts, evidence
    # retrieval queries, etc.) for best-effort reproducibility.  Set to None to
    # disable.  Uses the same value as ``classification_seed`` by default so a
    # single setting controls the entire review.
    check_seed: int | None = 42

    # --- RAG (rag-builder / DMS retrieve-only) ---
    # IKM deployments historically used RAG_BUILDER_* names.  Accept those
    # names (and the newer IKM_* names) without requiring a secrets migration.
    rag_base_url: str = Field(
        default="http://localhost:8088",
        validation_alias=AliasChoices("IKM_BASE_URL", "RAG_BUILDER_BASE_URL", "RAG_BASE_URL"),
    )
    rag_auth_user: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IKM_USERNAME", "RAG_BUILDER_USERNAME", "RAG_AUTH_USER"),
    )
    rag_auth_password: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IKM_PASSWORD", "RAG_BUILDER_PASSWORD", "RAG_AUTH_PASSWORD"),
    )
    rag_repository_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("IKM_REPOSITORY_ID", "RAG_BUILDER_REPOSITORY_ID", "RAG_REPOSITORY_ID"),
    )
    rag_default_collection: str = "MlrSourceDocs"
    rag_timeout_seconds: float = 60.0
    # Chunks retrieved per query. Lower = fewer input tokens per check.
    # OPTIMIZATION: Get from .env (default 5, was hardcoded to 2)
    rag_top_k: int = 5
    # HTTP read timeout (seconds) for each RAG retrieve call.
    # OPTIMIZATION: Increased to 30s to handle slow network without retry loops
    rag_timeout: float = 30.0
    # Cap per-chunk character length in agent prompts (snippet window around key terms)
    # OPTIMIZATION: Reduced from 600 → 350 chars to save ~40% tokens while preserving key info
    rag_max_chunk_chars: int = 350
    # Bound concurrent source-document retrievals within one review. Individual
    # source collections can still be fetched in parallel for faster checks.
    # OPTIMIZATION: Increased to handle more parallel RAG calls
    max_concurrent_retrievals: int = 8
    # DEPRECATED (no longer used after removing prefetch): Max simultaneous RAG
    # requests during the bulk prefetch phase. RAG queries are now fetched lazily
    # during agent execution with automatic deduplication via CachingRagClient.
    rag_prefetch_max_concurrent: int = 5
    # Retry cap specifically for RAG HTTP calls. Lower than the generic
    # request_max_retries to minimize wait time during agent execution.
    # OPTIMIZATION: Set to 0 - RAG failures should fast-fail, timeout handles slow responses
    rag_max_retries: int = 0

    # Product-scoped retrieval: restrict evidence to source documents that
    # actually mention the promoted brand/molecule (content-based discovery).
    rag_product_scope: bool = True
    rag_probe_top_k: int = 10

    # Each source-document type lives in its own RAG collection (ingested via
    # rag-builder's upload API with the matching ``collection_name``).
    rag_collection_csr: str = "MlrCsr"
    rag_collection_label: str = "MlrLabel"
    rag_collection_claims: str = "MlrClaims"
    rag_collection_literature: str = "MlrLiterature"
    rag_collection_brand_guidelines: str = "MlrBrandGuidelines"
    rag_collection_regulations: str = "MlrRegulations"
    rag_collection_privacy_policy: str = "MlrPrivacyPolicy"
    rag_collection_rights: str = "MlrRights"
    rag_collection_ip_rights: str = "MlrIpRights"

    # --- Veeva Vault (server-side pull endpoint) ---
    vault_dns: str | None = None
    vault_api_version: str = "v24.1"
    vault_user: str | None = None
    vault_pwd: str | None = None
    vault_client_id: str | None = None
    vault_session_id: str | None = None

    # --- Orchestration ---
    # OPTIMIZATION: Increased to 32 for better parallelism (agents are I/O bound)
    max_concurrent_checks: int = 32
    near_duplicate_similarity_threshold: float = 0.95

    # --- OCR / PDF Extraction ---
    # Which extraction backend: "auto" (smart routing), "unstructured",
    # "pdfplumber", or "paddleocr" (forced). Default "auto" uses conservative
    # detection to route clearly scanned PDFs to PaddleOCR, others to the
    # existing unstructured → pdfplumber path.
    ocr_backend: str = "auto"
    # PaddleOCR GPU usage (explicit opt-in; CPU is the default and fully supported)
    paddleocr_use_gpu: bool = False
    # Conservative threshold: chars/page below which a page is "image-only"
    ocr_text_density_threshold: int = 40
    # Fraction of image-only pages required to classify doc as "scanned"
    ocr_scanned_page_ratio: float = 0.7
    # Dry-run mode: log routing decision only, never call PaddleOCR
    ocr_dry_run: bool = False

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls,
        init_settings,
        env_settings,
        dotenv_settings,
        file_secret_settings,
    ):
        return (
            init_settings,
            env_settings,        # OS env wins
            dotenv_settings,     # then .env (secrets / overrides)
            file_secret_settings,
            YamlConfigSettingsSource(settings_cls),  # committed defaults, lowest priority
        )

    def veeva_configured(self) -> bool:
        """True if enough Veeva config is present to pull documents."""
        return bool(
            self.vault_dns
            and (self.vault_session_id or (self.vault_user and self.vault_pwd))
        )

    # --- Storage ---
    db_path: str = "mlr_reviews.db"
    upload_dir: str = "uploads"
    # Postgres DSN. When set, job state + the immutable audit log live in
    # Postgres (and audit writes are mandatory); when unset, SQLite + an
    # in-memory audit double are used (local/dev/tests). Secret -> .env only.
    database_url: str | None = None
    # Whether the app creates tables/indexes at startup. Set False in production
    # where the schema is provisioned externally (db/schema.sql) and the app
    # role deliberately does NOT own audit_log (so it cannot run DDL on it).
    db_auto_init: bool = True

    # --- API ---
    # CORS allowlist. "*" exposes the API to any origin (open public API);
    # otherwise a comma-separated list of allowed origins.
    cors_allow_origins: str = "*"

    # --- Logging ---
    log_level: str = "INFO"
    log_file: str | None = None

    def cors_origins(self) -> list[str]:
        """Parse ``cors_allow_origins`` into a list (``["*"]`` for open access)."""
        value = (self.cors_allow_origins or "*").strip()
        if value == "*":
            return ["*"]
        return [origin.strip() for origin in value.split(",") if origin.strip()]

    def rag_collections(self) -> dict[SourceDoc, str]:
        """Map each source-doc type to its RAG collection name."""
        return {
            SourceDoc.CSR: self.rag_collection_csr,
            SourceDoc.LABEL: self.rag_collection_label,
            SourceDoc.CLAIMS: self.rag_collection_claims,
            SourceDoc.LITERATURE: self.rag_collection_literature,
            SourceDoc.BRAND_GUIDELINES: self.rag_collection_brand_guidelines,
            SourceDoc.REGULATIONS: self.rag_collection_regulations,
            SourceDoc.PRIVACY_POLICY: self.rag_collection_privacy_policy,
            SourceDoc.RIGHTS: self.rag_collection_rights,
            SourceDoc.IP_RIGHTS: self.rag_collection_ip_rights,
        }


@lru_cache
def get_settings() -> Settings:
    """Return a cached ``Settings`` instance."""
    return Settings()
