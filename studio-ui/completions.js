import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { DeleteMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { logCompletionEvent } from './completion-telemetry.js';

const jobId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const eventId = /^[1-9][0-9]{0,18}$/;

export function openCompletionInbox(path) {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec(
    'CREATE TABLE IF NOT EXISTS completions (' +
      'job_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, received_at TEXT NOT NULL)',
  );
  const insert = database.prepare(
    'INSERT INTO completions (job_id, event_id, received_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(job_id) DO NOTHING',
  );
  const get = database.prepare('SELECT job_id, event_id, received_at FROM completions WHERE job_id = ?');
  return {
    record: (event) => insert.run(event.job_id, event.event_id, new Date().toISOString()).changes === 1,
    get: (id) => get.get(id.toLowerCase()),
    close: () => database.close(),
  };
}

export function parseCompletion(body) {
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return null;
  }
  if (event?.type !== 'job.completed' ||
      typeof event.job_id !== 'string' || !jobId.test(event.job_id) ||
      typeof event.event_id !== 'string' || !eventId.test(event.event_id)) {
    return null;
  }
  return { job_id: event.job_id.toLowerCase(), event_id: event.event_id };
}

export async function consumeCompletions({ client, queueUrl, inbox, signal }) {
  const receive = new ReceiveMessageCommand({
    QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 20,
    MessageSystemAttributeNames: ['ApproximateReceiveCount'],
  });
  while (!signal.aborted) {
    let stage = 'receive';
    let fields = {};
    try {
      const response = await client.send(receive, { abortSignal: signal });
      const [message] = response.Messages ?? [];
      if (!message) continue;
      const event = parseCompletion(message.Body);
      fields = { message_id: message.MessageId, receive_count: message.Attributes?.ApproximateReceiveCount };
      if (!event || !message.ReceiptHandle) {
        logCompletionEvent('completion.processing_failed', { ...fields, stage: 'validate' }, {
          metric: 'CompletionProcessingFailures', level: 'warning',
        });
        continue;
      }
      fields = { ...fields, ...event };
      stage = 'record';
      const recorded = inbox.record(event);
      logCompletionEvent(recorded ? 'completion.recorded' : 'completion.duplicate', fields);
      stage = 'acknowledge';
      await client.send(new DeleteMessageCommand({
        QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle,
      }), { abortSignal: signal });
    } catch (error) {
      if (!signal.aborted) {
        const receiving = stage === 'receive';
        logCompletionEvent(
          receiving ? 'completion.receive_failed' : 'completion.processing_failed',
          { ...fields, stage, error_type: error.name },
          { metric: receiving ? 'CompletionReceiveFailures' : 'CompletionProcessingFailures', level: 'warning' },
        );
        await delay(1000, undefined, { signal }).catch(() => {});
      }
    }
  }
}
