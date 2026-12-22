import asyncio
import logging

from agent_studio.core.telemetry import log_event
from agent_studio.ports.job_queue import DeadLetterQueue
from agent_studio.ports.job_store import JobStore, ReplayResult

logger = logging.getLogger(__name__)

_REPLAY_EVENTS = {
    "replayed": ("job.replayed", "JobsReplayed", logging.INFO),
    "already_replayed": (
        "dead_letter.replay_duplicate",
        "DeadLetterReplayDuplicates",
        logging.INFO,
    ),
    "unavailable": (
        "dead_letter.replay_unavailable",
        "DeadLetterReplayUnavailable",
        logging.WARNING,
    ),
}


async def replay_next(store: JobStore, queue: DeadLetterQueue) -> ReplayResult | None:
    delivery = await queue.receive()
    if delivery is None:
        return None
    result = await asyncio.to_thread(store.replay_dead_letter, delivery.message)
    event, metric, level = _REPLAY_EVENTS[result]
    log_event(
        logger,
        event,
        level=level,
        metrics={metric: (1, "Count")},
        job_id=delivery.message.job_id,
        event_id=delivery.message.event_id,
    )
    if result != "unavailable":
        await queue.acknowledge(delivery)
    return result
