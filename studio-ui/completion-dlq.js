import {
  DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand,
  SendMessageCommand, SetQueueAttributesCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { pathToFileURL } from 'node:url';
import { parseCompletion } from './completions.js';
import { logCompletionEvent } from './completion-telemetry.js';

export async function completionQueues(client, responseUrl, deadLetterUrl) {
  if (!responseUrl || !deadLetterUrl || responseUrl === deadLetterUrl) {
    throw new Error('Set distinct response and completion DLQ URLs');
  }
  const readAttributes = (QueueUrl) => client.send(new GetQueueAttributesCommand({
    QueueUrl, AttributeNames: ['QueueArn', 'RedrivePolicy', 'FifoQueue'],
  }));
  const [response, deadLetter] = await Promise.all([
    readAttributes(responseUrl), readAttributes(deadLetterUrl),
  ]);
  const source = response.Attributes ?? {};
  const target = deadLetter.Attributes ?? {};
  if (!source.QueueArn || !target.QueueArn || source.QueueArn === target.QueueArn ||
      source.FifoQueue === 'true' || target.FifoQueue === 'true') {
    throw new Error('Use distinct standard SQS queues for completion redrive');
  }
  const policy = source.RedrivePolicy ? JSON.parse(source.RedrivePolicy) : null;
  if (policy?.deadLetterTargetArn && policy.deadLetterTargetArn !== target.QueueArn) {
    throw new Error('The response queue already points to a different DLQ');
  }
  return { responseUrl, deadLetterUrl, deadLetterArn: target.QueueArn, policy };
}

export async function configureCompletionDlq(client, queues, maxReceiveCount) {
  if (!Number.isInteger(maxReceiveCount) || maxReceiveCount < 1 || maxReceiveCount > 1000) {
    throw new Error('Completion DLQ max receive count must be an integer from 1 to 1000');
  }
  await client.send(new SetQueueAttributesCommand({
    QueueUrl: queues.responseUrl,
    Attributes: {
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: queues.deadLetterArn, maxReceiveCount }),
    },
  }));
  return { status: 'configured', max_receive_count: maxReceiveCount };
}

export async function replayCompletion(client, queues) {
  if (queues.policy?.deadLetterTargetArn !== queues.deadLetterArn) {
    throw new Error('Configure the response queue redrive policy before replaying');
  }
  let stage = 'receive';
  let fields = {};
  try {
    const { Messages: [message] = [] } = await client.send(new ReceiveMessageCommand({
      QueueUrl: queues.deadLetterUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 5,
    }));
    if (!message) return { status: 'empty' };
    const event = parseCompletion(message.Body);
    fields = { message_id: message.MessageId };
    if (!event || !message.ReceiptHandle) {
      logCompletionEvent('completion.replay_rejected', fields, {
        metric: 'CompletionReplayRejected', level: 'warning',
      });
      return { status: 'invalid', message_id: message.MessageId };
    }
    fields = { ...fields, ...event };
    stage = 'send';
    await client.send(new SendMessageCommand({
      QueueUrl: queues.responseUrl, MessageBody: message.Body,
    }));
    stage = 'acknowledge';
    await client.send(new DeleteMessageCommand({
      QueueUrl: queues.deadLetterUrl, ReceiptHandle: message.ReceiptHandle,
    }));
    logCompletionEvent('completion.replayed', fields, { metric: 'CompletionEventsReplayed' });
    return { status: 'replayed', ...event };
  } catch (error) {
    logCompletionEvent('completion.replay_failed', { ...fields, stage, error_type: error.name }, {
      metric: 'CompletionReplayFailures', level: 'error',
    });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  const client = new SQSClient({
    requestHandler: { connectionTimeout: 5000, requestTimeout: 15000, throwOnRequestTimeout: true },
  });
  try {
    if (!['configure', 'replay'].includes(command)) {
      throw new Error('Choose configure or replay');
    }
    const queues = await completionQueues(
      client, process.env.AGENT_STUDIO_SQS_RESPONSE_QUEUE_URL,
      process.env.AGENT_STUDIO_SQS_RESPONSE_DEAD_LETTER_QUEUE_URL,
    );
    const result = command === 'configure'
      ? await configureCompletionDlq(client, queues, Number(process.env.STUDIO_COMPLETION_MAX_RECEIVES ?? '5'))
      : await replayCompletion(client, queues);
    console.log(JSON.stringify(result));
    if (result.status === 'invalid') process.exitCode = 2;
  } catch (error) {
    console.error('Completion DLQ', error.message);
    process.exitCode = 1;
  } finally {
    client.destroy();
  }
}
