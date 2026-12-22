import asyncio
import re
from base64 import b64encode
from collections.abc import Callable, Iterator
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
from uuid import UUID

from botocore.exceptions import BotoCoreError, ClientError
from pydantic import ValidationError

from agent_studio.adapters.aws_clients import is_aws_transient as _transient
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.async_io import finish_blocking_call
from agent_studio.core.exceptions import RetryableStorageError, StorageError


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


def _cms_key(key: str) -> None:
    # C07 rejects traversal/URL forms in addition to the legacy segment rules.
    if (
        not isinstance(key, str)
        or ".." in key
        or len(key.encode("utf-8")) > 1024
        or any(char in key for char in ":%?#")
    ):
        raise StorageError("Invalid CMS S3 object key")
    _validate_key(key)


def validate_cms_s3_scope(
    tenant_id: int,
    source_bucket: str,
    source_prefixes: tuple[str, ...],
    artifact_bucket: str,
    artifact_prefix: str,
) -> None:
    for bucket in (source_bucket, artifact_bucket):
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket) or ".." in bucket:
            raise StorageError("Invalid configured CMS S3 bucket")
    for prefix in source_prefixes:
        if not prefix.endswith("/") or str(tenant_id) not in prefix.split("/"):
            raise StorageError("Configured source namespace must scope the tenant")
        _cms_key(prefix.removesuffix("/"))
    _cms_key(artifact_prefix.removesuffix("/"))


@dataclass(frozen=True)
class FrozenInputReference:
    bucket: str
    region: str
    aws_version_id: str
    byte_length: int


def _document_inputs(value) -> Iterator[DocumentRef]:
    if isinstance(value, list):
        for item in value:
            yield from _document_inputs(item)
    elif isinstance(value, dict):
        if "object_key" in value:
            try:
                yield DocumentRef.model_validate(value)
            except ValidationError:
                raise StorageError("Invalid canonical document reference") from None
        else:
            for item in value.values():
                yield from _document_inputs(item)


def _matches_document(ref: DocumentRef, record: dict) -> bool:
    if record["storage"].get("object_key") != ref.object_key:
        return False
    if record.get("kind") == "cms_asset":
        identifier, revision = record.get("document_id"), record.get("document_version_id")
    elif record.get("kind") == "cms_pi_document":
        identifier, revision = record.get("pi_document_id"), record.get("pi_version")
    else:
        return False
    return (
        type(identifier) is int
        and identifier > 0
        and str(identifier) == ref.document_id
        and (str(revision) if revision is not None else None) == ref.version_id
    )


class CmsS3Storage:
    """C07 per-job storage with the isolated D02 S3 version extension."""

    def __init__(
        self,
        client,
        *,
        tenant_id: int,
        job_id: str,
        manifest: dict,
        source_bucket: str,
        source_prefixes: tuple[str, ...],
        artifact_bucket: str,
        artifact_prefix: str,
        max_input_bytes: int,
        max_artifact_bytes: int,
        artifact_claim: Callable[[], bool] | None = None,
        expected_bucket_owner: str | None = None,
    ) -> None:
        if type(tenant_id) is not int or tenant_id <= 0 or str(UUID(job_id)) != job_id:
            raise StorageError("Trusted CMS tenant and execution are required")
        validate_cms_s3_scope(
            tenant_id, source_bucket, source_prefixes, artifact_bucket, artifact_prefix
        )
        self._client = client
        self._job_id = job_id
        self._artifact_bucket = artifact_bucket
        self._prefix = f"{artifact_prefix.removesuffix('/')}/{tenant_id}/{job_id}/"
        self._max_input_bytes = max_input_bytes
        self._max_artifact_bytes = max_artifact_bytes
        self._artifact_claim = artifact_claim
        self._owner = {"ExpectedBucketOwner": expected_bucket_owner} if expected_bucket_owner else {}
        self._references = {}

        inputs, records = manifest.get("inputs"), manifest.get("references")
        if (
            not isinstance(inputs, dict)
            or not isinstance(records, list)
            or any(
                not isinstance(record, dict) or not isinstance(record.get("storage"), dict)
                for record in records
            )
        ):
            raise StorageError("Invalid CMS input manifest")
        for ref in _document_inputs(inputs):
            _cms_key(ref.object_key)
            matches = [record["storage"] for record in records if _matches_document(ref, record)]
            if len(matches) != 1 or not any(ref.object_key.startswith(p) for p in source_prefixes):
                raise StorageError("Document lacks an exact authorized tenant storage binding")
            frozen = matches[0]
            version = frozen.get("s3_version_id")
            # Keep stored legacy manifests intact while honoring the current CMS field.
            lengths = [frozen[key] for key in ("size_bytes", "content_length") if key in frozen]
            if (
                frozen.get("bucket") != source_bucket
                or frozen.get("region") != client.meta.region_name
                or not isinstance(version, str)
                or version in {"null", ""}
                or version != version.strip()
                or not version.isascii()
                or not version.isprintable()
                or len(version) > 1024
                or not ref.sha256
                or not re.fullmatch(r"[a-f0-9]{64}", ref.sha256)
                or frozen.get("sha256", ref.sha256) != ref.sha256
                or not lengths
                or any(
                    type(length) is not int or not 1 <= length <= max_input_bytes
                    for length in lengths
                )
                or lengths[0] != lengths[-1]
            ):
                raise StorageError("Invalid or missing immutable CMS source identity")
            self._references[self._identity(ref)] = FrozenInputReference(
                source_bucket, frozen["region"], version, lengths[0]
            )

    @staticmethod
    def _identity(ref: DocumentRef) -> tuple:
        return ref.document_id, ref.object_key, ref.version_id, ref.sha256

    async def read_document(self, ref: DocumentRef) -> bytes:
        frozen = self._references.get(self._identity(ref))
        if frozen is None:
            raise StorageError("Document reference is not authorized for this tenant and execution")
        return await finish_blocking_call(self._read_document, ref, frozen)

    def _read_document(self, ref: DocumentRef, frozen: FrozenInputReference) -> bytes:
        try:
            response = self._client.get_object(
                Bucket=frozen.bucket, Key=ref.object_key, VersionId=frozen.aws_version_id, **self._owner
            )
            with closing(response["Body"]) as body:
                if response.get("VersionId") != frozen.aws_version_id:
                    raise StorageError("S3 did not return the pinned source version")
                if response.get("ContentLength", 0) > self._max_input_bytes:
                    raise StorageError("S3 document exceeds the input byte limit")
                data = body.read(self._max_input_bytes + 1)
        except (BotoCoreError, ClientError) as exc:
            if _transient(exc):
                raise RetryableStorageError("Could not read the pinned S3 document") from None
            raise StorageError("Pinned S3 document or version is unavailable") from None
        if not data or len(data) > self._max_input_bytes or len(data) != frozen.byte_length:
            raise StorageError("S3 document size does not match the authorized limit or length")
        if sha256(data).hexdigest() != ref.sha256:
            raise StorageError("S3 document SHA-256 does not match its frozen reference")
        return data

    async def write_artifact(
        self, execution_id: str, name: str, data: bytes, content_type: str
    ) -> str:
        if (
            execution_id != self._job_id
            or not isinstance(data, bytes)
            or not 1 <= len(data) <= self._max_artifact_bytes
            or not isinstance(content_type, str)
            or not re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9.+_-]*/[A-Za-z0-9][A-Za-z0-9.+_-]*", content_type
            )
            or len(content_type) > 127
        ):
            raise StorageError("Invalid CMS artifact execution, size or media type")
        _cms_key(name)
        if self._artifact_claim is None or not await asyncio.to_thread(self._artifact_claim):
            raise StorageError("CMS artifact write requires a live authorized claim")
        digest = sha256(data)
        key = f"{self._prefix}{digest.hexdigest()}/{name}"
        _cms_key(key)
        await finish_blocking_call(self._write_artifact, key, data, content_type, digest.digest())
        if not await asyncio.to_thread(self._artifact_claim):
            raise StorageError("Shared execution lost its claim during artifact write")
        return key

    def _write_artifact(self, key: str, data: bytes, content_type: str, digest: bytes) -> None:
        try:
            try:
                self._client.put_object(
                    Bucket=self._artifact_bucket,
                    Key=key,
                    Body=data,
                    ContentType=content_type,
                    ContentLength=len(data),
                    ChecksumSHA256=b64encode(digest).decode("ascii"),
                    IfNoneMatch="*",
                    Metadata={"sha256": digest.hex()},
                    **self._owner,
                )
            except ClientError as exc:
                if exc.response.get("Error", {}).get("Code") not in {"PreconditionFailed", "412"}:
                    raise
                existing = self._client.get_object(Bucket=self._artifact_bucket, Key=key, **self._owner)
                with closing(existing["Body"]) as body:
                    if (
                        existing["ContentType"] != content_type
                        or existing["ContentLength"] != len(data)
                        or existing.get("Metadata", {}).get("sha256") != digest.hex()
                        or sha256(body.read(len(data) + 1)).digest() != digest
                    ):
                        raise StorageError(
                            "Existing CMS artifact has different content or metadata"
                        ) from None
        except (BotoCoreError, ClientError) as exc:
            if _transient(exc):
                raise RetryableStorageError("Could not write the CMS artifact") from None
            raise StorageError("Could not write the CMS artifact") from None
