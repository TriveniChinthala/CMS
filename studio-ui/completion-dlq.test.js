import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { replayCompletion } from './completion-dlq.js';

const deadLetterArn = 'arn:aws:sqs:us-east-1:000000000000:completion-dlq';
const queues = {
  responseUrl: 'http://localhost/000000000000/responses',
  deadLetterUrl: 'http://localhost/000000000000/completion-dlq',
  deadLetterArn,
  policy: { deadLetterTargetArn: deadLetterArn },
};
const event = {
  type: 'job.completed', job_id: '92d33436-289e-43dd-8637-c6ab630105db',
  event_id: '9223372036854775807',
};

for (const scenario of ['replay', 'send failure', 'malformed message']) {
  test('completion DLQ handles ' + scenario, async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const calls = [];
    const body = scenario === 'malformed message' ? '{}' : JSON.stringify(event);
    const client = {
      async send(command) {
        calls.push(command);
        if (command instanceof ReceiveMessageCommand) {
          return { Messages: [{ Body: body, ReceiptHandle: 'receipt', MessageId: 'message' }] };
        }
        if (scenario === 'send failure' && command instanceof SendMessageCommand) {
          throw new Error('SQS send failed');
        }
        return {};
      },
    };
    if (scenario === 'send failure') {
      await assert.rejects(replayCompletion(client, queues), /SQS send failed/);
    } else {
      const result = await replayCompletion(client, queues);
      if (scenario === 'replay') {
        assert.deepEqual(result, { status: 'replayed', job_id: event.job_id, event_id: event.event_id });
      } else {
        assert.deepEqual(result, { status: 'invalid', message_id: 'message' });
      }
    }
    const expected = [
      new ReceiveMessageCommand({ QueueUrl: queues.deadLetterUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 5 }),
    ];
    if (scenario !== 'malformed message') {
      expected.push(new SendMessageCommand({ QueueUrl: queues.responseUrl, MessageBody: body }));
    }
    if (scenario === 'replay') {
      expected.push(new DeleteMessageCommand({ QueueUrl: queues.deadLetterUrl, ReceiptHandle: 'receipt' }));
    }
    assert.deepEqual(
      calls.map((command) => [command.constructor, command.input]),
      expected.map((command) => [command.constructor, command.input]),
    );
    const metrics = {
      replay: 'CompletionEventsReplayed',
      'send failure': 'CompletionReplayFailures',
      'malformed message': 'CompletionReplayRejected',
    };
    const metric = metrics[scenario];
    assert.equal(log.mock.callCount(), 1);
    const entry = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(entry[metric], 1);
    assert.deepEqual(entry._aws.CloudWatchMetrics[0].Metrics, [{ Name: metric, Unit: 'Count' }]);
    assert.equal(entry.message_id, 'message');
    assert.equal(entry.Body, undefined);
    assert.equal(entry.ReceiptHandle, undefined);
  });
}
