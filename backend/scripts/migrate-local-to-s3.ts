import { db, pool } from "../src/db/pg/index.ts";
import { getTenantDb } from "../src/db/pg/tenantDb.ts";
import { migrateLocalAssetsToS3 } from "../src/services/storageConfig.ts";

const tenantId = Number(process.argv[2] ?? "2");
if (!Number.isInteger(tenantId) || tenantId <= 0) {
  console.error("usage: tsx scripts/migrate-local-to-s3.ts <tenantId>");
  process.exit(1);
}

const result = await migrateLocalAssetsToS3(tenantId, getTenantDb(db, tenantId));
console.log(JSON.stringify(result, null, 2));
await pool.end();
if (result.errors.length > 0) process.exit(1);
