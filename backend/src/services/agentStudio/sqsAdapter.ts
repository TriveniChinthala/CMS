import {
  SQSClient,
  SendMessageCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
} from "@aws-sdk/client-sqs";
import {
  agentAwsClientOverrides,
  isIsolatedAgentQueueUrl,
} from "./runtimeConfig.js";

export interface AgentSqsEnvelope {
  event_id: string;
  job_id: string;
  type: "start" | "resume" | "done";
}

export interface ReceivedSqsMessage {
  messageId: string;
  receiptHandle: string;
  rawBody: string;
}

export interface SqsQueueAdapter {
  sendMessage(
    queueUrl: string,
    body: AgentSqsEnvelope,
  ): Promise<{ messageId?: string }>;
  receiveMessages(
    queueUrl: string,
    maxMessages?: number,
    waitSeconds?: number,
  ): Promise<ReceivedSqsMessage[]>;
  deleteMessage(queueUrl: string, receiptHandle: string): Promise<void>;
}

export class AwsSqsAdapter implements SqsQueueAdapter {
  private readonly client: SQSClient;
  private readonly isolatedEndpoint: string | null;

  constructor(opts: { region: string; isolatedEndpoint?: string | null }) {
    this.isolatedEndpoint = opts.isolatedEndpoint ?? null;
    const overrides = agentAwsClientOverrides(this.isolatedEndpoint);
    this.client = new SQSClient({
      region: opts.region,
      maxAttempts: 3,
      ...overrides,
      requestHandler: {
        ...("requestHandler" in overrides
          ? overrides.requestHandler
          : undefined),
        connectionTimeout: 3000,
        requestTimeout: 15000,
      },
    });
  }

  private checkQueueUrl(queueUrl: string): void {
    if (
      this.isolatedEndpoint !== null &&
      !isIsolatedAgentQueueUrl(queueUrl, this.isolatedEndpoint)
    )
      throw new Error(
        "SQS queue must belong to the isolated Agent AWS endpoint",
      );
  }

  destroy(): void {
    this.client.destroy();
  }

  async sendMessage(
    queueUrl: string,
    body: AgentSqsEnvelope,
  ): Promise<{ messageId?: string }> {
    this.checkQueueUrl(queueUrl);
    const isFifo = queueUrl.endsWith(".fifo");
    const res = await this.client.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(body),
        ...(isFifo
          ? {
              MessageGroupId: body.job_id,
              MessageDeduplicationId: body.event_id,
            }
          : {}),
      }),
    );
    return { messageId: res.MessageId };
  }

  async receiveMessages(
    queueUrl: string,
    maxMessages = 10,
    waitSeconds = 5,
  ): Promise<ReceivedSqsMessage[]> {
    this.checkQueueUrl(queueUrl);
    const res = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.min(10, Math.max(1, maxMessages)),
        WaitTimeSeconds: Math.min(20, Math.max(0, waitSeconds)),
      }),
    );
    return (res.Messages ?? [])
      .filter((m): m is typeof m & { ReceiptHandle: string; Body: string } =>
        Boolean(m.ReceiptHandle && m.Body),
      )
      .map((m) => ({
        messageId: m.MessageId ?? m.ReceiptHandle,
        receiptHandle: m.ReceiptHandle,
        rawBody: m.Body,
      }));
  }

  async deleteMessage(queueUrl: string, receiptHandle: string): Promise<void> {
    this.checkQueueUrl(queueUrl);
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
      }),
    );
  }
}

/**
 * In-memory SQS test double. Used strictly inside unit/integration test suites.
 */
export class FakeSqsAdapter implements SqsQueueAdapter {
  private queues = new Map<
    string,
    Array<{ id: string; receipt: string; rawBody: string }>
  >();
  private counter = 0;
  public failNextSend = false;

  async sendMessage(
    queueUrl: string,
    body: AgentSqsEnvelope,
  ): Promise<{ messageId?: string }> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error("simulated_sqs_send_failure");
    }
    const id = `fake-msg-${++this.counter}`;
    const receipt = `fake-rh-${this.counter}`;
    const list = this.queues.get(queueUrl) ?? [];
    list.push({ id, receipt, rawBody: JSON.stringify(body) });
    this.queues.set(queueUrl, list);
    return { messageId: id };
  }

  pushRaw(queueUrl: string, rawBody: string): string {
    const id = `fake-msg-${++this.counter}`;
    const receipt = `fake-rh-${this.counter}`;
    const list = this.queues.get(queueUrl) ?? [];
    list.push({ id, receipt, rawBody });
    this.queues.set(queueUrl, list);
    return receipt;
  }

  async receiveMessages(
    queueUrl: string,
    maxMessages = 10,
  ): Promise<ReceivedSqsMessage[]> {
    const list = this.queues.get(queueUrl) ?? [];
    return list.slice(0, maxMessages).map((m) => ({
      messageId: m.id,
      receiptHandle: m.receipt,
      rawBody: m.rawBody,
    }));
  }

  async deleteMessage(queueUrl: string, receiptHandle: string): Promise<void> {
    const list = this.queues.get(queueUrl) ?? [];
    this.queues.set(
      queueUrl,
      list.filter((m) => m.receipt !== receiptHandle),
    );
  }

  peekQueue(
    queueUrl: string,
  ): Array<{ id: string; receipt: string; rawBody: string }> {
    return [...(this.queues.get(queueUrl) ?? [])];
  }
}
