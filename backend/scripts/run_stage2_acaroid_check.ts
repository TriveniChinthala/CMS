import dotenv from "dotenv";
import path from "node:path";
import pg from "pg";
import { toPgPlaceholders, type Db, type RunResult } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { fetchStage2Context } from "../src/services/compliance/stage2Providers.js";

// Load backend/.env
dotenv.config({ path: path.resolve(process.cwd(), "backend/.env") });

function makeDb(q: pg.Pool): Db {
  return {
    all: async <T>(sql: string, params: unknown[] = []) => {
      const res = await q.query(toPgPlaceholders(sql), params);
      return res.rows as T[];
    },
    get: async <T>(sql: string, params: unknown[] = []) => {
      const res = await q.query(toPgPlaceholders(sql), params);
      return res.rows[0] as T | undefined;
    },
    run: async (sql: string, params: unknown[] = []): Promise<RunResult> => {
      const res = await q.query(toPgPlaceholders(sql), params);
      return {
        changes: res.rowCount ?? 0,
        lastInsertRowid: (res.rows[0] as Record<string, unknown> | undefined)?.id as number | undefined,
      };
    },
  };
}

async function main() {
  const dbUrl = process.env.DATABASE_URL || "postgres://postgres:root@localhost:5432/sciagencms_copy";
  console.log(`Connecting to: ${dbUrl.replace(/:[^:@]+@/, ":***@")}`);

  const pool = new pg.Pool({ connectionString: dbUrl });
  const db = makeDb(pool);

  try {
    // 1. Identify ACAROID document
    const doc = await pool.query(`
      SELECT d.id, d.tenant_id, d.brand_id, d.title, d.target_country, d.pi_document_id,
             b.name as brand_name
      FROM documents d
      LEFT JOIN brands b ON b.id = d.brand_id
      WHERE d.id = 7
    `);

    if (doc.rows.length === 0) {
      console.error("Document #7 not found!");
      process.exit(1);
    }

    const row = doc.rows[0];
    console.log("\n=======================================================");
    console.log("   STAGE 2 READ-ONLY PROVIDER CHECK: ACAROID (Doc #7)");
    console.log("=======================================================");
    console.log(`Document ID:     ${row.id}`);
    console.log(`Document Title:  ${row.title}`);
    console.log(`Tenant ID:       ${row.tenant_id}`);
    console.log(`Brand ID:        ${row.brand_id} (${row.brand_name})`);
    console.log(`Target Country:  ${row.target_country}`);
    console.log(`Linked PI ID:    ${row.pi_document_id}`);
    console.log("-------------------------------------------------------\n");

    const tdb = getTenantDb(db, row.tenant_id);

    // 2. Fetch Stage 2 Providers Context
    const stage2Result = await fetchStage2Context(tdb, row.id);

    // 3. Display each provider's status and data
    console.log("PROVIDER 1: pi_document");
    console.log(`  Status:  [${stage2Result.provider_statuses.pi_document.status.toUpperCase()}]`);
    console.log(`  Reason:  ${stage2Result.provider_statuses.pi_document.reason}`);
    if (stage2Result.pi) {
      console.log(`  PI ID:   ${stage2Result.pi.pi_id} (Version: ${stage2Result.pi.pi_version}, Status: ${stage2Result.pi.status})`);
      console.log("  Sections Resolved (5 canonical):");
      for (const [code, sec] of Object.entries(stage2Result.pi.sections)) {
        console.log(`    - [${code}] (ID: ${sec.section_id}, Matched By: ${sec.matched_by}): "${sec.section_name}" -> ${sec.content?.length ?? 0} chars`);
      }
    }
    console.log("");

    console.log("PROVIDER 2: claims_library");
    console.log(`  Status:  [${stage2Result.provider_statuses.claims_library.status.toUpperCase()}]`);
    console.log(`  Reason:  ${stage2Result.provider_statuses.claims_library.reason}`);
    if (stage2Result.claims) {
      console.log(`  Total Claims:          ${stage2Result.claims.items.length}`);
      console.log(`  Fair Balance Pairings: ${stage2Result.claims.fair_balance_pairings.length}`);
      for (const cl of stage2Result.claims.items) {
        console.log(`    - Claim #${cl.id} [${cl.claim_type}] (${cl.approval_status}): "${cl.claim_text.substring(0, 50)}..."`);
        console.log(`      References: ${cl.references.length}, Pairings: ${cl.pairings.length}`);
      }
    }
    console.log("");

    console.log("PROVIDER 3: brand_design_guidelines");
    console.log(`  Status:  [${stage2Result.provider_statuses.brand_design_guidelines.status.toUpperCase()}]`);
    console.log(`  Reason:  ${stage2Result.provider_statuses.brand_design_guidelines.reason}`);
    if (stage2Result.brand_design) {
      console.log(`  Brand ID:             ${stage2Result.brand_design.brand_id ?? "null (Tenant Default)"}`);
      console.log(`  Primary Color:        ${stage2Result.brand_design.primary_color}`);
      console.log(`  Secondary Color:      ${stage2Result.brand_design.secondary_color}`);
      console.log(`  Primary Font:         ${stage2Result.brand_design.primary_font}`);
      console.log(`  Safety Section Min %: ${stage2Result.brand_design.safety_section_min_pct}%`);
      console.log(`  Logo Position:        ${stage2Result.brand_design.logo_position}`);
    }
    console.log("\n=======================================================");
    console.log("VERIFICATION: STRICTLY READ-ONLY (0 writes performed)");
    console.log("=======================================================\n");

  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Execution failed:", err);
  process.exit(1);
});
