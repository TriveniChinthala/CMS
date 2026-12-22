-- Migration 173: CRM Email Template States — the business-level states of an email template,
-- the same feature Document States gives documents (name, colour, order, active flag), kept in
-- their own table so email states never leak into document reporting and vice versa.
--
-- A stage of a CRM Email workflow (lifecycles.applies_to = 'crm_email', migration 171) may map to
-- one of these states through stages.crm_email_state_id. While a submission stands at that stage,
-- the template wears the state's name and colour across the app (lists, review page, badges);
-- the workflow runtime (migration 172) snapshots the mapping onto the instance at submit.
--
-- Defaults are seeded per tenant on boot (services/crmEmailStates.ts), insert-if-missing by
-- (tenant_id, slug), and existing CRM workflow stages are mapped once by a name heuristic —
-- admins re-map per stage in the Designer afterwards.

CREATE TABLE IF NOT EXISTS crm_email_states (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name        text NOT NULL,
  slug        text NOT NULL,
  description text,
  color       text NOT NULL DEFAULT '#64748B',
  sort_order  integer NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

ALTER TABLE stages ADD COLUMN IF NOT EXISTS crm_email_state_id integer REFERENCES crm_email_states (id) ON DELETE SET NULL;
