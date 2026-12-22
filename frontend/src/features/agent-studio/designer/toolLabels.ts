const toolLabels: Record<string, [string, string]> = {
  for_each: ["For Each Group", "Control"],
  collect: ["Collect / Flatten", "Control"],
  pdf_extract: ["PDF Reader", "Documents"],
  chunker: ["Text Chunker", "Documents"],
  pi_section_extract: ["PI Section Extractor", "Documents"],
  pi_result_validator: ["PI Result Validator", "Validation"],
  database_writer: ["Database Writer", "Documents"],
  rich_pdf_project_pi: ["PDF to PI Document (Legacy)", "Documents"],
  claim_finder: ["Claim Finder", "Claims"],
  harvest_read_documents: ["Harvest Document Reader (Legacy)", "Legacy"],
  harvest_ground_claims: ["Harvest Claim Grounding (Legacy)", "Legacy"],
  evidence_evaluator: ["Evidence Evaluator", "Validation"],
  duplicate_check: ["Duplicate Check", "Validation"],
  harvest_review_drafts: ["Harvest Draft Review (Legacy)", "Legacy"],
  source_verifier: ["Source Verifier", "Validation"],
  output_formatter: ["Claim Output Formatter", "Claims"],
  safety_check: ["Safety Check", "Validation"],
  coverage_validator: ["Coverage Validator", "Validation"],
  human_approval: ["Human Approval", "Approvals"],
  llm_task: ["LLM Task", "AI"],
};

export const displayField = (name: string) =>
  name.replace(/_/g, " ").replace(/(^| )\w/g, (letter) => letter.toUpperCase());
export const toolTitle = (name: string) => toolLabels[name]?.[0] ?? displayField(name);
export const toolCategory = (name: string) => toolLabels[name]?.[1] ?? "Other";
