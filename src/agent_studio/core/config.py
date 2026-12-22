from pathlib import Path
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class WorkerRetryPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    max_attempts: int = Field(default=3, ge=1, le=25)
    initial_seconds: float = Field(default=5, ge=0, le=86400, allow_inf_nan=False)
    max_seconds: float = Field(default=60, ge=0, le=86400, allow_inf_nan=False)

    @model_validator(mode="after")
    def _validate_delay_range(self) -> "WorkerRetryPolicy":
        if self.initial_seconds > self.max_seconds:
            raise ValueError("Worker retry max_seconds must be at least initial_seconds")
        return self

    def delay_after(self, attempt: int) -> float:
        return min(self.initial_seconds * 2 ** (attempt - 1), self.max_seconds)


DEFAULT_WORKER_RETRY = WorkerRetryPolicy()


class DispatchPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    outbox_lease_seconds: int = Field(default=30, ge=1, le=86400)
    pickup_timeout_seconds: int = Field(default=300, ge=1, le=86400)
    reconcile_interval_seconds: int = Field(default=30, ge=1, le=86400)


DEFAULT_DISPATCH = DispatchPolicy()


class WorkerHealthPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    queued_age_seconds: int = Field(default=600, ge=1, le=604800)
    outbox_age_seconds: int = Field(default=120, ge=1, le=604800)
    dlq_depth_threshold: int = Field(default=1, ge=1)
    completion_dlq_depth_threshold: int = Field(default=1, ge=1)
    check_interval_seconds: int = Field(default=60, ge=1, le=86400)


class Settings(BaseSettings):
    """All configuration comes from environment variables (prefix AGENT_STUDIO_)."""

    model_config = SettingsConfigDict(env_prefix="AGENT_STUDIO_", env_file=".env", extra="ignore")

    env: Literal["local", "dev", "staging", "prod"] = "local"
    log_level: str = "INFO"

    # Storage. Local reads from a folder. S3 uses a configured bucket and prefix.
    storage_backend: Literal["local", "s3"] = "local"
    local_storage_root: Path = Path("local_data")
    s3_bucket: str | None = None
    s3_prefix: str = "agent-studio/"

    # Job storage and transport are optional for local tool development.
    database_url: SecretStr | None = None
    sqs_request_queue_url: str | None = None
    sqs_dead_letter_queue_url: str | None = None
    sqs_response_queue_url: str | None = None
    sqs_response_dead_letter_queue_url: str | None = None
    worker_retry: WorkerRetryPolicy = DEFAULT_WORKER_RETRY
    dispatch: DispatchPolicy = DEFAULT_DISPATCH
    worker_health: WorkerHealthPolicy = WorkerHealthPolicy()
    anthropic_api_key: SecretStr | None = None
    anthropic_model_aliases: dict[str, str] = Field(default_factory=dict)

    cms_api_token: SecretStr | None = Field(default=None, min_length=32)
    job_api_workflow_files: list[Path] = Field(default_factory=list)
    job_api_allow_stub_tools: bool = False
    job_api_max_body_bytes: int = Field(default=1_048_576, ge=1, le=8_388_608)


def get_settings() -> Settings:
    return Settings()


class SharedWorkerDatabaseSettings(BaseSettings):
    """Shared login and tenant settings, usable independently of AWS provisioning."""

    model_config = SettingsConfigDict(
        env_prefix="AGENT_STUDIO_SHARED_",
        env_file=".env",
        extra="ignore",
        hide_input_in_errors=True,
    )

    regular_review_only_pi_approved: bool = False
    regular_validated_pi_approved: bool = False
    regular_harvest_approved: bool = False
    cms_completion_url: str | None = None
    cms_completion_secret: SecretStr | None = None
    regular_tenant_id: int | None = Field(default=None, gt=0)
    regular_new_jobs_since: AwareDatetime | None = None
    database_url: SecretStr
    worker_id: str = Field(default="cms-transport-test", min_length=1, max_length=128)

    @model_validator(mode="after")
    def _validate_completion(self) -> "SharedWorkerDatabaseSettings":
        if bool(self.cms_completion_url) != bool(self.cms_completion_secret):
            raise ValueError("Configure both the CMS completion origin and scoped secret")
        if self.cms_completion_url:
            from agent_studio.core.exceptions import ToolConfigError
            from agent_studio.worker.cms_completion_client import completion_endpoint

            try:
                completion_endpoint(self.cms_completion_url, self.cms_completion_secret.get_secret_value())
            except ToolConfigError as exc:
                raise ValueError(str(exc)) from None
        if self.regular_harvest_approved and not self.cms_completion_url:
            raise ValueError("Regular Harvest requires the pinned CMS completion transport")
        return self


class SharedWorkerSettings(SharedWorkerDatabaseSettings):
    """Explicit startup settings for the shared CMS transport service."""

    isolated_test: bool = False
    regular_enabled: bool = False
    aws_account_id: str | None = Field(default=None, pattern=r"^[0-9]{12}$")
    request_queue_url: str
    response_queue_url: str | None = None
    completion_mode: Literal["sqs", "database"] = "sqs"
    aws_endpoint_url: str | None = None
    aws_region: str = Field(pattern=r"^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$")
    source_bucket: str
    source_prefix_templates: tuple[str, ...] = Field(min_length=1)
    artifact_bucket: str
    artifact_prefix: str = "artifacts/"
    isolated_artifacts: bool = False
    isolated_pi_validation_candidate: bool = False
    isolated_rich_pi_candidate: bool = False
    # Local activation of the decisions recorded for local integration (B1-B5).
    # Each switch works only under isolated_test, which already requires a loopback
    # cms_agent_*_test or as013a_shared* database.
    isolated_provider_binding: bool = False
    isolated_harvest_candidate: bool = False
    isolated_result_hash: bool = False
    isolated_human_approval: bool = False
    isolated_active_cancellation: bool = False
    max_snapshot_bytes: int = Field(default=8 * 1024 * 1024, ge=1, le=8 * 1024 * 1024)
    max_input_bytes: int = Field(default=128 * 1024 * 1024, ge=1, le=128 * 1024 * 1024)
    max_artifact_bytes: int = Field(default=16 * 1024 * 1024, ge=1, le=128 * 1024 * 1024)
    wait_seconds: int = Field(default=2, ge=0, le=5)
    visibility_seconds: int = Field(default=30, ge=10, le=43_200)
    lease_seconds: int = Field(default=60, ge=3, le=3600)
    heartbeat_seconds: float = Field(default=15, gt=0, allow_inf_nan=False)
    recovery_seconds: float = Field(default=30, gt=0, le=3600)
    response_seconds: float = Field(default=2, gt=0, le=3600)
    shutdown_seconds: float = Field(default=30, gt=0, le=600)
    retry: WorkerRetryPolicy = DEFAULT_WORKER_RETRY
    response_retry: WorkerRetryPolicy = DEFAULT_WORKER_RETRY

    @model_validator(mode="after")
    def _validate_transport(self) -> "SharedWorkerSettings":
        if self.heartbeat_seconds >= self.lease_seconds:
            raise ValueError("Heartbeat interval must be shorter than the database lease")
        if not self.response_queue_url and self.completion_mode != "database":
            raise ValueError("SQS completion requires a shared response queue")
        if self.response_queue_url and self.request_queue_url.rstrip("/") == self.response_queue_url.rstrip("/"):
            raise ValueError("Use distinct shared request and response queues")
        if self.regular_enabled:
            if self.isolated_test or self.aws_endpoint_url or not all((self.regular_tenant_id, self.regular_new_jobs_since, self.aws_account_id)):
                raise ValueError("Regular transport requires a tenant, job start boundary and AWS account, without isolated endpoints")
            if any((self.isolated_artifacts, self.isolated_pi_validation_candidate,
                    self.isolated_rich_pi_candidate, self.isolated_provider_binding,
                    self.isolated_harvest_candidate, self.isolated_result_hash,
                    self.isolated_human_approval, self.isolated_active_cancellation)):
                raise ValueError("Isolated features cannot be enabled on regular transport")
            if self.regular_validated_pi_approved and not self.regular_review_only_pi_approved:
                raise ValueError("Validated PI requires the approved PI extractor release")
        elif self.regular_review_only_pi_approved or self.regular_validated_pi_approved or self.regular_harvest_approved or (self.cms_completion_url and not self.isolated_test):
            raise ValueError("Regular feature releases and non-isolated CMS completion require regular transport")
        elif self.isolated_test and not self.aws_endpoint_url:
            raise ValueError("Isolated transport requires an explicit loopback endpoint")
        if any(
            prefix.split("/").count("{tenant}") != 1
            or "{" in prefix.replace("{tenant}", "")
            or "}" in prefix.replace("{tenant}", "")
            or not prefix.endswith("/")
            for prefix in self.source_prefix_templates
        ):
            raise ValueError("Source prefixes require one tenant segment and a trailing slash")
        return self
