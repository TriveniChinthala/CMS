from copy import deepcopy
from pathlib import Path
from uuid import UUID

import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.application.harvest_batch import HarvestScope
from agent_studio.core.exceptions import ToolConfigError, WorkflowSpecError
from agent_studio.ports.llm import LLMRequest
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.context import ExistingClaimRecord, ToolContext
from agent_studio.worker.harvest_candidates import (
    FrozenHarvestProviders,
    HarvestSnapshot,
    trusted_harvest_documents,
)
from agent_studio.worker.provider_binding_candidate import (
    BindingScope,
    ModelPin,
    PinnedProviderBinding,
)
from tests.workflows.test_harvest_batch_candidate import (
    DUPLICATE,
    DOSE,
    TENANT,
    HarvestModel,
    ScopedPi,
)
from tests.workflows.test_harvest_batch_candidate import batch as batch
from tests.workflows.test_harvest_batch_candidate import registry as registry

WORKFLOW = Path(__file__).resolve().parents[2] / "workflows/canonical/harvest_claims_candidate.yaml"


@pytest.fixture
def frozen(batch):
    inputs, refs = batch
    scope = HarvestScope.model_validate(inputs["context"])
    normalized = {**inputs, "context": scope.model_dump(mode="json")}
    manifest = {
        "inputs": normalized,
        "document_id": scope.cms_material_id,
        "document_version_id": scope.cms_material_revision_id,
        "brand_id": scope.brand_id,
        "references": [
            {
                "kind": "cms_asset",
                "source_index": index,
                "asset_id": index + 1,
                "document_id": scope.cms_material_id,
                "document_version_id": scope.cms_material_revision_id,
                "storage": {
                    "object_key": ref.object_key,
                    "sha256": ref.sha256,
                    "s3_version_id": f"test-version-{index}",
                    "size_bytes": 100,
                },
            }
            for index, ref in enumerate(refs)
        ],
    }
    return scope, manifest, list(refs)


async def snapshot_for(scope):
    evidence = await ScopedPi().get_pi_sections()
    evidence.sections = [section for section in evidence.sections if section.pi_section_id == 11]
    return HarvestSnapshot(
        tenant_id=TENANT,
        brand_id=scope.brand_id,
        molecule_id=scope.molecule_id,
        claims=[
            ExistingClaimRecord(
                id=203,
                claim_text=DUPLICATE,
                claim_type="safety",
                tenant_id=TENANT,
                brand_id=scope.brand_id,
                molecule_id=scope.molecule_id,
            )
        ],
        evidence=evidence,
    )


@pytest.mark.parametrize(
    "fault", ["reorder", "extra", "wrong_hash", "duplicate_asset", "wrong_revision", "no_version"]
)
def test_forged_missing_or_reordered_source_records_are_rejected(frozen, fault):
    scope, manifest, refs = frozen
    records = manifest["references"]
    if fault == "reorder":
        records.reverse()
    elif fault == "extra":
        records.append(deepcopy(records[0]))
    elif fault == "wrong_hash":
        records[0]["storage"]["sha256"] = "0" * 64
    elif fault == "duplicate_asset":
        records[1]["asset_id"] = records[0]["asset_id"]
    elif fault == "wrong_revision":
        records[0]["document_version_id"] += 1
    else:
        del records[0]["storage"]["s3_version_id"]
    with pytest.raises(WorkflowSpecError):
        trusted_harvest_documents(manifest, refs, scope)


async def test_snapshot_is_bounded_exact_and_immutable(frozen):
    scope, _, _ = frozen
    snapshot = await snapshot_for(scope)
    adapter = FrozenHarvestProviders(snapshot, scope, max_bytes=100_000)
    verified = await adapter.get_pi_sections(
        tenant_id=TENANT, brand_id=scope.brand_id, pi_document_id=200
    )
    verified.sections.clear()
    assert (
        await adapter.get_pi_sections(tenant_id=TENANT, brand_id=scope.brand_id, pi_document_id=200)
    ).sections
    with pytest.raises(WorkflowSpecError):
        await adapter.list_claims(tenant_id=TENANT + 1, brand_id=scope.brand_id)
    with pytest.raises(WorkflowSpecError):
        await adapter.get_pi_sections(tenant_id=TENANT, brand_id=scope.brand_id, pi_document_id=201)
    with pytest.raises(WorkflowSpecError, match="byte limit"):
        FrozenHarvestProviders(snapshot, scope, max_bytes=1)
    snapshot.claims[0].tenant_id = TENANT + 1
    with pytest.raises(WorkflowSpecError, match="ineligible claim"):
        FrozenHarvestProviders(snapshot, scope, max_bytes=100_000)


async def test_harvest_candidate_runs_with_exact_pins_and_frozen_sources(
    frozen, registry, tmp_path
):
    scope, manifest, refs = frozen
    snapshot = FrozenHarvestProviders(await snapshot_for(scope), scope, max_bytes=100_000)
    documents = trusted_harvest_documents(manifest, refs, scope)
    model = ModelPin(
        UUID(int=11), TENANT, "default-large", 1, "fixture", "deterministic-harvest", 8192
    )
    binding_scope = BindingScope(TENANT, "frozen-harvest", UUID(int=12))
    double = HarvestModel()
    provider_map = {(TENANT, model.provider, model.model_id): double}
    pins = {model.alias: model}
    binding = PinnedProviderBinding(
        binding_scope, pins, {}, {model.row_id: model}, {}, provider_map
    )
    assert (
        binding.fingerprint
        == PinnedProviderBinding(
            binding_scope, pins, {}, {model.row_id: model}, {}, provider_map
        ).fingerprint
    )
    with pytest.raises(ToolConfigError, match="token limit"):
        await binding.generate(
            LLMRequest(model_alias=model.alias, instructions="", max_tokens=8193)
        )
    result = await run_workflow(
        load_workflow(WORKFLOW),
        registry,
        manifest["inputs"],
        ToolContext(
            job_id=binding_scope.job_id,
            tenant_id=TENANT,
            storage=LocalStorage(tmp_path),
            llm=binding,
            trusted_documents=documents,
            claims_provider=snapshot,
            evidence_provider=snapshot,
        ),
    )
    assert result["review_required"] and not result["import_executed"]
    assert result["proposals"] and len(result["sources"]) == 2


async def test_fresh_harvest_detects_claim_from_earlier_execution_once_in_approved_library(frozen, registry, tmp_path):
    scope, manifest, refs = frozen
    documents = trusted_harvest_documents(manifest, refs, scope)
    snapshot = await snapshot_for(scope)
    model = ModelPin(UUID(int=11), TENANT, "default-large", 1, "fixture", "deterministic-harvest", 8192)
    spec = load_workflow(WORKFLOW)

    async def execute(job_id):
        providers = FrozenHarvestProviders(snapshot, scope, max_bytes=100_000)
        binding = PinnedProviderBinding(
            BindingScope(TENANT, job_id, UUID(int=12)), {model.alias: model}, {}, {model.row_id: model}, {},
            {(TENANT, model.provider, model.model_id): HarvestModel()},
        )
        return await run_workflow(spec, registry, manifest["inputs"], ToolContext(
            job_id=job_id, tenant_id=TENANT, storage=LocalStorage(tmp_path), llm=binding,
            trusted_documents=documents, claims_provider=providers, evidence_provider=providers,
        ))

    first = await execute("harvest-first")
    original = next(draft for draft in first["drafts"] if draft["draft"]["claimText"] == DOSE)
    assert original["import_eligibility"] == "pending"
    snapshot.claims.append(ExistingClaimRecord(
        id=204, claim_text=original["draft"]["claimText"], claim_type=original["draft"]["claimType"],
        tenant_id=TENANT, brand_id=scope.brand_id, molecule_id=scope.molecule_id,
    ))
    next_result = await execute("harvest-later")
    duplicate = next(draft for draft in next_result["drafts"] if draft["draft"]["claimText"] == DOSE)
    assert duplicate["duplicate_info"]["existing_claim_id"] == 204
    assert duplicate["import_eligibility"] == "blocked"
