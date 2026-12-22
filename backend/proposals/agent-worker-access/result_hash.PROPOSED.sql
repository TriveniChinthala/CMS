-- Disposable D04 fixture only. Production migration and privileges await review.
BEGIN;
DO $$ BEGIN
  IF current_database() !~ '^(as013a_shared[a-z0-9_]*_tests?|cms_agent_[a-z0-9_]+_test)$'
     OR host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1'
     OR current_setting('cms.agent_result_hash_prototype', true)
        IS DISTINCT FROM 'isolated-test-only' THEN
    RAISE EXCEPTION 'D04 requires an explicitly isolated loopback test database';
  END IF;
END $$;
ALTER TABLE agent.execution_results
  ADD COLUMN result_hash_algorithm text,
  ADD CONSTRAINT d04_proposed_canonical_result
  CHECK (
    result_hash_algorithm IS NULL OR (
      result_hash_algorithm = 'jcs-rfc8785-sha256-v1'
      AND outcome = 'COMPLETED'
      AND result_payload IS NOT NULL
      AND result_sha256 IS NOT NULL
      AND result_sha256 ~ '^[a-f0-9]{64}$'
    )
  );
COMMIT;
