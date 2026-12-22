import re
from contextlib import contextmanager

from agent_studio.core.exceptions import RetryableError

_CONNECTION_SQLSTATES = {"08006", "57P01", "57P02", "57P03"}
# libpq can report a transport failure before receiving a server SQLSTATE.
_TRANSPORT_FAILURE = re.compile(
    r"^(?:connection failed: )?(?:connection to server at .+? failed: )?"
    r"(?:connection refused|connection reset by peer|connection timed out|"
    r"server closed the connection unexpectedly)\b",
    re.IGNORECASE | re.MULTILINE,
)


@contextmanager
def _retry_postgres_connection_errors(message: str):
    try:
        from psycopg import OperationalError
        from psycopg.errors import ConnectionTimeout
    except ImportError:
        OperationalError = None

    if OperationalError is None:
        # The worker runner also supports stores without the optional PostgreSQL dependency.
        yield
        return

    try:
        yield
    except OperationalError as exc:
        if (
            isinstance(exc, ConnectionTimeout)
            or exc.sqlstate in _CONNECTION_SQLSTATES
            or (exc.sqlstate is None and _TRANSPORT_FAILURE.search(str(exc)))
        ):
            raise RetryableError(message) from exc
        raise
