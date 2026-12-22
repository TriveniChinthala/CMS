// Per-person workflow assignment (migration 064_workflow_assignment.sql).
//
// The canonical schema for this app lives in the raw SQL migrations under
// artifacts/api-server/src/db/migrations (better-sqlite3 runtime). These
// Drizzle definitions mirror the assignment-relevant columns so the shape of
// the feature is captured in lib/db/src/schema per the workflow-assignment
// spec. They are declarative documentation of the contract, not a runtime
// data path — do not `drizzle-kit push` them against the SQLite dev DB.
import { integer, pgTable, text } from "drizzle-orm/pg-core";

// documents.assigned_user_id — the single person a forward transition was
// assigned to; NULL means the legacy role-queue model (whole role sees it in
// My Tasks). Cleared back to NULL on every send_back transition.
export const documentsAssignment = pgTable("documents", {
  id: integer("id").primaryKey(),
  tenantId: integer("tenant_id").notNull(),
  currentStageId: integer("current_stage_id").notNull(),
  assignedUserId: integer("assigned_user_id"),
});

// document_transitions.assigned_user_id — immutable audit snapshot of who
// each forward step was assigned to at the time it was performed.
export const documentTransitionsAssignment = pgTable("document_transitions", {
  id: integer("id").primaryKey(),
  tenantId: integer("tenant_id").notNull(),
  documentId: integer("document_id").notNull(),
  performedBy: integer("performed_by").notNull(),
  actionType: text("action_type").notNull(),
  assignedUserId: integer("assigned_user_id"),
});

export type DocumentAssignmentRow = typeof documentsAssignment.$inferSelect;
export type DocumentTransitionAssignmentRow =
  typeof documentTransitionsAssignment.$inferSelect;
