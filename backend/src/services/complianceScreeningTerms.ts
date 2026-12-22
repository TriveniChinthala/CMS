// Tenant-configurable flagged-term list for services/complianceScreen.ts's
// heuristic screen. See migration 040.
import type { TenantDb } from "../db/pg/tenantDb.js";

export interface ComplianceScreeningTermRow {
  id: number;
  term: string;
}

export async function listScreeningTerms(tdb: TenantDb): Promise<ComplianceScreeningTermRow[]> {
  return tdb.all<ComplianceScreeningTermRow>("SELECT id, term FROM compliance_screening_terms ORDER BY term");
}

// Convenience for the AI/MCP call sites that only need the plain string list
// to pass into screenClaimText.
export async function listScreeningTermStrings(tdb: TenantDb): Promise<string[]> {
  const rows = await listScreeningTerms(tdb);
  return rows.map((r) => r.term);
}

export async function addScreeningTerm(tdb: TenantDb, term: string): Promise<ComplianceScreeningTermRow> {
  const normalized = term.trim().toLowerCase();
  const dup = await tdb.get<{ id: number }>("SELECT id FROM compliance_screening_terms WHERE term = ?", [normalized]);
  if (dup) throw new Error("term_exists");
  return (await tdb.get<ComplianceScreeningTermRow>(
    "INSERT INTO compliance_screening_terms (term) VALUES (?) RETURNING id, term",
    [normalized],
  )) as ComplianceScreeningTermRow;
}

export async function deleteScreeningTerm(tdb: TenantDb, id: number): Promise<boolean> {
  const result = await tdb.run("DELETE FROM compliance_screening_terms WHERE id = ?", [id]);
  return (result.changes ?? 0) > 0;
}
