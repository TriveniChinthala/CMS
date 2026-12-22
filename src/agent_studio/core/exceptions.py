from agent_studio.contracts.base import ContractModel


class AgentStudioError(Exception):
    """Base class for all expected Agent Studio errors."""


class RetryableError(AgentStudioError):
    """A transient failure a later worker attempt may resolve."""


class ErrorPayload(ContractModel):
    code: str
    message: str
    retryable: bool = False


class ToolError(AgentStudioError):
    code = "TOOL_ERROR"
    retryable = False

    def __init__(
        self, message: str, *, code: str | None = None, retryable: bool | None = None
    ) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code
        if retryable is not None:
            self.retryable = retryable

    def to_payload(self) -> ErrorPayload:
        return ErrorPayload(code=self.code, message=self.message, retryable=self.retryable)

    def to_dict(self) -> dict[str, object]:
        return self.to_payload().model_dump()


class DuplicateToolError(ToolError, ValueError):
    code = "DUPLICATE_TOOL"


class InvalidToolError(ToolError, ValueError):
    code = "INVALID_TOOL"


class ToolNotFoundError(ToolError, KeyError):
    code = "TOOL_NOT_FOUND"


class ToolValidationError(ToolError):
    code = "TOOL_VALIDATION_ERROR"


class ToolConfigError(ToolValidationError):
    code = "TOOL_CONFIG_ERROR"


class ToolInputError(ToolValidationError):
    code = "TOOL_INPUT_ERROR"


class ToolOutputError(ToolValidationError):
    code = "TOOL_OUTPUT_ERROR"


class RetryableToolOutputError(ToolOutputError, RetryableError):
    retryable = True


class TransientToolError(ToolError, RetryableError):
    code = "TRANSIENT_TOOL_ERROR"
    retryable = True


class ToolTimeoutError(TransientToolError):
    code = "TOOL_TIMEOUT"


class ToolRateLimitError(TransientToolError):
    code = "TOOL_RATE_LIMIT"


class ToolProviderError(ToolError):
    code = "TOOL_PROVIDER_ERROR"


class ToolAuthError(ToolError):
    code = "TOOL_AUTH_ERROR"


class StorageError(AgentStudioError):
    pass


class RetryableStorageError(StorageError, RetryableError):
    pass


class WorkflowSpecError(AgentStudioError):
    pass


class WorkflowExecutionError(AgentStudioError):
    pass


class WorkflowCancelled(AgentStudioError):
    """Stop at a safe boundary after observing a durable cancellation request."""


class RetryableWorkflowError(WorkflowExecutionError, RetryableError):
    pass


class JobSubmissionConflict(AgentStudioError):
    pass


class WorkflowPublishConflict(AgentStudioError):
    pass
