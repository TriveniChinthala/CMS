# Concrete integrations
`local_storage.py` supports local development. `s3_storage.py` reads source objects and
writes execution artifacts under the configured prefix. `postgres_job_store.py` stores jobs and
outbox entries. `sqs_job_queue.py` publishes and receives job IDs and acknowledges
deliveries. `bootstrap.py` wires the integrations. See the [worker guide](../worker/README.md)
for local pipeline setup.
