-- 003_auth.sql — auth performance indexes
-- All columns already exist from 001_initial.sql and 002_tenant_core.sql.
-- This migration adds indexes to support fast login lookups.

CREATE INDEX IF NOT EXISTS idx_users_tenant_email ON users (tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_super_admins_email ON super_admins (email);
CREATE INDEX IF NOT EXISTS idx_users_status ON users (status);
