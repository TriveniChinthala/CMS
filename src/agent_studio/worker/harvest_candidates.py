"""Proposed frozen Harvest inputs for deterministic contract acceptance."""

import re
from collections.abc import Sequence

from agent_studio.application.harvest_batch import HarvestScope
from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.tools.context import ExistingClaimRecord, PiEvidenceScope


class HarvestSnapshot(ContractModel):
    tenant_id: int
    brand_id: int
    molecule_id: int | None
    claims: list[ExistingClaimRecord]
    evidence: PiEvidenceScope


class FrozenHarvestProviders:
    """A job-local provider for the proposed CMS-authorized snapshot.

    The CMS must authorize and freeze the input before dispatch. This adapter
    makes no database calls and performs no live query or fallback.
    """

    backend_name = "frozen_cms_snapshot"

    def __init__(self, snapshot: HarvestSnapshot, scope: HarvestScope, *, max_bytes: int):
        serialized = snapshot.model_dump_json()
        if len(serialized.encode("utf-8")) > max_bytes:
            raise WorkflowSpecError("Harvest snapshot exceeds the configured byte limit")
        checked = HarvestSnapshot.model_validate_json(serialized)
        if (checked.tenant_id, checked.brand_id, checked.molecule_id) != (
            scope.tenant_id,
            scope.brand_id,
            scope.molecule_id,
        ):
            raise WorkflowSpecError("Harvest snapshot business scope does not match the job")
        if len({str(claim.id) for claim in checked.claims}) != len(checked.claims) or any(
            claim.tenant_id != scope.tenant_id
            or claim.brand_id != scope.brand_id
            or claim.molecule_id != scope.molecule_id
            or claim.approval_status != "approved"
            for claim in checked.claims
        ):
            raise WorkflowSpecError("Harvest snapshot contains an ineligible claim")
        selected = scope.selected_pi
        evidence = checked.evidence
        if (
            evidence.scope.status != "resolved"
            or evidence.scope.pi_document_id != selected.reference_id
            or evidence.scope.pi_version != selected.revision
            or not evidence.scope.market_verified
            or sorted(section.pi_section_id for section in evidence.sections)
            != sorted(selected.section_ids)
            or any(
                section.pi_document_id != selected.reference_id
                or section.pi_version != selected.revision
                or not section.market_verified
                or not section.has_content
                or not section.content
                for section in evidence.sections
            )
        ):
            raise WorkflowSpecError("Harvest snapshot does not match the selected PI evidence")
        self._snapshot = checked

    async def list_claims(
        self,
        *,
        tenant_id: int,
        brand_id: int | None = None,
        molecule_id: int | None = None,
        query_texts: Sequence[str] | None = None,
    ) -> list[ExistingClaimRecord]:
        snapshot = self._snapshot
        if (tenant_id, brand_id, molecule_id) != (
            snapshot.tenant_id,
            snapshot.brand_id,
            snapshot.molecule_id,
        ):
            raise WorkflowSpecError("Claims request is outside the frozen snapshot scope")
        return [claim.model_copy(deep=True) for claim in snapshot.claims]

    async def get_pi_sections(
        self,
        *,
        tenant_id: int,
        product_id: int | None = None,
        brand_id: int | None = None,
        pi_document_id: int | None = None,
    ) -> PiEvidenceScope:
        snapshot = self._snapshot
        if product_id is not None or (tenant_id, brand_id, pi_document_id) != (
            snapshot.tenant_id,
            snapshot.brand_id,
            snapshot.evidence.scope.pi_document_id,
        ):
            raise WorkflowSpecError("PI request is outside the frozen snapshot scope")
        return snapshot.evidence.model_copy(deep=True)


def trusted_harvest_documents(
    manifest: dict,
    documents: list[DocumentRef],
    scope: HarvestScope,
) -> tuple[DocumentRef, ...]:
    """Bind the exact ordered candidate attachment set before creating storage."""
    inputs = manifest.get("inputs")
    records = manifest.get("references")
    if (
        not isinstance(inputs, dict)
        or inputs.get("documents") != [doc.model_dump(mode="json") for doc in documents]
        or inputs.get("context") != scope.model_dump(mode="json")
        or manifest.get("document_id") != scope.cms_material_id
        or manifest.get("document_version_id") != scope.cms_material_revision_id
        or manifest.get("brand_id") != scope.brand_id
        or not isinstance(records, list)
        or not 1 <= len(records) == len(documents) <= 8
    ):
        raise WorkflowSpecError("Harvest attachments do not match the frozen manifest")
    assets = set()
    objects = set()
    for index, (doc, record) in enumerate(zip(documents, records, strict=True)):
        if not isinstance(record, dict) or not isinstance(record.get("storage"), dict):
            raise WorkflowSpecError("Harvest attachment has no frozen storage record")
        storage = record["storage"]
        asset_id = record.get("asset_id")
        s3_version = storage.get("s3_version_id")
        size = storage.get("size_bytes")
        if (
            record.get("kind") != "cms_asset"
            or type(record.get("source_index")) is not int
            or record["source_index"] != index
            or type(asset_id) is not int
            or asset_id <= 0
            or asset_id in assets
            or doc.object_key in objects
            or record.get("document_id") != scope.cms_material_id
            or record.get("document_version_id") != scope.cms_material_revision_id
            or doc.document_id != str(scope.cms_material_id)
            or doc.version_id != str(scope.cms_material_revision_id)
            or storage.get("object_key") != doc.object_key
            or not isinstance(s3_version, str)
            or s3_version in {"", "null"}
            or type(size) is not int
            or size < 1
            or not re.fullmatch(r"[a-f0-9]{64}", doc.sha256 or "")
            or storage.get("sha256") != doc.sha256
        ):
            raise WorkflowSpecError("Harvest attachment identity is invalid or out of order")
        assets.add(asset_id)
        objects.add(doc.object_key)
    return tuple(documents)
