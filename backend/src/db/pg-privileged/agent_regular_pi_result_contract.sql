-- DBA-operated D04 release preparation. Do not enable the validated PI release until
-- this constraint and the Worker/CMS tool fingerprint have passed acceptance.
BEGIN;
ALTER TABLE agent.execution_results ADD COLUMN IF NOT EXISTS result_hash_algorithm text;
ALTER TABLE agent.execution_results DROP CONSTRAINT IF EXISTS agent_regular_result_checksum;
ALTER TABLE agent.execution_results ADD CONSTRAINT agent_regular_result_checksum CHECK (
  result_hash_algorithm IS NULL OR (
    result_hash_algorithm = 'jcs-rfc8785-sha256-v1' AND outcome = 'COMPLETED'
    AND result_payload IS NOT NULL AND result_sha256 IS NOT NULL AND result_sha256 ~ '^[a-f0-9]{64}$'
  )
);
COMMIT;
