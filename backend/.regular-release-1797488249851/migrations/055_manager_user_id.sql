-- Step 35: add manager_user_id to users for SLA escalation.
-- When a user has a manager configured, SLA breach notifier (overdueDays >= 2)
-- will also notify that manager.  Nullable FK; ON DELETE SET NULL so removing a
-- manager account gracefully clears the reference rather than blocking the delete.
ALTER TABLE users ADD COLUMN manager_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
