import type { Db } from "../../db/pg/index.js";
import { config } from "../../config/env.js";
import type { ToolRegistryEntry } from "./specValidator.js";
import { loadLocalCandidateRecords, loadSeedCatalogRecords } from "./toolSeed.js";
import { withAgentTx } from "./agentDb.js";

export interface ToolCatalogItem extends ToolRegistryEntry {
  id: string;
  description: string;
  uses_llm: boolean;
  timeout_seconds: number;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  metadata_sha256: string;
  created_at: string;
}

export interface ToolAvailability {
  registered: true;
  runtime_availability: "unknown" | "observed";
  /** The tool may be used in new or edited workflows and in new jobs here. */
  designer_available: boolean;
  /** Why it may not, in words an administrator can act on. Null when available. */
  restriction_reason: string | null;
  /** Original candidate catalog membership. Runtime releases are checked separately. */
  local_candidate: boolean;
  /** True when the tool is retained only for previously pinned workflows / in-flight jobs. */
  deprecated?: boolean;
  /** Logical catalogue group for Designer clarity. */
  category?: "primary" | "supporting" | "validator" | "historical";
}

export const DEPRECATED_LEGACY_PINS = new Set([
  "harvest_read_documents@0.1.0",
  "harvest_ground_claims@0.1.0",
  "harvest_review_drafts@0.1.0",
  "pdf_extract@3.1.0",
  "rich_pdf_project_pi@0.1.0",
]);

export const RETIRED_PERSISTENCE_PINS = new Set([
  "database_writer@1.0.0",
  "database_writer@2.0.0",
]);

const PRIMARY_PINS = new Set([
  "pdf_extract@2.0.0",
  "pdf_extract@2.1.0",
  "chunker@1.0.0",
  "chunker@1.1.0",
  "pi_section_extract@2.0.0",
  "claim_finder@1.0.0",
  "claim_finder@1.1.0",
  "claim_finder@1.2.0",
  "evidence_evaluator@1.0.0",
  "evidence_evaluator@1.1.0",
  "evidence_evaluator@1.2.0",
  "llm_task@1.0.0",
]);

const SPECIALIZED_VALIDATOR_PINS = new Set([
  "pi_result_validator@1.0.0",
]);

export function toolCategoryOf(name: string, version: string): NonNullable<ToolAvailability["category"]> {
  const pin = `${name}@${version}`;
  if (DEPRECATED_LEGACY_PINS.has(pin) || RETIRED_PERSISTENCE_PINS.has(pin)) return "historical";
  if (PRIMARY_PINS.has(pin)) return "primary";
  if (SPECIALIZED_VALIDATOR_PINS.has(pin)) return "validator";
  return "supporting";
}

let candidatePins: Set<string> | null = null;
const harvestPins = new Set([
  "harvest_read_documents@0.1.0", "harvest_ground_claims@0.1.0", "evidence_evaluator@1.0.0",
  "duplicate_check@1.0.0", "human_approval@1.0.0", "harvest_review_drafts@0.1.0",
]);
let releasedHarvestTools: ReturnType<typeof loadSeedCatalogRecords> | undefined;

export function regularHarvestToolRecords() {
  return releasedHarvestTools ??= [...loadSeedCatalogRecords(), ...loadLocalCandidateRecords()]
    .filter((tool) => harvestPins.has(`${tool.name}@${tool.version}`));
}

export function regularCompletionAllowed(tenantId?: number): boolean {
  const { regular, workerCompletionSecret, workerCompletionWorkerId } = config.agentStudio;
  return !!(regular && workerCompletionSecret && workerCompletionWorkerId &&
    (tenantId === undefined || regular.tenantId === tenantId));
}

export function regularHarvestAllowed(tenantId?: number): boolean {
  const { regular, regularHarvestApproved } = config.agentStudio;
  if (!regular || !regularHarvestApproved || !regularCompletionAllowed(tenantId)) return false;
  const tools = regularHarvestToolRecords();
  return tools.length === harvestPins.size && tools.every((tool) =>
    regular.toolPins[`${tool.name}@${tool.version}`] === tool.metadata_sha256);
}

export function regularHarvestJobAllowed(tenantId: number, job: { feature_key: string; created_at: string }): boolean {
  return job.feature_key === "harvest_claims" && regularHarvestAllowed(tenantId) &&
    new Date(job.created_at).getTime() >= Date.parse(config.agentStudio.regular!.newJobsSince);
}
function localCandidatePins(): Set<string> {
  if (!candidatePins) {
    try {
      candidatePins = new Set(
        loadLocalCandidateRecords().map((t) => `${t.name}@${t.version}`),
      );
    } catch {
      candidatePins = new Set();
    }
  }
  return candidatePins;
}

/**
 * Generic server-side availability of a registered tool pin for authoring and new jobs.
 * Separates historical inactivity, local runtime activation, and exact SHA-256
 * release pin verification — without coupling unrelated reusable tools to specific
 * business features like PI or Harvest.
 */
export function toolAvailability(tool: {
  name: string;
  version: string;
  is_active: boolean;
  metadata_sha256?: string;
}, tenantId?: number): ToolAvailability {
  const local_candidate = localCandidatePins().has(`${tool.name}@${tool.version}`);
  const registration = { registered: true, runtime_availability: "unknown" } as const;
  if (!tool.is_active)
    return {
      ...registration,
      designer_available: false,
      restriction_reason: "This tool version is inactive in the registry.",
      local_candidate,
    };
  const pin = `${tool.name}@${tool.version}`;
  const category = toolCategoryOf(tool.name, tool.version);
  if (DEPRECATED_LEGACY_PINS.has(pin))
    return {
      ...registration,
      designer_available: false,
      deprecated: true,
      category: "historical",
      restriction_reason: "Deprecated legacy tool retained only for existing pinned workflows and in-flight jobs. Use reusable tools with For Each / Collect instead.",
      local_candidate,
    };
  if (RETIRED_PERSISTENCE_PINS.has(pin))
    return {
      ...registration,
      designer_available: false,
      deprecated: true,
      category: "historical",
      restriction_reason: "Retired from normal workflow authoring. Job results and database completion are persisted automatically by the runtime; retained only for existing pinned workflows.",
      local_candidate,
    };
  const regular = config.agentStudio.regular;
  const tenantAuthorized = !regular || tenantId === undefined || regular.tenantId === tenantId;
  const releasedPin = Boolean(
    regular && tenantAuthorized && tool.metadata_sha256 && regular.toolPins[pin] === tool.metadata_sha256,
  );
  if (local_candidate && !config.agentStudio.localActivation && !releasedPin)
    return {
      ...registration,
      designer_available: false,
      deprecated: false,
      category,
      restriction_reason: config.agentStudio.regular
        ? "This tool requires an approved release entry with a matching Worker SHA-256 fingerprint."
        : "This tool requires an activated local runtime or an approved release entry with a matching Worker SHA-256 fingerprint.",
      local_candidate,
    };
  return { ...registration, designer_available: true, deprecated: false, category, restriction_reason: null, local_candidate };
}

export function regularValidatedPiAllowed(tenantId?: number): boolean {
  const { regular, regularValidatedPiApproved } = config.agentStudio;
  return !!(regular && regularValidatedPiApproved && regular.toolPins["pi_result_validator@1.0.0"] &&
    (tenantId === undefined || regular.tenantId === tenantId));
}

export async function listToolCatalog(
  db: Db,
  opts: { includeInactive?: boolean } = {},
): Promise<ToolCatalogItem[]> {
  const where = opts.includeInactive ? "" : "WHERE is_active = true";
  return db.all<ToolCatalogItem>(
    `SELECT id, name, version, description, uses_llm, timeout_seconds,
            input_schema, output_schema, config_schema, metadata_sha256, is_active, created_at
       FROM agent.tool_registry
       ${where}
      ORDER BY name ASC, version DESC`,
  );
}

/** Catalog rows with their server-computed availability (AI Playground). */
export async function listToolCatalogWithAvailability(db: Db, tenantId: number) {
  const [tools, observed] = await Promise.all([
    listToolCatalog(db, { includeInactive: true }), getObservedToolPins(tenantId),
  ]);
  return tools.map((tool) => ({ ...tool, ...observedToolAvailability(tool, observed, tenantId) }));
}

/** A recent completed step is evidence for the exact executed fingerprint. */
export async function getObservedToolPins(tenantId: number) {
  const rows = await withAgentTx(tenantId, (tx) => tx.all<{ pin: string; digest: string }>(`
    SELECT DISTINCT s.tool_name || '@' || s.tool_version AS pin,
           j.pinned->'tools'->(s.tool_name || '@' || s.tool_version)->>'metadata_sha256' AS digest
      FROM agent.execution_jobs j
      JOIN agent.execution_steps s ON s.job_id = j.id AND s.tenant_id = j.tenant_id
     WHERE j.tenant_id = ? AND j.worker_id IS NOT NULL AND s.status = 'COMPLETED'
       AND j.started_at >= now() - interval '10 minutes'`, [tenantId]));
  return new Set(rows.map(({ pin, digest }) => `${pin}:${digest}`));
}

export function observedToolAvailability(tool: ToolCatalogItem, observed: Set<string>, tenantId?: number): ToolAvailability {
  const availability = toolAvailability(tool, tenantId);
  return observed.has(`${tool.name}@${tool.version}:${tool.metadata_sha256}`)
    ? { ...availability, runtime_availability: "observed" }
    : availability;
}

export async function getToolCatalogEntry(
  db: Db,
  name: string,
  version: string,
): Promise<ToolCatalogItem | undefined> {
  return db.get<ToolCatalogItem>(
    `SELECT id, name, version, description, uses_llm, timeout_seconds,
            input_schema, output_schema, config_schema, metadata_sha256, is_active, created_at
       FROM agent.tool_registry
      WHERE name = ? AND version = ?`,
    [name, version],
  );
}
