import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { consumeCompletions, openCompletionInbox } from './completions.js';

test('acknowledges duplicate deliveries after reopening the completion inbox', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'studio-completions-'));
  const path = join(directory, 'inbox.sqlite');
  const event = {
    type: 'job.completed', job_id: '92d33436-289e-43dd-8637-c6ab630105db',
    event_id: '9223372036854775807',
  };
  const queueUrl = 'http://localhost/000000000000/responses';

  async function consumeDelivery(receipt) {
    const inbox = openCompletionInbox(path);
    const controller = new AbortController();
    const queueUrls = [];
    let acknowledged;
    let savedBeforeAck;
    const client = {
      async send(command) {
        queueUrls.push(command.input.QueueUrl);
        if (command instanceof ReceiveMessageCommand) {
          if (queueUrls.length > 1) {
            controller.abort();
            return {};
          }
          return { Messages: [{ Body: JSON.stringify(event), ReceiptHandle: receipt }] };
        }
        acknowledged = command.input.ReceiptHandle;
        savedBeforeAck = inbox.get(event.job_id)?.event_id;
        controller.abort();
        return {};
      },
    };
    try {
      await consumeCompletions({ client, queueUrl, inbox, signal: controller.signal });
      assert.deepEqual(queueUrls, [queueUrl, queueUrl]);
      assert.equal(acknowledged, receipt);
      assert.equal(savedBeforeAck, event.event_id);
      return inbox.get(event.job_id);
    } finally {
      inbox.close();
    }
  }

  try {
    const original = await consumeDelivery('original');
    const duplicate = await consumeDelivery('duplicate');
    assert.deepEqual(duplicate, original);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
