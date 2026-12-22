-- 066: optional screenshot attachment on support requests
ALTER TABLE support_requests ADD COLUMN screenshot_path TEXT;
ALTER TABLE support_requests ADD COLUMN screenshot_name TEXT;
ALTER TABLE support_requests ADD COLUMN screenshot_mime TEXT;
