-- Migration 186: the content every Approved Email must carry, per tenant and product (sprint 2: P0-6).
--
-- A tenant admin names, per product (or for all products), the fragments an email must contain: the ISI / safety
-- text, the fair-balance statement, a link to the Prescribing Information document and the company address. Each
-- points at an MLR-approved document, the approved source of that wording. Submit and publish refuse an email that
-- is missing one, and the footer address comes from here, never from code.
--
--   crm_email_required_content   one row per (tenant, product or all, kind)
-- Idempotent.

CREATE TABLE IF NOT EXISTS crm_email_required_content (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- NULL = every product of the tenant; a product's own row replaces the all-products row of the same kind.
  product_id    integer REFERENCES products (id) ON DELETE CASCADE,
  kind          text    NOT NULL CHECK (kind IN ('isi', 'fair_balance', 'pi_link', 'company_address')),
  -- The MLR-approved document the wording comes from (for pi_link: the PI document the email must link).
  document_id   integer NOT NULL REFERENCES documents (id) ON DELETE RESTRICT,
  -- The approved wording the email must contain (isi, fair_balance), or the address lines (company_address).
  text          text,
  created_by    integer REFERENCES users (id) ON DELETE SET NULL,
  created_at    text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at    text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_email_required_content
  ON crm_email_required_content (tenant_id, COALESCE(product_id, 0), kind);
