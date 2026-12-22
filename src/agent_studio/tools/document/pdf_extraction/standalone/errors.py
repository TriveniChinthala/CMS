"""Errors and recoverable extraction failures from the standalone PDF Reader."""


class UnreadablePdfError(RuntimeError):
    """The input is not a PDF or requires a password."""


RECOVERABLE = (
    OSError,
    RuntimeError,
    ValueError,
    TypeError,
    ImportError,
    LookupError,
    AttributeError,
    KeyError,
    IndexError,
)
