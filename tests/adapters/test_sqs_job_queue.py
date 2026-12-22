from unittest.mock import Mock

import pytest
from pydantic import ValidationError

from agent_studio.adapters.sqs_job_queue import SqsJobQueue
from agent_studio.bootstrap import build_job_queue
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import AgentStudioError
from agent_studio.ports.job_queue import JobDelivery

QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/agent-requests"


async def test_publish_id_receive_and_acknowledge():
    client = Mock()
    client.receive_message.return_value = {
        "Messages": [{"Body": '{"job_id":"job-123"}', "ReceiptHandle": "receipt"}]
    }
    queue = SqsJobQueue(client, QUEUE_URL)

    await queue.publish("job-123")
    client.send_message.assert_called_once_with(
        QueueUrl=QUEUE_URL, MessageBody='{"job_id":"job-123"}'
    )

    delivery = await queue.receive()
    assert delivery == JobDelivery(job_id="job-123", receipt="receipt")
    client.receive_message.assert_called_once_with(
        QueueUrl=QUEUE_URL, MaxNumberOfMessages=1, WaitTimeSeconds=20
    )
    client.delete_message.assert_not_called()

    await queue.acknowledge(delivery)
    client.delete_message.assert_called_once_with(QueueUrl=QUEUE_URL, ReceiptHandle="receipt")


async def test_empty_queue_returns_no_delivery():
    client = Mock()
    client.receive_message.return_value = {}

    assert await SqsJobQueue(client, QUEUE_URL).receive() is None


async def test_invalid_message_is_left_for_redrive(caplog):
    body = '{"job_id":"job-123","document":"private input"}'
    client = Mock()
    client.receive_message.return_value = {
        "Messages": [{"Body": body, "ReceiptHandle": "receipt", "MessageId": "bad-message"}]
    }

    assert await SqsJobQueue(client, QUEUE_URL).receive() is None
    client.delete_message.assert_not_called()
    assert "bad-message" in caplog.text
    assert "private input" not in caplog.text


async def test_invalid_job_id_is_rejected_before_sending():
    client = Mock()

    with pytest.raises(ValidationError):
        await SqsJobQueue(client, QUEUE_URL).publish("")

    client.send_message.assert_not_called()


def test_queue_url_required_before_initializing_aws_client():
    with pytest.raises(AgentStudioError, match="AGENT_STUDIO_SQS_REQUEST_QUEUE_URL"):
        build_job_queue(Settings(sqs_request_queue_url=None))
