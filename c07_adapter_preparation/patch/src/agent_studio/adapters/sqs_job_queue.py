import asyncio
import logging

from agent_studio.core.exceptions import AgentStudioError, RetryableError
from agent_studio.ports.job_queue import (
    CompletionMessage,
    DeadLetterDelivery,
    DeadLetterMessage,
    JobDelivery,
    JobQueueMessage,
)
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import BaseModel, ValidationError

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
        if not queue_url or not queue_url.strip():
            raise AgentStudioError("SQS queue URL is required")
        self._client = client
        self._queue_url = queue_url

    async def _call(self, method, **params):
        try:
            return await asyncio.to_thread(method, **params)
        except (BotoCoreError, ClientError) as exc:
            response = getattr(exc, "response", {})
            status = response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            code = response.get("Error", {}).get("Code", "")
            if (
                not isinstance(exc, ClientError)
                or status in (408, 429)
                or status >= 500
                or code
                in {
                    "Throttling",
                    "ThrottlingException",
                    "RequestThrottled",
                    "RequestTimeout",
                }
            ):
                raise RetryableError("SQS transport temporarily unavailable") from None
            raise AgentStudioError("SQS transport request failed") from None

    async def _send(self, message: BaseModel) -> None:
        params = {"QueueUrl": self._queue_url, "MessageBody": message.model_dump_json()}
        if self._queue_url.endswith(".fifo"):
            params.update(
                MessageGroupId=str(message.job_id),
                MessageDeduplicationId=str(message.event_id),
            )
        await self._call(self._client.send_message, **params)

    async def _receive(self) -> dict | None:
        response = await self._call(
            self._client.receive_message,
            QueueUrl=self._queue_url,
            MaxNumberOfMessages=1,
            WaitTimeSeconds=20,
        )
        messages = response.get("Messages", [])
        return messages[0] if messages else None

    async def _delete(self, receipt: str) -> None:
        await self._call(
            self._client.delete_message, QueueUrl=self._queue_url, ReceiptHandle=receipt
        )


class SqsJobQueue(_SqsQueue):
    """Transport only: the worker owns durable processing and visibility scheduling."""

    def __init__(self, client, queue_url: str) -> None:
        super().__init__(client, queue_url)
        self._deliveries: dict[str, JobDelivery] = {}

    async def publish(self, message: JobQueueMessage) -> None:
        message = JobQueueMessage.model_validate(message.model_dump())
        if message.type not in {"start", "resume"}:
            raise AgentStudioError("Request queue requires a start or resume event")
        await self._send(message)

    async def receive(self) -> JobDelivery | None:
        message = await self._receive()
        if message is None:
            return None
        try:
            payload = JobQueueMessage.model_validate_json(message.get("Body", ""))
        except ValidationError:
            logger.warning("Invalid SQS job message; message_id=%s", message.get("MessageId"))
            return None
        receipt = message.get("ReceiptHandle")
        if payload.type not in {"start", "resume"} or not isinstance(receipt, str) or not receipt:
            logger.warning("Unusable SQS delivery; message_id=%s", message.get("MessageId"))
            return None
        delivery = JobDelivery(str(payload.job_id), receipt, str(payload.event_id), payload.type)
        self._deliveries[receipt] = delivery
        return delivery

    def _check_delivery(self, delivery: JobDelivery) -> None:
        if self._deliveries.get(delivery.receipt) != delivery:
            raise AgentStudioError("Delivery does not belong to this request queue")

    async def acknowledge(
        self, delivery: JobDelivery, *, durable_processing_confirmed: bool = False
    ) -> None:
        self._check_delivery(delivery)
        if durable_processing_confirmed is not True:
            raise AgentStudioError(
                "Worker-confirmed durable processing is required before acknowledgment"
            )
        await self._delete(delivery.receipt)
        self._deliveries.pop(delivery.receipt, None)

    async def extend_visibility(self, delivery: JobDelivery, seconds: int) -> None:
        self._check_delivery(delivery)
        if type(seconds) is not int or not 1 <= seconds <= 43200:
            raise AgentStudioError("SQS visibility extension must be 1..43200 seconds")
        await self._call(
            self._client.change_message_visibility,
            QueueUrl=self._queue_url,
            ReceiptHandle=delivery.receipt,
            VisibilityTimeout=seconds,
        )


class SqsResponseQueue(_SqsQueue):
    async def publish(self, message: CompletionMessage) -> None:
        await self._send(CompletionMessage.model_validate(message.model_dump()))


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
