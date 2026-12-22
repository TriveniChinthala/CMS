import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../db/pg/index.js";
import { AGENT_STUDIO_ASSETS_DIR } from "../../lib/appPaths.js";
import { listToolCatalog, toolAvailability } from "./catalog.js";
import { parseSafeYaml } from "./specValidator.js";

/** Injected at compile time by build.mjs from src/assets/agent-studio/templates/*.yaml. */
declare const __BUNDLED_WORKFLOW_TEMPLATES__: Record<string, string> | undefined;

const diskTemplateCache = new Map<string, string>();

/**
 * Starting points for new drafts: copies of the canonical workflows agreed with
 * the shared Worker (AGENT_INTEGRATION_WORKSPACE/workflows/canonical), plus a
 * PDF Reader workflow. A template is offered only when every tool pin it uses is
 * registered and available here, so a template never leads to an unsaveable draft.
 */
const TEMPLATES = [
  {
    id: "pdf_reader_v2",
    file: "pdf_reader_v2.yaml",
    label: "PDF Reader",
    description: "Read a CMS PDF into a normalized document (PDF Reader 2.0.0).",
    feature: null,
  },
  {
    id: "pi_extraction_v2",
    file: "pi_extraction_v2.yaml",
    label: "PI section extraction",
    description: "PDF Reader 2.0.0 and PI Section Extractor 2.0.0. Results can be reviewed; import needs the validated variant.",
    feature: "pi_extraction",
  },
  {
    id: "pi_validation_v2",
    file: "pi_validation_candidate_v2.yaml",
    label: "PI extraction with validation",
    description: "PDF Reader 2.0.0, PI Section Extractor 2.0.0 and PI Result Validator. Validated results can be imported into PI Documents.",
    feature: "pi_extraction",
  },
  {
    id: "rich_pi",
    file: "rich_pdf_pi_readiness_candidate.yaml",
    label: "Rich PDF and PI extraction",
    description: "Advanced PDF Reader 3.1.0, rich projection, PI Section Extractor and PI Result Validator.",
    feature: "pi_extraction",
  },
  {
    id: "harvest_claims_composable",
    file: "harvest_claims_composable.yaml",
    label: "Harvest Claims (Composable)",
    description: "Reusable tools with bounded For Each (PDF Reader, Safety Check, Chunker, Claim Finder, Source Verifier) → Collect → Evidence Evaluator → Duplicate Check → Output Formatter.",
    feature: "harvest_claims",
  },
  {
    id: "harvest_claims_approval",
    file: "harvest_claims_approval_candidate.yaml",
    label: "Harvest Claims (Legacy Wrapper)",
    description: "Legacy composite wrapper workflow retained for backward compatibility with existing published mappings.",
    feature: "harvest_claims",
  },
] as const;

function readCanonicalTemplateYaml(file: string): string {
  if (typeof __BUNDLED_WORKFLOW_TEMPLATES__ !== "undefined") {
    const bundled = __BUNDLED_WORKFLOW_TEMPLATES__[file];
    if (typeof bundled !== "string" || !bundled.trim()) {
      throw new Error(`Missing bundled workflow template: ${file}`);
    }
    return bundled;
  }
  const cached = diskTemplateCache.get(file);
  if (cached !== undefined) return cached;
  const loaded = fs.readFileSync(path.join(AGENT_STUDIO_ASSETS_DIR, "templates", file), "utf8");
  diskTemplateCache.set(file, loaded);
  return loaded;
}

export function validateTemplateYaml(file: string, yamlSpec: string): Record<string, unknown> {
  const spec = parseSafeYaml(yamlSpec);
  if (spec.schema_version !== 1 || typeof spec.agent !== "string" || !spec.agent.trim()) {
    throw new Error(`Invalid workflow template metadata in ${file}`);
  }
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
    throw new Error(`Workflow template ${file} must define at least one step`);
  }
  for (const step of spec.steps) {
    if (!step || typeof step !== "object" || typeof (step as Record<string, unknown>).type !== "string") {
      throw new Error(`Workflow template ${file} contains a step without type/tool_version`);
    }
    const rec = step as Record<string, unknown>;
    if (rec.type === "for_each") {
      if (!Array.isArray(rec.steps) || rec.steps.length === 0) {
        throw new Error(`Workflow template ${file} for_each step must define nested steps`);
      }
      for (const child of rec.steps) {
        if (
          !child ||
          typeof child !== "object" ||
          typeof (child as Record<string, unknown>).type !== "string" ||
          typeof (child as Record<string, unknown>).tool_version !== "string"
        ) {
          throw new Error(`Workflow template ${file} contains a nested step without type/tool_version`);
        }
      }
      continue;
    }
    if (rec.type === "collect") continue;
    if (typeof rec.tool_version !== "string") {
      throw new Error(`Workflow template ${file} contains a step without type/tool_version`);
    }
  }
  return spec;
}

export function validateWorkflowTemplates(): void {
  for (const t of TEMPLATES) {
    const yamlSpec = readCanonicalTemplateYaml(t.file);
    validateTemplateYaml(t.file, yamlSpec);
  }
}

export async function listWorkflowTemplates(db: Db, tenantId?: number) {
  const registered = await listToolCatalog(db);
  return TEMPLATES.map((t) => {
    const yamlSpec = readCanonicalTemplateYaml(t.file);
    const spec = validateTemplateYaml(t.file, yamlSpec);
    const steps = spec.steps as Array<Record<string, unknown>>;
    const collectPins = (list: Array<Record<string, unknown>>): string[] => {
      const out: string[] = [];
      for (const step of list) {
        if (step.type === "for_each" && Array.isArray(step.steps)) {
          out.push(...collectPins(step.steps as Array<Record<string, unknown>>));
        } else if (step.type !== "collect") {
          out.push(`${String(step.type)}@${String(step.tool_version)}`);
        }
      }
      return out;
    };
    const toolPins = collectPins(steps);
    const reasons: string[] = [];
    for (const pin of toolPins) {
      const tool = registered.find((r) => `${r.name}@${r.version}` === pin);
      if (!tool) reasons.push(`${pin} is not registered in this environment.`);
      else {
        const a = toolAvailability(tool, tenantId);
        if (!a.designer_available) reasons.push(`${pin}: ${a.restriction_reason}`);
      }
    }
    return {
      id: t.id,
      label: t.label,
      description: t.description,
      feature: t.feature,
      tools: toolPins,
      available: reasons.length === 0,
      restriction_reasons: [...new Set(reasons)],
      yaml_spec: yamlSpec,
      spec_json: spec,
    };
  });
}
