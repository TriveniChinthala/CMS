import asyncio
import logging

from pydantic import ValidationError

from agent_studio.ports.job_queue import (
    CompletionMessage,
    DeadLetterDelivery,
    DeadLetterMessage,
    JobDelivery,
    JobQueueMessage,
)

logger = logging.getLogger(__name__)

_DEPTH_ATTRIBUTES = [
    "ApproximateNumberOfMessages",
    "ApproximateNumberOfMessagesNotVisible",
    "ApproximateNumberOfMessagesDelayed",
]


def read_queue_depth(client, queue_url: str) -> int:
    attributes = client.get_queue_attributes(QueueUrl=queue_url, AttributeNames=_DEPTH_ATTRIBUTES)[
        "Attributes"
    ]
    return sum(int(attributes[name]) for name in _DEPTH_ATTRIBUTES)


class _SqsQueue:
    def __init__(self, client, queue_url: str) -> None:
        self._client = client
        self._queue_url = queue_url

    async def _send(self, message: JobQueueMessage) -> None:
        await asyncio.to_thread(
            self._client.send_message,
            QueueUrl=self._queue_url,
            MessageBody=message.model_dump_json(),
        )

    async def _call(self, method, **params):
        return await asyncio.to_thread(method, **params)

    async def _receive(self, *, wait_seconds: int = 20, **params) -> dict | None:
        response = await self._call(
            self._client.receive_message,
            QueueUrl=self._queue_url,
            MaxNumberOfMessages=1,
            WaitTimeSeconds=wait_seconds,
            **params,
        )
        messages = response.get("Messages", [])
        return messages[0] if messages else None

    async def _delete(self, receipt: str) -> None:
        await self._call(
            self._client.delete_message, QueueUrl=self._queue_url, ReceiptHandle=receipt
        )


class SqsJobQueue(_SqsQueue):
    """SQS transport for Agent Studio job IDs."""

    async def publish(self, job_id: str) -> None:
        await self._send(JobQueueMessage(job_id=job_id))

    async def receive(self) -> JobDelivery | None:
        message = await self._receive()
        if message is None:
            return None

        try:
            payload = JobQueueMessage.model_validate_json(message["Body"])
        except ValidationError:
            # Leave the message for the queue's redrive policy. Do not log its body.
            logger.warning("Invalid SQS job message; message_id=%s", message.get("MessageId"))
            return None

        return JobDelivery(job_id=payload.job_id, receipt=message["ReceiptHandle"])

    async def acknowledge(self, delivery: JobDelivery) -> None:
        await self._delete(delivery.receipt)


class SqsResponseQueue(_SqsQueue):
    async def publish(self, message: CompletionMessage) -> None:
        await self._send(message)


class SqsDeadLetterQueue(_SqsQueue):
    """SQS notifications for retry exhaustion, keyed by durable outbox event."""

    async def publish(self, message: DeadLetterMessage) -> None:
        await self._send(message)

    async def receive(self) -> DeadLetterDelivery | None:
        message = await self._receive()
        if message is None:
            return None
        try:
            payload = DeadLetterMessage.model_validate_json(message["Body"])
        except ValidationError:
            logger.warning("Invalid dead-letter message. Message ID %s", message.get("MessageId"))
            return None
        return DeadLetterDelivery(message=payload, receipt=message["ReceiptHandle"])

    async def acknowledge(self, delivery: DeadLetterDelivery) -> None:
        await self._delete(delivery.receipt)
