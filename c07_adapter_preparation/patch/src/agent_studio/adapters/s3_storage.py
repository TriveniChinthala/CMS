import asyncio
import re
from collections.abc import Mapping
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
from typing import Any
from uuid import UUID

from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import RetryableStorageError, StorageError
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    ConnectionClosedError,
    ConnectionError,
    IncompleteReadError,
    ReadTimeoutError,
)
from pydantic import ValidationError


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
        exc,
        (ConnectionClosedError, ConnectionError, IncompleteReadError, ReadTimeoutError),
    )


def _validate_key(key: str) -> None:
    if (
        not isinstance(key, str)
        or not key
        or ".." in key
        or len(key.encode("utf-8")) > 1024
        or any(char in key for char in "\\:%?#")
        or any(part in {".", ".."} or not part.strip() for part in key.split("/"))
        or any(ord(char) < 32 or ord(char) == 127 for char in key)
    ):
        raise StorageError("Invalid S3 object key")


@dataclass(frozen=True)
class FrozenInputReference:
    """Worker supplies these only from an authorized CMS job, never browser input."""

    document_id: str
    object_key: str
    bucket: str
    region: str
    cms_revision: str | None = None
    sha256: str | None = None
    aws_version_id: str | None = None  # Separate trusted storage metadata, never CMS version_id.


def _bucket(value: str) -> None:
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", value)
        or ".." in value
    ):
        raise StorageError("Invalid configured S3 bucket")


class S3Storage:
    """Existing storage port bound to one authorized tenant/job and exact inputs."""

    def __init__(
        self,
        client,
        bucket: str,
        prefix: str,
        *,
        tenant_id: int,
        job_id: str,
        authorized_references: tuple[FrozenInputReference, ...],
        source_prefixes: Mapping[str, tuple[str, ...]],
        max_input_bytes: int = 128 * 1024 * 1024,
    ) -> None:
        if type(tenant_id) is not int or tenant_id <= 0:
            raise StorageError("Trusted positive tenant ID is required")
        try:
            job_id = str(UUID(job_id))
        except (ValueError, TypeError, AttributeError):
            raise StorageError("Artifact job ID must be a UUID") from None
        _bucket(bucket)
        prefix = prefix.removesuffix("/")
        _validate_key(prefix)
        if type(max_input_bytes) is not int or max_input_bytes < 1:
            raise StorageError("Positive input byte limit is required")
        self._client, self._bucket = client, bucket
        self._job_id = job_id
        self._prefix = f"{prefix}/{tenant_id}/{job_id}/"
        self._max_input_bytes = max_input_bytes
        self._references = {}
        for ref in authorized_references:
            _bucket(ref.bucket)
            _validate_key(ref.object_key)
            prefixes = source_prefixes.get(ref.bucket, ())
            for allowed in prefixes:
                _validate_key(allowed.removesuffix("/"))
                if not allowed.endswith("/"):
                    raise StorageError("Authorized source prefixes must end in a slash")
                if str(tenant_id) not in allowed.split("/"):
                    raise StorageError("Source prefix must explicitly scope the trusted tenant")
            if not any(ref.object_key.startswith(allowed) for allowed in prefixes):
                raise StorageError("S3 document key is outside authorized tenant prefixes")
            if ref.sha256 is not None and not re.fullmatch(r"[0-9a-fA-F]{64}", ref.sha256):
                raise StorageError("Invalid source SHA-256")
            if not ref.region or ref.aws_version_id == "":
                raise StorageError("Invalid frozen storage metadata")
            identity = (ref.document_id, ref.object_key, ref.cms_revision)
            if identity in self._references and self._references[identity] != ref:
                raise StorageError("Conflicting frozen input references")
            self._references[identity] = ref

    @classmethod
    def from_cms_manifest(
        cls,
        client,
        bucket: str,
        prefix: str,
        *,
        tenant_id: int,
        job_id: str,
        manifest: dict,
        source_prefixes: Mapping[str, tuple[str, ...]],
        max_input_bytes: int = 128 * 1024 * 1024,
    ):
        """Resolve the existing input_manifest shapes, with no new wire fields."""
        if (
            not isinstance(manifest, dict)
            or not isinstance(manifest.get("inputs", {}), dict)
            or not isinstance(manifest.get("references", []), list)
        ):
            raise StorageError("Invalid trusted CMS input manifest")
        if any(
            not isinstance(meta, dict) or not isinstance(meta.get("storage"), dict)
            for meta in manifest.get("references", [])
        ):
            raise StorageError("Invalid trusted CMS reference metadata")
        refs = []

        def visit(value: Any):
            if isinstance(value, list):
                for child in value:
                    visit(child)
            elif isinstance(value, dict):
                if "object_key" in value:
                    try:
                        doc = DocumentRef.model_validate(value)
                    except ValidationError:
                        raise StorageError("Invalid canonical DocumentRef") from None
                    matches = []
                    for meta in manifest.get("references", []):
                        storage = meta.get("storage", {})
                        if meta.get("kind") == "cms_asset":
                            doc_id = str(meta.get("document_id"))
                            revision = meta.get("document_version_id")
                        elif meta.get("kind") == "cms_pi_document":
                            doc_id = str(meta.get("pi_document_id"))
                            revision = meta.get("pi_version")
                        else:
                            continue
                        revision = None if revision is None else str(revision)
                        if (
                            doc_id == doc.document_id
                            and revision == doc.version_id
                            and storage.get("object_key") == doc.object_key
                        ):
                            matches.append(
                                FrozenInputReference(
                                    doc.document_id,
                                    doc.object_key,
                                    storage.get("bucket"),
                                    storage.get("region"),
                                    revision,
                                    doc.sha256,
                                )
                            )
                    if not matches or len(set(matches)) != 1:
                        raise StorageError(
                            "DocumentRef has no unique authorized frozen storage binding"
                        )
                    refs.append(matches[0])
                else:
                    for child in value.values():
                        visit(child)

        visit(manifest.get("inputs", {}))
        return cls(
            client,
            bucket,
            prefix,
            tenant_id=tenant_id,
            job_id=job_id,
            authorized_references=tuple(refs),
            source_prefixes=source_prefixes,
            max_input_bytes=max_input_bytes,
        )

    async def read_document(self, ref: DocumentRef) -> bytes:
        try:
            ref = DocumentRef.model_validate(ref.model_dump())
        except (ValidationError, AttributeError):
            raise StorageError("Invalid canonical DocumentRef") from None
        _validate_key(ref.object_key)
        frozen = self._references.get((ref.document_id, ref.object_key, ref.version_id))
        if frozen is None or frozen.sha256 != ref.sha256:
            raise StorageError("Document reference is not authorized for this tenant/job")
        return await asyncio.to_thread(self._read_document, frozen)

    def _read_document(self, ref: FrozenInputReference) -> bytes:
        params = {"Bucket": ref.bucket, "Key": ref.object_key}
        if ref.aws_version_id is not None:
            params["VersionId"] = ref.aws_version_id
        try:
            response = self._client.get_object(**params)
            with closing(response["Body"]) as body:
                if response.get("ContentLength", 0) > self._max_input_bytes:
                    raise StorageError("S3 document exceeds the input byte limit")
                data = body.read(self._max_input_bytes + 1)
                if len(data) > self._max_input_bytes:
                    raise StorageError("S3 document exceeds the input byte limit")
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
        if execution_id != self._job_id:
            raise StorageError("Artifact execution ID differs from the authorized job")
        _validate_key(name)
        key = f"{self._prefix}{name}"
        _validate_key(key)
        if (
            not isinstance(content_type, str)
            or not content_type
            or any(ord(c) < 32 for c in content_type)
        ):
            raise StorageError("Invalid artifact content type")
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
