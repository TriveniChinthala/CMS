from collections.abc import Callable

from agent_studio.contracts.claim import Claim
from agent_studio.contracts.document import Block, BlockType
from agent_studio.contracts.evidence import ClaimEvidence
from agent_studio.contracts.section import Section
from agent_studio.tools.pharma.output_validation.schemas import OutputValidateInput

type ReportIssue = Callable[[str, str, str | None], None]


def _validate_claim_source(
    claim: Claim, blocks: dict[str, Block], retained: set[str], report: ReportIssue
) -> None:
    cited_blocks = []
    seen: set[str] = set()
    for block_id in claim.source_block_ids:
        if block_id in seen:
            report(
                "duplicate_source_block", f"Source block {block_id!r} is repeated", claim.claim_id
            )
            continue
        seen.add(block_id)
        block = blocks.get(block_id)
        if block is None:
            report(
                "unknown_source_block", f"Source block {block_id!r} does not exist", claim.claim_id
            )
        elif block_id not in retained or block.type in {BlockType.HEADER, BlockType.FOOTER}:
            report(
                "excluded_source_block", f"Source block {block_id!r} was excluded", claim.claim_id
            )
        else:
            cited_blocks.append(block)

    quote = claim.source_quote
    matches = [block for block in cited_blocks if quote.strip() and quote in block.text]
    if not quote.strip() or (cited_blocks and not matches):
        report(
            "claim_quote_mismatch",
            "Claim quote does not match its cited source blocks",
            claim.claim_id,
        )
    if cited_blocks and not any(
        block.page_number == claim.page_number for block in matches or cited_blocks
    ):
        report("claim_page_mismatch", "Claim page does not match its cited source", claim.claim_id)


def _validate_evidence(
    assessment: ClaimEvidence, sections: dict[str, Section], report: ReportIssue
) -> None:
    claim_id = assessment.claim_id
    for item in assessment.evidence:
        section = sections.get(item.section_id)
        if section is None:
            report(
                "unknown_evidence_section",
                f"PI section {item.section_id!r} does not exist",
                claim_id,
            )
            continue

        if not item.quote.strip() or item.quote not in section.content:
            report(
                "evidence_quote_mismatch",
                f"Quote does not match PI section {item.section_id!r}",
                claim_id,
            )
        if (
            item.page_number is not None
            and not section.page_start <= item.page_number <= section.page_end
        ):
            report(
                "evidence_page_mismatch",
                f"Evidence page is outside PI section {item.section_id!r}",
                claim_id,
            )
        if set(item.source_block_ids).difference(section.source_block_ids):
            report(
                "invalid_evidence_source_block",
                f"Evidence cites blocks outside PI section {item.section_id!r}",
                claim_id,
            )


def validate_harvest(inputs: OutputValidateInput, report: ReportIssue) -> None:
    blocks = {block.block_id: block for page in inputs.source.pages for block in page.blocks}
    retained = set(inputs.source.reading_order)
    claims: set[str] = set()
    if inputs.claims is None:
        report("missing_claims", "No claim list was supplied for Harvest validation", None)
    for claim in inputs.claims or []:
        if not claim.claim_id.strip():
            report("invalid_claim_id", "Claim ID is empty", claim.claim_id)
        if claim.claim_id in claims:
            report("duplicate_claim_id", "Claim ID occurs more than once", claim.claim_id)
        claims.add(claim.claim_id)
        _validate_claim_source(claim, blocks, retained, report)

    sections: dict[str, Section] = {}
    if inputs.sections is None:
        report("missing_reference_sections", "No reference PI section list was supplied", None)
    for section in inputs.sections or []:
        if not section.section_id.strip():
            report("invalid_section_id", "Reference PI section ID is empty", section.section_id)
        if section.section_id in sections:
            report(
                "duplicate_section_id",
                "Reference PI section ID occurs more than once",
                section.section_id,
            )
        sections.setdefault(section.section_id, section)

    if inputs.evidence is None:
        report("missing_evidence", "No claim evidence results were supplied", None)
        return

    mapped: set[str] = set()
    for assessment in inputs.evidence.results:
        claim_id = assessment.claim_id
        if inputs.claims is not None and claim_id not in claims:
            report("unknown_evidence_claim", "Evidence refers to an unknown claim", claim_id)
        if claim_id in mapped:
            report("duplicate_claim_evidence", "Claim has more than one evidence result", claim_id)
        mapped.add(claim_id)
        _validate_evidence(assessment, sections, report)

    for claim_id in sorted(claims - mapped):
        report("missing_claim_evidence", "Claim has no evidence result", claim_id)
