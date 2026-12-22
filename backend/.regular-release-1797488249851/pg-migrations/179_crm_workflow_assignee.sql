-- Migration 179: the person who decides next, picked by the sender.
--
-- When a CRM Email workflow review moves to a single-approver stage (submit, approve forward, send back
-- a step), the sender picks one holder of that stage's role, like the document flow's "Assign to".
-- Only that person decides there, and only they are told and see the task. A stage needing several
-- approvers stays open to every holder (assigned_user_id NULL). Each move records whom it went to.
ALTER TABLE crm_workflow_instances ADD COLUMN IF NOT EXISTS assigned_user_id integer REFERENCES users(id);
ALTER TABLE crm_workflow_transitions ADD COLUMN IF NOT EXISTS assigned_to integer REFERENCES users(id);
