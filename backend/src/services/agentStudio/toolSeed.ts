import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../db/pg/index.js";
import { AGENT_STUDIO_ASSETS_DIR } from "../../lib/appPaths.js";
import { logger } from "../../lib/logger.js";

export interface ToolSeedRecord {
  name: string;
  version: string;
  description: string;
  uses_llm: boolean;
  timeout_seconds?: number;
  production_ready?: boolean;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  config_schema?: Record<string, unknown> | null;
  metadata_sha256: string;
}

export interface ToolRegistrySeedResult {
  discovered: string[];
  inserted: string[];
  unchanged: string[];
}

export class RegistrySeedConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistrySeedConflictError";
  }
}

export function loadSeedCatalogRecords(
  seedFilePath = path.join(AGENT_STUDIO_ASSETS_DIR, "tool_registry_seed.json"),
): ToolSeedRecord[] {
  const raw = fs.readFileSync(seedFilePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("tool_registry_seed.json must contain a JSON array");
  }
  return parsed as ToolSeedRecord[];
}

/**
 * Candidate tools whose contracts were agreed for local integration only
 * (Harvest Claims, Human Approval, D03 advanced PDF/PI). Seeded only when
 * `config.agentStudio.localActivation` is on.
 */
export function loadLocalCandidateRecords(
  seedFilePath = path.join(AGENT_STUDIO_ASSETS_DIR, "tool_registry_local_candidates.json"),
): ToolSeedRecord[] {
  return loadSeedCatalogRecords(seedFilePath);
}

/**
 * Idempotently populate `agent.tool_registry` from the canonical frozen seed,
 * rejecting incompatible `metadata_sha256` changes on existing `(name, version)`
 * contracts and excluding non-production-ready tools (e.g., `human_approval`).
 */
export async function ensureAgentToolRegistry(
  db: Db,
  records?: ToolSeedRecord[],
): Promise<ToolRegistrySeedResult> {
  const items = records ?? loadSeedCatalogRecords();
  const discovered: string[] = [];
  const inserted: string[] = [];
  const unchanged: string[] = [];

  for (const item of items) {
    if (item.production_ready === false) continue;

    const key = `${item.name}@${item.version}`;
    discovered.push(key);

    const existing = await db.get<{ metadata_sha256: string }>(
      "SELECT metadata_sha256 FROM agent.tool_registry WHERE name = ? AND version = ?",
      [item.name, item.version],
    );

    if (existing) {
      if (existing.metadata_sha256 !== item.metadata_sha256) {
        throw new RegistrySeedConflictError(
          `Cannot overwrite existing tool_registry entry ${key}: stored metadata_sha256=${existing.metadata_sha256} != candidate=${item.metadata_sha256}`,
        );
      }
      unchanged.push(key);
      continue;
    }

    const timeoutSeconds = Math.max(1, Math.round(Number(item.timeout_seconds ?? 300)));
    await db.get(
      `INSERT INTO agent.tool_registry (
         name, version, description, uses_llm, timeout_seconds,
         input_schema, output_schema, config_schema, metadata_sha256, is_active
       ) VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, true)
       RETURNING id`,
      [
        item.name,
        item.version,
        item.description,
        Boolean(item.uses_llm),
        timeoutSeconds,
        JSON.stringify(item.input_schema),
        JSON.stringify(item.output_schema),
        item.config_schema != null ? JSON.stringify(item.config_schema) : null,
        item.metadata_sha256,
      ],
    );
    inserted.push(key);
  }

  logger.info(
    { discovered: discovered.length, inserted: inserted.length, unchanged: unchanged.length },
    "Agent tool registry seed verified",
  );
  return { discovered, inserted, unchanged };
}
