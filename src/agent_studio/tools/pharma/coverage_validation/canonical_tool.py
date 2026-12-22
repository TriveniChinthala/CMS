"""`coverage_validator` BaseTool porting CMS coverage checks and agent-studio CoverageValidate."""

from __future__ import annotations

import asyncio
from collections import Counter, defaultdict

from agent_studio.contracts.section import Section
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.pharma.coverage_validation.canonical_models import (
    CoverageIssue,
    CoverageValidatorConfig,
    CoverageValidatorInput,
    CoverageValidatorOutput,
)


def validate_coverage(
    config: CoverageValidatorConfig,
    data: CoverageValidatorInput,
) -> CoverageValidatorOutput:
    """Deterministic coverage check across pages, chunks, truncation, and required sections."""
    issues: list[CoverageIssue] = []
    warnings: list[str] = []

    doc_id = data.document_id or (data.extraction.document_id if data.extraction else None)
    expected = (
        sorted(set(data.expected_pages))
        if data.expected_pages is not None
        else list(range(1, data.page_count + 1))
    )

    if data.page_count == 0 or not expected:
        issues.append(
            CoverageIssue(
                severity="error",
                code="empty_document",
                message="Document has zero expected pages; coverage cannot be marked complete.",
            )
        )
        return CoverageValidatorOutput(
            document_id=doc_id,
            complete=False,
            expected_pages=[],
            processed_pages=[],
            unprocessed_pages=[],
            issues=issues,
            warnings=["empty_document"],
        )

    # Track chunk statuses & failed/skipped chunks
    failed_chunks: list[int] = []
    chunk_pages: list[int] = []
    for ch in data.chunks:
        if ch.status in {"failed", "skipped"}:
            failed_chunks.append(ch.chunk_index)
            issues.append(
                CoverageIssue(
                    severity="error",
                    code=f"chunk_{ch.status}",
                    message=f"Chunk {ch.chunk_index} ended with status '{ch.status}'.",
                    ref=str(ch.chunk_index),
                )
            )
        elif ch.status == "recovered_partial":
            warnings.append(f"chunk_{ch.chunk_index}_recovered_partial")
            chunk_pages.extend(ch.pages)
        else:
            chunk_pages.extend(ch.pages)

    # Include explicit processed pages, confirmed zero-claim pages and complete chunk pages.
    raw_processed = [*data.processed_pages, *data.zero_claim_pages, *chunk_pages]
    counts = Counter(data.processed_pages)
    duplicate_refs = sorted(p for p, cnt in counts.items() if cnt > 1)
    if duplicate_refs:
        warnings.append(f"duplicate_processed_page_refs:{duplicate_refs}")
        issues.append(
            CoverageIssue(
                severity="warning",
                code="duplicate_page_references",
                message=f"Duplicate processed page references received: {duplicate_refs}",
            )
        )

    expected_set = set(expected)
    out_of_range = sorted(
        {p for p in raw_processed if p < 1 or (data.page_count > 0 and p > data.page_count)}
    )
    if out_of_range:
        issues.append(
            CoverageIssue(
                severity="error",
                code="out_of_range_page_reference",
                message=f"Processed page reference(s) outside 1..{data.page_count}: {out_of_range}",
            )
        )

    valid_processed = sorted({p for p in raw_processed if p in expected_set})
    unprocessed = sorted(p for p in expected if p not in set(valid_processed))

    if not raw_processed and not data.extraction and not data.sections:
        issues.append(
            CoverageIssue(
                severity="error",
                code="missing_processing_evidence",
                message="No processed pages, chunks, or sections were supplied.",
            )
        )

    if config.require_all_pages_processed and unprocessed:
        issues.append(
            CoverageIssue(
                severity="error",
                code="unprocessed_pages",
                message=f"Missing or unprocessed pages: {unprocessed}",
            )
        )

    truncated = bool(data.truncated or data.omitted_chars > 0)
    if truncated and config.fail_on_truncation:
        issues.append(
            CoverageIssue(
                severity="error",
                code="truncated_extraction",
                message="Document processing was truncated or omitted characters.",
            )
        )

    # Section coverage check (reused from agent-studio coverage_validation/tool.py)
    required_codes = list(
        dict.fromkeys(
            data.required_section_codes
            if data.required_section_codes is not None
            else config.required_sections
        )
    )
    covered_sections: list[str] = []
    missing_sections: list[str] = []
    review_sections: list[str] = []

    sections: list[Section] = (
        data.extraction.sections if data.extraction is not None else (data.sections or [])
    )

    if required_codes:
        if data.extraction is not None and data.taxonomy is not None:
            if (data.extraction.taxonomy_id, data.extraction.taxonomy_version) != (
                data.taxonomy.taxonomy_id,
                data.taxonomy.version,
            ):
                issues.append(
                    CoverageIssue(
                        severity="error",
                        code="coverage_taxonomy_mismatch",
                        message="Extraction used a different taxonomy or version.",
                    )
                )
        taxonomy_codes = (
            {entry.code for entry in data.taxonomy.entries} if data.taxonomy is not None else None
        )
        by_code: dict[str, list[Section]] = defaultdict(list)
        by_title: dict[str, list[Section]] = defaultdict(list)
        for sec in sections:
            if sec.taxonomy_code is not None:
                by_code[sec.taxonomy_code].append(sec)
            by_title[sec.title.strip().lower()].append(sec)

        for code in required_codes:
            if taxonomy_codes is not None and code not in taxonomy_codes:
                missing_sections.append(code)
                issues.append(
                    CoverageIssue(
                        severity="error",
                        code="coverage_unknown_code",
                        message=f"Required section code '{code}' is absent from taxonomy.",
                        ref=code,
                    )
                )
                continue
            matched = by_code.get(code) or by_title.get(code.strip().lower()) or []
            if not matched:
                missing_sections.append(code)
                issues.append(
                    CoverageIssue(
                        severity="error",
                        code="coverage_missing_section",
                        message=f"Required section '{code}' was not extracted.",
                        ref=code,
                    )
                )
            elif len(matched) != 1 or matched[0].review_required or not matched[0].content.strip():
                review_sections.append(code)
                issues.append(
                    CoverageIssue(
                        severity="error",
                        code="coverage_section_needs_review",
                        message=(
                            f"Required section '{code}' is repeated, empty, or flagged for review."
                        ),
                        ref=code,
                    )
                )
            else:
                covered_sections.append(code)

    ratio = len(valid_processed) / len(expected) if expected else 0.0
    has_errors = any(issue.severity == "error" for issue in issues)
    complete = (
        not has_errors
        and not unprocessed
        and not missing_sections
        and not out_of_range
        and not (failed_chunks and config.fail_on_failed_chunks)
        and not (truncated and config.fail_on_truncation)
    )

    return CoverageValidatorOutput(
        document_id=doc_id,
        complete=complete,
        expected_pages=expected,
        processed_pages=valid_processed,
        unprocessed_pages=unprocessed,
        out_of_range_pages=out_of_range,
        duplicate_page_refs=duplicate_refs,
        covered_sections=covered_sections,
        missing_sections=missing_sections,
        review_sections=review_sections,
        failed_chunks=failed_chunks,
        truncated=truncated,
        page_coverage_ratio=round(ratio, 4),
        issues=issues,
        warnings=warnings,
    )


class CoverageValidatorTool(BaseTool):
    """Validate page, chunk, truncation, and required PI section coverage."""

    name = "coverage_validator"
    version = "1.0.0"
    description = "Verify expected pages, chunks, truncation, and required sections were processed"
    input_model = CoverageValidatorInput
    output_model = CoverageValidatorOutput
    config_model = CoverageValidatorConfig
    uses_llm = False

    async def run(
        self, config: CoverageValidatorConfig, data: CoverageValidatorInput, ctx: ToolContext
    ) -> CoverageValidatorOutput:
        return await asyncio.to_thread(validate_coverage, config, data)
