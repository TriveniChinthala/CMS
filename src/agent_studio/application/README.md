# Use cases and job orchestration
`outbox.py` publishes committed PostgreSQL outbox entries and recovers jobs with expired
worker leases. Job submission and status use the job store through the local worker CLI
and the authenticated CMS job API.
