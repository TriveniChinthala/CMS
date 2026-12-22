"""C07 request and response transport over the existing SQS queue primitives."""

from botocore.exceptions import BotoCoreError, ClientError

from agent_studio.adapters.aws_clients import is_aws_transient
from agent_studio.adapters.sqs_job_queue import _SqsQueue
from agent_studio.contracts.shared_worker import SharedDelivery, SharedEvent
from agent_studio.core.async_io import finish_blocking_call
from agent_studio.core.exceptions import AgentStudioError, RetryableError


class _SharedSqsQueue(_SqsQueue):
    @staticmethod
    def _call_sync(method, **params):
        try:
            return method(**params)
        except (BotoCoreError, ClientError) as exc:
            if is_aws_transient(exc):
                raise RetryableError("SQS transport temporarily unavailable") from None
            raise AgentStudioError("SQS transport request failed") from None

    async def _call(self, method, **params):
        return await finish_blocking_call(self._call_sync, method, **params)

    def _publish(self, event: SharedEvent) -> None:
        params = {"QueueUrl": self._queue_url, "MessageBody": event.model_dump_json()}
        if self._queue_url.endswith(".fifo"):
            params.update(
                MessageGroupId=str(event.job_id), MessageDeduplicationId=str(event.event_id)
            )
        self._call_sync(self._client.send_message, **params)


class SharedSqsRequests(_SharedSqsQueue):
    def __init__(self, client, queue_url: str, *, wait_seconds: int, visibility_seconds: int):
        super().__init__(client, queue_url)
        self._wait_seconds = wait_seconds
        self._visibility_seconds = visibility_seconds
        self._delivery: SharedDelivery | None = None

    async def receive(self) -> SharedDelivery | None:
        self._delivery = None
        message = await self._receive(
            wait_seconds=self._wait_seconds, VisibilityTimeout=self._visibility_seconds
        )
        if message is not None:
            body, receipt = message.get("Body"), message.get("ReceiptHandle")
            if isinstance(body, str) and isinstance(receipt, str) and receipt:
                self._delivery = SharedDelivery(body, receipt)
        return self._delivery

    async def acknowledge(self, delivery: SharedDelivery) -> None:
        """Called by the worker after its durable-processing decision has committed."""
        if delivery is not self._delivery:
            raise AgentStudioError("Delivery does not belong to this request poll")
        await self._delete(delivery.receipt)
        self._delivery = None

    def publish(self, event: SharedEvent) -> None:
        if event.type not in {"start", "resume"}:
            raise AgentStudioError("Request queue requires a start or resume event")
        self._publish(event)


class SharedSqsResponses(_SharedSqsQueue):
    def publish(self, event: SharedEvent) -> None:
        if event.type != "done":
            raise AgentStudioError("Response queue requires a done event")
        self._publish(event)
