-- CMS-173: generic tenant-level nav feature flag, replacing the hardcoded
-- tenant?.slug === "wockhardt" check in frontend/src/components/app-sidebar.tsx
-- (promotes PI Documents + Claims Library to top-level nav).
--
-- Defaults false so every existing tenant keeps today's behavior unchanged;
-- backfilled true only for wockhardt, whose nav already looked like this.
-- Super-admin can toggle it per tenant going forward (see routes/platform.ts).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS promote_pi_claims_nav boolean NOT NULL DEFAULT false;

UPDATE tenants SET promote_pi_claims_nav = true WHERE slug = 'wockhardt';
