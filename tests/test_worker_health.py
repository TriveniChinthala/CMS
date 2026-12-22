from unittest.mock import Mock

from agent_studio.application.health import PipelineHealthMonitor, check_pipeline
from agent_studio.core.config import WorkerHealthPolicy
from agent_studio.ports.job_store import JobStore, PipelineBacklog


async def test_failed_probe_preserves_existing_threshold_alert_until_recovery(caplog):
    store = Mock(spec=JobStore)
    store.pipeline_backlog.side_effect = [
        PipelineBacklog(1, 700, 0, 0),
        RuntimeError("Private connection details"),
        PipelineBacklog(0, 0, 0, 0),
    ]
    caplog.set_level("INFO", logger="agent_studio.application.health")
    monitor = PipelineHealthMonitor(store, WorkerHealthPolicy())
    assert (await monitor.poll()).status == "degraded"
    unavailable = await monitor.poll()
    assert unavailable.checks["old_queued_jobs"].status == "unavailable"
    assert unavailable.checks["dlq_depth"].status == "not_configured"
    assert (await monitor.poll()).status == "ok"
    events = [record.fields for record in caplog.records]
    assert [(event["event"], event["alert"]) for event in events if "alert" in event] == [
        ("pipeline.alert_raised", "old_queued_jobs"),
        ("pipeline.alert_raised", "postgres_unavailable"),
        ("pipeline.alert_cleared", "old_queued_jobs"),
        ("pipeline.alert_cleared", "postgres_unavailable"),
    ]
    snapshots = [event for event in events if event["event"] == "pipeline.health"]
    assert "OldQueuedJobs" not in snapshots[1]
    assert "Private connection details" not in caplog.text


async def test_unavailable_sqs_depth_does_not_hide_postgres_health():
    store = Mock(spec=JobStore)
    store.pipeline_backlog.return_value = PipelineBacklog(0, 0, 0, 0)
    depth = Mock(side_effect=ConnectionError("Private SQS details"))
    result = await check_pipeline(store, WorkerHealthPolicy(), depth)
    assert result.status == "degraded"
    assert result.checks["dlq_depth"].error_type == "ConnectionError"
    assert result.checks["dlq_depth"].count is None
    assert result.checks["old_queued_jobs"].status == "ok"


async def test_completion_dlq_probe_failure_preserves_other_queue_health():
    store = Mock(spec=JobStore)
    store.pipeline_backlog.return_value = PipelineBacklog(0, 0, 0, 0)
    policy = WorkerHealthPolicy(dlq_depth_threshold=3, completion_dlq_depth_threshold=2)
    depth = Mock(side_effect=[1, 2, ConnectionError("Private SQS details")])
    for expected in ("ok", "alert", "unavailable"):
        result = await check_pipeline(store, policy, lambda: 1, completion_dlq_depth=depth)
        assert result.checks["dlq_depth"].status == "ok"
        assert result.checks["completion_dlq_depth"].status == expected
        assert result.status == ("ok" if expected == "ok" else "degraded")
    assert result.checks["completion_dlq_depth"].count is None
    assert result.checks["completion_dlq_depth"].error_type == "ConnectionError"
