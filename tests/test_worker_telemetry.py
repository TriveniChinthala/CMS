import json
from unittest.mock import AsyncMock, Mock

import pytest

from agent_studio.application.outbox import publish_next
from agent_studio.core.logging import JsonFormatter
from agent_studio.ports.job_store import JobStore, LeaseRecovery, OutboxDelivery


async def test_lease_recovery_logs_requeue_and_exhaustion(caplog):
    store = Mock(spec=JobStore)
    store.recover_expired.return_value = [
        LeaseRecovery("first-job", "stub", 1, 1, 1, "queued"),
        LeaseRecovery("second-job", "stub", 1, 3, 3, "failed"),
    ]
    store.claim_outbox.return_value = None

    assert not await publish_next(store, AsyncMock())

    retry, exhausted = [json.loads(JsonFormatter().format(record)) for record in caplog.records]
    assert (retry["job_id"], retry["error_type"], retry["JobRetryDelay"]) == (
        "first-job",
        "LeaseExpired",
        0,
    )
    assert retry["JobsRetryScheduled"] == 1
    assert (exhausted["job_id"], exhausted["error_type"]) == ("second-job", "LeaseExpired")
    assert exhausted["JobsRetriesExhausted"] == 1


@pytest.mark.parametrize(
    ("destination", "event_name", "metric_name", "queue_arg"),
    [
        ("dead_letter", "dead_letter.publish_failed", "DeadLetterPublishFailures", "dead_letters"),
        ("response", "completion.publish_failed", "CompletionPublishFailures", "responses"),
    ],
)
async def test_publish_failure_emits_only_safe_failure_metric(
    caplog, destination, event_name, metric_name, queue_arg
):
    caplog.set_level("INFO", logger="agent_studio.application.outbox")
    store = Mock(spec=JobStore)
    store.recover_expired.return_value = []
    store.claim_outbox.return_value = OutboxDelivery(3, "test-job", 2, destination)
    queue = AsyncMock()
    queue.publish.side_effect = RuntimeError("Private provider detail")

    assert await publish_next(store, AsyncMock(), **{queue_arg: queue})

    assert [entry.getMessage() for entry in caplog.records] == [
        "outbox.reclaimed",
        event_name,
    ]
    assert caplog.records[0].fields["OutboxClaimsRecovered"] == 1
    record = caplog.records[1]
    event = json.loads(JsonFormatter().format(record))
    assert event["event"] == event_name
    assert event[metric_name] == 1
    assert event["outbox_attempt"] == 2 and event["error_type"] == "RuntimeError"
    assert "Private provider detail" not in str(event)
    assert "DeadLetterMessagesPublished" not in event
    store.mark_published.assert_not_called()
