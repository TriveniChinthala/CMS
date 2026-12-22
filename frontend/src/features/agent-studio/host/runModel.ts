import { editableSpec, objectValue } from "../designer/designerModel";

const matchesMajor = (version: unknown, major: number) =>
  typeof version === "string" && new RegExp(`^${major}\\.\\d+\\.\\d+$`).test(version);

export function runProfile(spec: unknown): "pdf" | "pi" | undefined {
  if (!editableSpec(spec) || spec.inputs.file !== "DocumentRef") return;
  const steps = spec.steps;
  if (
    steps.length === 1 &&
    steps[0]?.type === "pdf_extract" &&
    matchesMajor(steps[0].tool_version, 2) &&
    Object.keys(spec.inputs).length === 1
  )
    return "pdf";
  const hasPdf = steps[0]?.type === "pdf_extract" && matchesMajor(steps[0].tool_version, 2);
  const hasSections =
    steps[1]?.type === "pi_section_extract" && matchesMajor(steps[1].tool_version, 2);
  const tailAllowed = steps.slice(2).every(
    (s) =>
      (s.type === "pi_result_validator" && matchesMajor(s.tool_version, 1)) ||
      (s.type === "database_writer" && matchesMajor(s.tool_version, 1)),
  );
  if (
    hasPdf &&
    hasSections &&
    tailAllowed &&
    Object.keys(spec.inputs).length === 3 &&
    spec.inputs.taxonomy === "SectionTaxonomy" &&
    spec.inputs.required_section_codes === "list[str]"
  )
    return "pi";
  return undefined;
}

export function piReviewInputs(taxonomyText: string, codesText: string) {
  let taxonomy: unknown;
  try {
    taxonomy = JSON.parse(taxonomyText);
  } catch {
    throw new Error("Enter the approved PI taxonomy as JSON.");
  }
  if (
    !objectValue(taxonomy) ||
    typeof taxonomy.taxonomy_id !== "string" ||
    !taxonomy.taxonomy_id.trim() ||
    typeof taxonomy.version !== "string" ||
    !taxonomy.version.trim() ||
    !Array.isArray(taxonomy.entries) ||
    !taxonomy.entries.length
  ) {
    throw new Error(
      "The PI taxonomy needs a taxonomy ID, version, and entries.",
    );
  }
  const codes = new Set<string>();
  for (const entry of taxonomy.entries) {
    if (
      !objectValue(entry) ||
      typeof entry.code !== "string" ||
      !entry.code.trim() ||
      typeof entry.title !== "string" ||
      !entry.title.trim() ||
      codes.has(entry.code)
    ) {
      throw new Error("Each taxonomy entry needs a unique code and title.");
    }
    codes.add(entry.code);
  }
  const required = codesText
    .split(/[\n,]/)
    .map((code) => code.trim())
    .filter(Boolean);
  if (
    new Set(required).size !== required.length ||
    required.some((code) => !codes.has(code))
  ) {
    throw new Error(
      "Required section codes must be unique and present in the taxonomy.",
    );
  }
  return { taxonomy, required_section_codes: required };
}
