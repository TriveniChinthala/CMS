import asyncio
from contextlib import closing
from hashlib import sha256

from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    ConnectionClosedError,
    ConnectionError,
    IncompleteReadError,
    ReadTimeoutError,
)

from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import RetryableStorageError, StorageError


def _transient(exc: BotoCoreError | ClientError) -> bool:
    if isinstance(exc, ClientError):
        code = exc.response.get("Error", {}).get("Code")
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
        return (
            status in {408, 429}
            or 500 <= status <= 599
            or code
            in {
                "RequestTimeout",
                "RequestTimeoutException",
                "SlowDown",
                "Throttling",
                "ThrottlingException",
            }
        )
    return isinstance(
        exc, (ConnectionClosedError, ConnectionError, IncompleteReadError, ReadTimeoutError)
    )


def _validate_key(key: str) -> None:
    if (
        "\\" in key
        or any(part in {".", ".."} or not part.strip() for part in key.split("/"))
        or any(ord(char) < 32 or ord(char) == 127 for char in key)
    ):
        raise StorageError("Invalid S3 object key")


class S3Storage:
    """Read documents and write execution artifacts within one configured S3 prefix."""

    def __init__(self, client, bucket: str, prefix: str) -> None:
        self._client = client
        self._bucket = bucket
        prefix = prefix.removesuffix("/")
        _validate_key(prefix)
        self._prefix = f"{prefix}/"

    async def read_document(self, ref: DocumentRef) -> bytes:
        _validate_key(ref.object_key)
        if not ref.object_key.startswith(self._prefix):
            raise StorageError("S3 document key is outside the configured prefix")
        return await asyncio.to_thread(self._read_document, ref)

    def _read_document(self, ref: DocumentRef) -> bytes:
        params = {"Bucket": self._bucket, "Key": ref.object_key}
        if ref.version_id is not None:
            params["VersionId"] = ref.version_id
        try:
            response = self._client.get_object(**params)
            with closing(response["Body"]) as body:
                data = body.read()
        except (BotoCoreError, ClientError) as exc:
            if isinstance(exc, ClientError) and exc.response.get("Error", {}).get("Code") in {
                "NoSuchKey",
                "NoSuchVersion",
                "404",
            }:
                raise StorageError("S3 document or requested version was not found") from None
            if _transient(exc):
                raise RetryableStorageError("Could not read the S3 document") from None
            raise StorageError("Could not read the S3 document") from None

        if ref.sha256 is not None and sha256(data).hexdigest() != ref.sha256.lower():
            raise StorageError("S3 document SHA-256 does not match its reference")
        return data

    async def write_artifact(
        self, execution_id: str, name: str, data: bytes, content_type: str
    ) -> str:
        if "/" in execution_id:
            raise StorageError("Artifact execution ID must be a single key segment")
        _validate_key(execution_id)
        _validate_key(name)
        key = f"{self._prefix}artifacts/{execution_id}/{name}"
        try:
            await asyncio.to_thread(
                self._client.put_object,
                Bucket=self._bucket,
                Key=key,
                Body=data,
                ContentType=content_type,
            )
        except (BotoCoreError, ClientError) as exc:
            if _transient(exc):
                raise RetryableStorageError("Could not write the S3 artifact") from None
            raise StorageError("Could not write the S3 artifact") from None
        return key
