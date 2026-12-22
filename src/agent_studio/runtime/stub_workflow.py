from agent_studio.ports.job_store import Job

WORKFLOW_ID = "stub"
WORKFLOW_VERSION = 1


async def run_stub(job: Job) -> dict:
    if (job.workflow_id, job.workflow_version) != (WORKFLOW_ID, WORKFLOW_VERSION):
        raise ValueError("The stub worker only supports stub version 1")
    return {"workflow": WORKFLOW_ID, "version": WORKFLOW_VERSION, "output": job.inputs}
