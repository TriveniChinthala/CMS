-- Migration 178: "Send to initiator" — a stage permission of CRM Email workflows.
--
-- A stage with can_send_to_initiator lets its role holders return the template straight to its
-- creator, skipping the earlier stages (it needs at least one comment on the email). Every other
-- stage sends back one step, to the previous stage of the route (or the Designer's send-back
-- target). Like Requires E-signature, it is set per stage in the Designer.
ALTER TABLE stages ADD COLUMN IF NOT EXISTS can_send_to_initiator smallint NOT NULL DEFAULT 0;

-- The decision is recorded and signed under its own name.
ALTER TABLE crm_workflow_tasks DROP CONSTRAINT IF EXISTS crm_workflow_tasks_action_check;
ALTER TABLE crm_workflow_tasks
  ADD CONSTRAINT crm_workflow_tasks_action_check CHECK (action IN ('approve', 'send_back', 'send_to_initiator', 'reject'));

ALTER TABLE crm_workflow_esignatures DROP CONSTRAINT IF EXISTS crm_workflow_esignatures_action_check;
ALTER TABLE crm_workflow_esignatures
  ADD CONSTRAINT crm_workflow_esignatures_action_check CHECK (action IN ('approve', 'send_back', 'send_to_initiator', 'reject'));
