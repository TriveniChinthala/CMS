import { db, pool, withTransaction } from "../src/db/pg/index.js";
import { config } from "../src/config/env.js";
import { regularHarvestToolRecords } from "../src/services/agentStudio/catalog.js";
import { ensureAgentToolRegistry } from "../src/services/agentStudio/toolSeed.js";

try {
  const records = regularHarvestToolRecords();
  if (records.length !== 6) throw new Error("The canonical Harvest release requires six tool fingerprints");
  if (!process.argv.includes("--apply")) {
    console.log(JSON.stringify(Object.fromEntries(records.map((tool) => [`${tool.name}@${tool.version}`, tool.metadata_sha256]))));
  } else {
    if (!config.agentStudio.regularHarvestApproved || config.agentStudio.isolatedAwsEndpoint || config.agentStudio.localActivation)
      throw new Error("Registration requires the regular Harvest release switch with isolated activation disabled");
    const expected = process.argv.find((value) => value.startsWith("--database="))?.slice("--database=".length);
    const target = await db.get<{ name: string }>("SELECT current_database() AS name");
    if (!expected || expected !== target?.name) throw new Error("Confirm the exact approved target database with --database");
    const schema = await db.get<{ ready: boolean }>(`SELECT
      to_regprocedure('agent.regular_worker_provider_rows(uuid,uuid,bigint,text)') IS NOT NULL
      AND EXISTS(SELECT FROM pg_constraint WHERE conrelid='agent.execution_results'::regclass
        AND conname='agent_regular_result_checksum' AND convalidated)
      AND EXISTS(SELECT FROM pg_policies WHERE schemaname='agent' AND tablename='approval_tasks'
        AND policyname='agent_regular_worker_tenant' AND permissive='RESTRICTIVE') AS ready`);
    if (!schema?.ready) throw new Error("Apply the regular completion, checksum and scoped Harvest approval SQL first");
    await withTransaction((tx) => ensureAgentToolRegistry(tx, records));
  }
} finally {
  await pool.end();
}
