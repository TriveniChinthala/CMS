-- Web capture from a link: capturing a page and attaching it to a document runs
-- as an asynchronous bulk job (migration 106) with the new action 'web_capture'.
ALTER TABLE bulk_jobs DROP CONSTRAINT IF EXISTS bulk_jobs_action_check;
ALTER TABLE bulk_jobs
  ADD CONSTRAINT bulk_jobs_action_check
  CHECK (action IN ('transition', 'update', 'archive', 'binder_add', 'legal_hold',
                    'reassign', 'export', 'upload', 'cart_add', 'binder_autofile',
                    'compliance_package_create', 'compliance_package_generate',
                    'web_capture'));
