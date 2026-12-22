"""Stage 3 Unit & Integration Tests: Pre-MLR Request Handling and CMS Context Integration.

Covers:
- Correct CMS feature-to-check mapping.
- Correct checklist and agent selection.
- PI context integration.
- Claims context integration.
- Brand design context integration.
- Missing context handling.
- All four provider statuses (configured, partially_configured, not_configured, feature_unavailable).
- Missing CMS mappings and unknown provider errors.
- Invalid document and country information.
- Agent execution failures and error isolation.
- Result consolidation.
- Regression verification.
"""

import asyncio
from datetime import datetime, timezone
import pytest

from mlr_backend.agents.base import CheckAgent, CheckResult, ChecklistResult
from mlr_backend.classification.groups import Group
from mlr_backend.core.cms_context import (
    BrandDesignContextPayload,
    ClaimItemData,
    ClaimsContextPayload,
    CmsContext,
    CmsGroundingRagClient,
    PiContextPayload,
    PiSectionData,
    ProviderStatus,
    ProviderStatusInfo,
    parse_cms_context,
)
from mlr_backend.core.cms_feature_mapping import (
    CmsFeatureCheckLink,
    CmsFeatureMappingRegistry,
    UnknownCheckItemError,
    UnknownProviderError,
    load_feature_mapping_registry,
)
from mlr_backend.core.cms_request_handler import (
    CmsChecklistOutcome,
    CmsRequestValidationError,
    CmsReviewRequest,
    CmsReviewResponse,
    PreMlrRequestHandler,
)
from mlr_backend.core.enums import CheckStatus, MaterialType, SourceDoc
from mlr_backend.ingestion.pdf_extractor import ContentBlock


@pytest.fixture
def mapping_reg() -> CmsFeatureMappingRegistry:
    return load_feature_mapping_registry()


@pytest.fixture
def request_handler(mapping_reg: CmsFeatureMappingRegistry) -> PreMlrRequestHandler:
    return PreMlrRequestHandler(mapping_registry=mapping_reg)


# ----------------------------------------------------------------------------
# 1. CMS Feature to Check Mapping Tests
# ----------------------------------------------------------------------------
class TestCmsFeatureMapping:
    def test_loads_all_108_linked_checks(self, mapping_reg: CmsFeatureMappingRegistry):
        assert len(mapping_reg) == 108
        links = mapping_reg.all_links()
        assert len(links) == 108
        assert links[0].item_number == 1
        assert links[-1].item_number == 483

    def test_link_item_details_preserved(self, mapping_reg: CmsFeatureMappingRegistry):
        link1 = mapping_reg.get_link(1)
        assert link1 is not None
        assert link1.item_number == 1
        assert link1.item_class == "C"
        assert "pi_document" in link1.providers
        assert link1.agent_id == "MED-G01"
        assert link1.review_area == "Medical"
        assert link1.sub_check == "1.1 Indication Alignment"
        assert link1.dependency == "section_code: IND"

    def test_class_d_item_473_mapping(self, mapping_reg: CmsFeatureMappingRegistry):
        link473 = mapping_reg.get_link(473)
        assert link473 is not None
        assert link473.item_class == "D"
        assert "document_lifecycle_and_re_review" in link473.providers
        assert link473.agent_id == "REG-R-CLINICAL-CLAIMS"

    def test_provider_lookup_and_unknown_provider_error(self, mapping_reg: CmsFeatureMappingRegistry):
        pi_items = mapping_reg.get_items_for_provider("pi_document")
        assert len(pi_items) == 27
        claims_items = mapping_reg.get_items_for_provider("claims_library")
        assert len(claims_items) == 9
        brand_items = mapping_reg.get_items_for_provider("brand_design_guidelines")
        assert len(brand_items) == 20

        with pytest.raises(UnknownProviderError, match="Unknown CMS provider 'non_existent_provider'"):
            mapping_reg.get_items_for_provider("non_existent_provider")

    def test_unknown_item_number_raises_error(self, mapping_reg: CmsFeatureMappingRegistry):
        assert mapping_reg.get_link(9999) is None
        with pytest.raises(UnknownCheckItemError, match="Checklist item #9999 is not part of"):
            mapping_reg.require_link(9999)

    def test_material_type_filtering_and_agent_selection(self, mapping_reg: CmsFeatureMappingRegistry):
        # Detail aid material type
        detail_aid_checks = mapping_reg.get_applicable_checks(
            MaterialType.DETAIL_AID, ["pi_document", "claims_library", "brand_design_guidelines"]
        )
        assert len(detail_aid_checks) > 0

        # Unique agent selection
        agent_ids = mapping_reg.get_agent_ids_for_applicable_checks(
            MaterialType.DETAIL_AID, ["pi_document", "claims_library", "brand_design_guidelines"]
        )
        assert len(agent_ids) == 24
        assert "MED-G01" in agent_ids
        assert "MKT-R-BRAND-CREATIVE" in agent_ids

        # Verify instantiation reuses existing 57 agents without duplicates
        instantiated = mapping_reg.instantiate_agents_for_ids(agent_ids)
        assert len(instantiated) == 24
        for a in instantiated:
            assert isinstance(a, CheckAgent)


# ----------------------------------------------------------------------------
# 2. Pre-MLR Request Validation Tests
# ----------------------------------------------------------------------------
class TestRequestValidation:
    def test_valid_request_passes(self, request_handler: PreMlrRequestHandler):
        req = CmsReviewRequest(
            document_id=7,
            tenant_id=1,
            brand_id=2,
            target_country="USA",
            material_type=MaterialType.DETAIL_AID,
            blocks=[ContentBlock(id="b1", text="Sample Promotional Header", page=1, element_type="headline")],
        )
        request_handler.validate_request(req)
        meta = request_handler.identify_context_metadata(req)
        assert meta["target_country"] == "USA"
        assert meta["tenant_id"] == 1
        assert meta["brand_id"] == 2

    def test_invalid_ids_fail(self, request_handler: PreMlrRequestHandler):
        with pytest.raises(CmsRequestValidationError, match="Invalid document_id"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=0, tenant_id=1, brand_id=2, target_country="USA", material_type="detail_aid", blocks=[ContentBlock("1", "T", 1)])
            )
        with pytest.raises(CmsRequestValidationError, match="Invalid tenant_id"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=-5, brand_id=2, target_country="USA", material_type="detail_aid", blocks=[ContentBlock("1", "T", 1)])
            )
        with pytest.raises(CmsRequestValidationError, match="Invalid brand_id"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=1, brand_id=0, target_country="USA", material_type="detail_aid", blocks=[ContentBlock("1", "T", 1)])
            )

    def test_invalid_target_country_fails(self, request_handler: PreMlrRequestHandler):
        with pytest.raises(CmsRequestValidationError, match="Invalid target_country"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=1, brand_id=2, target_country="US", material_type="detail_aid", blocks=[ContentBlock("1", "T", 1)])
            )
        with pytest.raises(CmsRequestValidationError, match="Invalid target_country"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=1, brand_id=2, target_country="123", material_type="detail_aid", blocks=[ContentBlock("1", "T", 1)])
            )

    def test_invalid_material_type_fails(self, request_handler: PreMlrRequestHandler):
        with pytest.raises(CmsRequestValidationError, match="Invalid material_type"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=1, brand_id=2, target_country="USA", material_type="invalid_type_xyz", blocks=[ContentBlock("1", "T", 1)])
            )

    def test_missing_document_content_fails(self, request_handler: PreMlrRequestHandler):
        with pytest.raises(CmsRequestValidationError, match="Either an existing pdf_path or non-empty blocks"):
            request_handler.validate_request(
                CmsReviewRequest(document_id=1, tenant_id=1, brand_id=2, target_country="USA", material_type="detail_aid", pdf_path="non_existent_file.pdf")
            )


# ----------------------------------------------------------------------------
# 3. CMS Context Parsing and Grounding RAG Tests
# ----------------------------------------------------------------------------
class TestCmsContextParsingAndGrounding:
    def test_parse_cms_context_all_four_statuses(self):
        raw = {
            "provider_statuses": {
                "pi_document": {"status": "configured", "reason": "All 5 sections loaded"},
                "claims_library": {"status": "partially_configured", "reason": "References unconfigured"},
                "brand_design_guidelines": {"status": "not_configured", "reason": "No row found"},
                "asset_rights_and_metadata": {"status": "feature_unavailable", "reason": "Missing tables", "missing_tables": ["assets", "asset_rights"]},
            },
            "pi": {
                "pi_id": 1,
                "pi_version": "1.0",
                "status": "active",
                "sections": {
                    "IND": {"section_id": 9, "section_code": "IND", "section_name": "Indication", "content": "Approved Indication Text", "matched_by": "section_code"},
                    "WAR": {"section_id": 12, "section_code": "WAR", "section_name": "Warnings", "content": "Safety Warnings Text", "matched_by": "section_code"},
                },
            },
            "claims": {
                "items": [
                    {"id": 101, "claim_text": "Reduces symptoms by 50%", "claim_type": "efficacy", "approval_status": "approved", "references": [], "pairings": []}
                ],
                "fair_balance_pairings": [{"efficacy_claim_id": 101, "safety_claim_id": 102}],
            },
            "brand_design": {
                "primary_color": "#0B2545",
                "secondary_color": "#13A89E",
                "approved_colors": ["#0B2545", "#13A89E"],
                "primary_font": "Arial",
                "approved_fonts": ["Arial"],
                "safety_section_min_pct": 20.0,
            },
        }

        ctx = parse_cms_context(raw)
        assert ctx.get_provider_status("pi_document").status == ProviderStatus.CONFIGURED
        assert ctx.get_provider_status("pi_document").is_fully_configured is True
        assert ctx.get_provider_status("claims_library").status == ProviderStatus.PARTIALLY_CONFIGURED
        assert ctx.get_provider_status("claims_library").is_available is True
        assert ctx.get_provider_status("brand_design_guidelines").status == ProviderStatus.NOT_CONFIGURED
        assert ctx.get_provider_status("brand_design_guidelines").is_available is False
        assert ctx.get_provider_status("asset_rights_and_metadata").status == ProviderStatus.FEATURE_UNAVAILABLE
        assert ctx.get_provider_status("asset_rights_and_metadata").missing_tables == ["assets", "asset_rights"]

        # PI section check
        ind_sec = ctx.get_pi_section("IND")
        assert ind_sec is not None
        assert ind_sec.content == "Approved Indication Text"
        assert ctx.get_pi_section("CON") is None

    @pytest.mark.asyncio
    async def test_cms_grounding_rag_adapter(self):
        raw = {
            "provider_statuses": {
                "pi_document": {"status": "configured"},
                "claims_library": {"status": "configured"},
            },
            "pi": {
                "pi_id": 10,
                "pi_version": "2.0",
                "sections": {
                    "IND": {"section_id": 1, "section_code": "IND", "section_name": "Indications", "content": "Grounded Indication", "matched_by": "section_code"},
                    "CON": {"section_id": 2, "section_code": "CON", "section_name": "Contraindications", "content": "Grounded Contraindications", "matched_by": "section_code"},
                },
            },
            "claims": {
                "items": [
                    {"id": 5, "claim_text": "Grounded Claim Text", "claim_type": "efficacy", "approval_status": "approved", "references": [], "pairings": []}
                ],
                "fair_balance_pairings": [],
            },
        }
        cms_ctx = parse_cms_context(raw)
        rag_client = CmsGroundingRagClient(cms_ctx)

        # Retrieve for label
        label_chunks = await rag_client.retrieve("indication query", source_doc=SourceDoc.LABEL)
        assert len(label_chunks) == 2
        assert label_chunks[0].score == 1.0
        assert "Prescribing Information" in label_chunks[0].doc_name
        assert any(c.text == "Grounded Indication" for c in label_chunks)

        # Retrieve for claims
        claims_chunks = await rag_client.retrieve("efficacy query", source_doc=SourceDoc.CLAIMS)
        assert len(claims_chunks) == 1
        assert claims_chunks[0].score == 1.0
        assert "Grounded Claim Text" in claims_chunks[0].text


# ----------------------------------------------------------------------------
# 4. Request Processing, Execution & Error Isolation Tests
# ----------------------------------------------------------------------------
class TestPreMlrRequestProcessing:
    @pytest.mark.asyncio
    async def test_response_always_contains_the_complete_checklist_inventory(self, request_handler: PreMlrRequestHandler):
        """Material routing and absent providers must not remove result rows."""
        req = CmsReviewRequest(
            document_id=91,
            tenant_id=17,
            brand_id=42,
            target_country="GBR",
            material_type=MaterialType.DETAIL_AID,
            blocks=[ContentBlock("1", "Example promotional copy", 1, "headline")],
            cms_context={"provider_statuses": {}},
        )

        response = await request_handler.process_review_request(req)
        assert response.summary["total_checks"] == 484
        assert len(response.checklist_results) == 484
        assert {row.item_number for row in response.checklist_results} == set(range(1, 485))

    @pytest.mark.asyncio
    async def test_partial_provider_never_generates_a_pass(self, request_handler: PreMlrRequestHandler):
        req = CmsReviewRequest(
            document_id=92,
            tenant_id=17,
            brand_id=42,
            target_country="GBR",
            material_type=MaterialType.DETAIL_AID,
            blocks=[ContentBlock("1", "Example promotional copy", 1, "headline")],
            cms_features=["pi_document"],
            cms_context={
                "provider_statuses": {"pi_document": {"status": "partially_configured", "reason": "A required section is absent"}},
            },
        )
        response = await request_handler.process_review_request(req)
        pi_rows = [r for r in response.checklist_results if "pi_document" in r.providers]
        assert pi_rows
        assert all(r.status != "PASS" for r in pi_rows)
        assert all(r.status == "NEEDS_REVIEW" for r in pi_rows if r.item_number in {x.item_number for x in request_handler.identify_applicable_checks(MaterialType.DETAIL_AID, ["pi_document"])})

    @pytest.mark.asyncio
    async def test_missing_context_never_passes(self, request_handler: PreMlrRequestHandler):
        """Requirement 3: Do not treat missing context as successful compliance."""
        raw_context = {
            "provider_statuses": {
                "pi_document": {"status": "not_configured", "reason": "No active PI for brand 2 / IND"},
                "claims_library": {"status": "feature_unavailable", "reason": "Claims tables missing", "missing_tables": ["claims", "claim_pairings"]},
                "brand_design_guidelines": {"status": "not_configured", "reason": "No brand guidelines"},
            }
        }

        req = CmsReviewRequest(
            document_id=7,
            tenant_id=1,
            brand_id=2,
            target_country="IND",
            material_type=MaterialType.DETAIL_AID,
            blocks=[ContentBlock("1", "Efficacy 50% improvement", 1, "headline")],
            cms_features=["pi_document", "claims_library", "brand_design_guidelines"],
            cms_context=raw_context,
        )

        resp = await request_handler.process_review_request(req)
        assert resp.overall_status in ("FAIL", "NEEDS_REVIEW")
        assert resp.overall_status != "PASS"
        assert resp.summary["pass"] == 0
        assert resp.summary["needs_review"] > 0

        # Verify reasons and missing tables are preserved
        assert resp.provider_statuses["claims_library"]["status"] == "feature_unavailable"
        assert resp.provider_statuses["claims_library"]["missing_tables"] == ["claims", "claim_pairings"]
        assert resp.provider_statuses["pi_document"]["status"] == "not_configured"

        # Check an item depending on PI
        item1 = next(r for r in resp.checklist_results if r.item_number == 1)
        assert item1.status == "NEEDS_REVIEW"
        assert "CMS reference context missing" in item1.reason
        assert "No active PI for brand 2" in item1.reason

    @pytest.mark.asyncio
    async def test_configured_context_evaluates_checks(self, request_handler: PreMlrRequestHandler):
        """Test execution when Stage 2 context is configured."""
        raw_context = {
            "provider_statuses": {
                "pi_document": {"status": "configured", "reason": "All sections resolved"},
                "claims_library": {"status": "configured", "reason": "Loaded with pairings"},
                "brand_design_guidelines": {"status": "configured", "reason": "Loaded for brand 2"},
            },
            "pi": {
                "pi_id": 1,
                "pi_version": "1.0",
                "status": "active",
                "sections": {
                    "IND": {"section_id": 9, "section_code": "IND", "section_name": "Indication", "content": "Approved Indication for allergy", "matched_by": "section_code"},
                    "CON": {"section_id": 10, "section_code": "CON", "section_name": "Contraindications", "content": "Hypersensitivity warning", "matched_by": "section_code"},
                    "DOS": {"section_id": 11, "section_code": "DOS", "section_name": "Dosage", "content": "Take 1 tablet daily", "matched_by": "section_code"},
                    "WAR": {"section_id": 12, "section_code": "WAR", "section_name": "Warnings", "content": "May cause adverse reactions", "matched_by": "section_code"},
                    "ADV": {"section_id": 12, "section_code": "ADV", "section_name": "Warnings and Adverse Reactions", "content": "May cause adverse reactions", "matched_by": "section_name_fallback"},
                },
            },
            "claims": {
                "items": [
                    {"id": 1, "claim_text": "ACAROID provides causal allergen immunotherapy", "claim_type": "efficacy", "approval_status": "approved", "references": [], "pairings": []}
                ],
                "fair_balance_pairings": [{"efficacy_claim_id": 1, "safety_claim_id": 2}],
            },
            "brand_design": {
                "brand_id": 2,
                "primary_color": "#A81324",
                "secondary_color": "#E2F0D9",
                "approved_colors": ["#A81324", "#E2F0D9"],
                "primary_font": "Helvetica",
                "approved_fonts": ["Helvetica", "Arial"],
                "safety_section_min_pct": 20.0,
                "disclaimer_text": "Specialist use only",
                "copyright_text": "Copyright 2026",
            },
        }

        req = CmsReviewRequest(
            document_id=7,
            tenant_id=1,
            brand_id=2,
            target_country="IND",
            material_type=MaterialType.DETAIL_AID,
            blocks=[
                ContentBlock("1", "ACAROID Indication: Treatment of allergic rhinitis", 1, "headline"),
                ContentBlock("2", "Safety Warnings: Severe anaphylaxis risk", 2, "safety"),
            ],
            cms_features=["pi_document", "claims_library", "brand_design_guidelines"],
            cms_context=raw_context,
        )

        resp = await request_handler.process_review_request(req)
        assert resp.document_id == 7
        assert resp.tenant_id == 1
        assert resp.brand_id == 2
        assert resp.target_country == "IND"
        assert resp.material_type == "detail_aid"
        assert resp.executed_checks_count > 0
        assert len(resp.selected_agents) > 0

        # Verify Class C item 1 passed against PI Indication ground truth
        item1 = next((r for r in resp.checklist_results if r.item_number == 1), None)
        assert item1 is not None
        assert item1.status == "PASS"
        assert "Approved PI section IND content verified" in item1.reason

        # Verify Class B item 79 passed against claims library pairings
        item79 = next((r for r in resp.checklist_results if r.item_number == 79), None)
        assert item79 is not None
        assert item79.status == "PASS"
        # The material has no efficacy claim text, so the pairing check is not triggered.
        assert "Fair Balance pairing requirement not triggered" in item79.reason

        # A CMS percentage is evidence, not a hard-coded universal threshold.
        # Without layout evidence from the material it must not auto-pass.
        item28 = next((r for r in resp.checklist_results if r.item_number == 28), None)
        assert item28 is not None
        assert item28.status == "NEEDS_REVIEW"
        assert "20.0%" in item28.reason

        # Verify response structure converts cleanly to dict
        as_dict = resp.to_dict()
        assert as_dict["document_id"] == 7
        assert "metadata" in as_dict
        assert as_dict["metadata"]["duration_ms"] >= 0

    @pytest.mark.asyncio
    async def test_agent_error_isolation(self, request_handler: PreMlrRequestHandler):
        """Simulated agent error should not crash the review pipeline."""
        class FailingMockAgent(CheckAgent):
            id = "medical.plan_med_g01"
            checklist_id = "MED-G01"
            review_area = "Medical"
            sub_category = "Indication"
            title = "Failing Agent"
            applicable_material_types = {MaterialType.DETAIL_AID}
            always_run = True

            async def run(self, ctx, svc):
                raise RuntimeError("Simulated internal agent crash")

        # Ingest context where PI is partially configured
        raw_context = {
            "provider_statuses": {
                "pi_document": {"status": "configured"},
            },
            "pi": {"pi_id": 1, "sections": {}},
        }
        cms_ctx = parse_cms_context(raw_context)
        checks = request_handler.identify_applicable_checks(MaterialType.DETAIL_AID, ["pi_document"])

        outcomes = await request_handler.execute_checks([FailingMockAgent()], None, cms_ctx, checks, services=None)
        assert len(outcomes) > 0
        # Pipeline did not raise exception; outcomes produced
        assert any(o.status == "NEEDS_REVIEW" for o in outcomes)
