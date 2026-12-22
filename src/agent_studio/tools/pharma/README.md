# Pharmaceutical tools
Domain knowledge lives here. No CMS CRUD, no CMS database access, no approval logic.

| Folder | Tool name | Input -> output | Notes |
|---|---|---|---|
| `section_extraction/` | `section.extract` | `NormalizedDocument` + `SectionTaxonomy` -> sections | Deterministic taxonomy matching. Ambiguous and unmatched headings are flagged for review. |
| `claim_extraction/` | `claim.extract` | `NormalizedDocument` -> claims | Uses a configured LLM alias and keeps candidates with verbatim quotes from a single source block. A provider adapter is required for live runs. |
| `duplicate_check/` | `duplicate.check` | Claims from one document -> duplicate groups | Flags repeated quotes across distinct source locations and keeps each occurrence's original citation. |
| `evidence_mapping/` | `evidence.map` | claims + sections -> `EvidenceMappingResult` | Uses a configured LLM alias to assess support and verifies quotes against the supplied sections. Missing evidence yields `insufficient_evidence`. |
| `output_validation/` | `output.validate` | normalized source + PI or Harvest results -> `ValidationReport` | Checks PI section boundaries or verifies Harvest claim and evidence quotes and references against their respective sources. |
| `coverage_validation/` | `coverage.validate` | PI extraction + taxonomy + required codes -> coverage report | Reports covered sections, missing sections, and sections that need review. |

Prompts belong inside the tool folder (`prompts/v1.txt`). `schemas.py` in each folder is the agreed contract.
