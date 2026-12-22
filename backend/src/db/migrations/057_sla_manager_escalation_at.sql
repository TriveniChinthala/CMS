-- 057_sla_manager_escalation_at.sql
-- Separate tracking column for manager escalation (2+ working days overdue).
-- Phase 1 (approver notification) is tracked by last_sla_breach_notified_at.
-- Phase 2 (manager escalation) needs its own timestamp so docs that received
-- a phase-1 notification at day-1 can still trigger a phase-2 at day-2+.

ALTER TABLE documents ADD COLUMN last_sla_manager_escalated_at TEXT;
