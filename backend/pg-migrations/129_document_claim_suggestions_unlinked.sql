-- CMS-275 (D275-3): when a claim link created from a suggestion is removed,
-- the suggestion goes back to 'suggested' so a rescan can offer it again.
-- unlinked_at records that a person took the link off, so the scan offers it
-- but never re-links it automatically (see autoAcceptEligibleSuggestions).
ALTER TABLE document_claim_suggestions ADD COLUMN IF NOT EXISTS unlinked_at timestamptz;
