import { db, pool, withTransaction } from "../src/db/pg/index.js";
import { config } from "../src/config/env.js";
import { ensureAgentToolRegistry, loadLocalCandidateRecords } from "../src/services/agentStudio/toolSeed.js";

try {
  const record = loadLocalCandidateRecords().find((tool) => tool.name === "pi_result_validator" && tool.version === "1.0.0");
  if (!record) throw new Error("Canonical PI validator metadata is missing");
  if (!process.argv.includes("--apply")) {
    console.log(JSON.stringify({ name: record.name, version: record.version, metadata_sha256: record.metadata_sha256 }));
  } else {
    if (!config.agentStudio.regularValidatedPiApproved || config.agentStudio.isolatedAwsEndpoint) {
      throw new Error("Registration requires the approved regular validated PI release");
    }
    const expected = process.argv.find((value) => value.startsWith("--database="))?.slice("--database=".length);
    const target = await db.get<{ name: string }>("SELECT current_database() AS name");
    if (!expected || expected !== target?.name) throw new Error("Confirm the exact approved target database with --database");
    const d04 = await db.get<{ installed: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_constraint
      WHERE conrelid='agent.execution_results'::regclass AND conname='agent_regular_result_checksum' AND convalidated) AS installed`);
    if (!d04?.installed) throw new Error("Apply the approved regular D04 schema before registering PI Validator");
    await withTransaction((tx) => ensureAgentToolRegistry(tx, [record]));
  }
} finally {
  await pool.end();
}
