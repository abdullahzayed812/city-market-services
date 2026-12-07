import amqp, { Channel, ConsumeMessage } from "amqplib";
import { Logger } from "../utils/logger.js";
import { BaseEvent } from "../../events/base-event";
import { EventType } from "../../events/event-types";


type EventHandler = (event: BaseEvent) => Promise<void>;

export interface RabbitMQBusOptions {
  /** Delay before reconnecting after the connection drops or can't be opened. Default 5000 ms. */
  reconnectDelayMs?: number;
}

export class RabbitMQBus {
  private connection: any = null;
  private channel: Channel | null = null;
  private isConnected = false;
  // The exchange is asserted once per channel, not on every publish: that broker
  // round trip queued behind consumer traffic on the shared channel and, under
  // load, tripped the 3s publish timeout - failing requests whose DB work had
  // already committed and dropping events like ORDER_STOCK_CHECK_REQUESTED.
  private exchangeReady: Promise<unknown> | null = null;
  private handlers: Map<string, EventHandler[]> = new Map();
  // Every (event type, queue) binding ever subscribed. Re-applied on each new channel: after
  // a broker restart or a dropped connection the consumers come back on their own (before,
  // the bus reconnected but never consumed again, so a service went silent until restarted).
  private bindings: { eventType: EventType; queueName: string }[] = [];
  // Queues consumed on the CURRENT channel
  private consuming = new Set<string>();
  private connecting: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly reconnectDelayMs: number;
  // Set by close(): no reconnects, and a connect still in flight is closed when it lands
  private closed = false;

  constructor(private url: string = process.env.RABBITMQ_URL || "amqp://localhost", options: RabbitMQBusOptions = {}) {
    this.reconnectDelayMs = options.reconnectDelayMs ?? 5000;
  }

  async connect(): Promise<void> {
    if (this.isConnected || this.closed) return;
    // One attempt at a time (the error and close events both ask for a reconnect)
    if (!this.connecting) {
      this.connecting = this.open().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async open(): Promise<void> {
    let connection: any = null;
    try {
      connection = await amqp.connect(this.url);
      const channel: Channel = await connection.createChannel();
      if (this.closed) {
        await connection.close().catch(() => {});
        return;
      }

      // Listeners act only while this is still the current connection / channel
      const lost = (why: string, err?: unknown) => {
        if (this.connection !== connection) return;
        if (err) Logger.error(`RabbitMQ ${why}`, err);
        else Logger.warn(`RabbitMQ ${why}`);
        this.isConnected = false;
        this.channel = null;
        this.connection = null;
        this.reconnect();
      };
      connection.on("error", (err: any) => lost("connection error", err));
      connection.on("close", () => lost("connection closed"));
      // A channel-level error (e.g. a bad ack) closes only the channel: start over cleanly
      channel.on("close", () => {
        if (this.channel !== channel) return;
        Logger.warn("RabbitMQ channel closed; reconnecting");
        connection.close().catch(() => lost("channel closed"));
      });
      channel.on("error", (err: any) => Logger.error("RabbitMQ channel error", err));

      this.connection = connection;
      this.channel = channel;
      this.exchangeReady = null;
      this.consuming = new Set();
      this.isConnected = true;
      Logger.info("Connected to RabbitMQ");

      if (this.bindings.length > 0) {
        for (const b of this.bindings) await this.setupBinding(channel, b.eventType, b.queueName);
        Logger.info(`RabbitMQ consumers restored (${this.consuming.size} queue(s))`);
      }
    } catch (error) {
      Logger.error("Failed to connect to RabbitMQ", error);
      this.isConnected = false;
      this.channel = null;
      this.connection = null;
      if (connection) connection.close().catch(() => {});
      if (!this.closed) this.reconnect();
    }
  }

  private reconnect(): void {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      Logger.info("Reconnecting to RabbitMQ...");
      void this.connect();
    }, this.reconnectDelayMs);
  }

  /** Closes the connection and stops reconnecting (tests, shutdown). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const connection = this.connection;
    this.connection = null;
    this.channel = null;
    this.isConnected = false;
    if (connection) await connection.close().catch(() => {});
    // A connect that was in flight sees `closed` and closes its own connection
    if (this.connecting) await this.connecting.catch(() => {});
  }

  async publish(event: BaseEvent): Promise<void> {
    if (!this.isConnected || !this.channel) {
      Logger.error(`RabbitMQ not connected, cannot publish event ${event.type}`);
      throw new Error(`RabbitMQ not connected, cannot publish event ${event.type}`);
    }

    try {
      const exchange = "citymarket_events";
      if (!this.exchangeReady) {
        const assertion = this.channel.assertExchange(exchange, "topic", { durable: true });
        this.exchangeReady = assertion;
        assertion.catch(() => {
          if (this.exchangeReady === assertion) this.exchangeReady = null; // retry on the next publish
        });
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("RabbitMQ publish timeout")), 3000);
      });
      try {
        await Promise.race([this.exchangeReady, timeout]);
      } finally {
        clearTimeout(timer);
      }
      this.channel.publish(exchange, event.type, Buffer.from(JSON.stringify(event)));
      Logger.info(`Published event ${event.type}`);
    } catch (error) {
      Logger.error(`Failed to publish event ${event.type}`, error);
      throw error;
    }
  }

  async subscribe(eventType: EventType, queueName: string, handler: EventHandler): Promise<void> {
    if (!this.channel) {
      await this.connect();
    }

    if (!this.bindings.some((b) => b.eventType === eventType && b.queueName === queueName)) {
      this.bindings.push({ eventType, queueName });
    }
    if (!this.handlers.has(queueName)) this.handlers.set(queueName, []);
    this.handlers.get(queueName)!.push(handler);

    if (!this.channel) {
      // Applied when the (re)connection succeeds
      Logger.error("RabbitMQ channel not available for subscription; it is applied on reconnect");
      return;
    }

    await this.setupBinding(this.channel, eventType, queueName);
    Logger.info(`Subscribed to ${eventType} on queue ${queueName}`);
  }

  private async setupBinding(channel: Channel, eventType: EventType, queueName: string): Promise<void> {
    const exchange = "citymarket_events";
    const dlx = "citymarket_events_dlx"; // Dead Letter Exchange
    const dlq = `${queueName}_dlq`; // Dead Letter Queue

    await channel.assertExchange(exchange, "topic", { durable: true });
    await channel.assertExchange(dlx, "topic", { durable: true });

    // Assert DLQ and bind to DLX
    await channel.assertQueue(dlq, { durable: true });
    await channel.bindQueue(dlq, dlx, eventType);

    // Assert main queue with DLX configuration
    await channel.assertQueue(queueName, {
      durable: true,
      arguments: {
        "x-dead-letter-exchange": dlx,
      }
    });
    await channel.bindQueue(queueName, exchange, eventType);

    if (this.consuming.has(queueName) || this.channel !== channel) return;
    this.consuming.add(queueName);

    await channel.consume(queueName, async (msg: ConsumeMessage | null) => {
      if (!msg) return;
      // Ack/nack on the channel that delivered the message: a delivery tag means nothing on
      // another channel (that would close it)
      try {
        const content = JSON.parse(msg.content.toString());
        const handlers = this.handlers.get(queueName) || [];
        for (const h of handlers) {
          await h(content);
        }
        channel.ack(msg);
      } catch (error: any) {
        Logger.error(`Error processing message from ${queueName}`, error);

        try {
          // Check if it's a validation error (terminal, don't retry)
          // or if it has already been redelivered. A message that isn't JSON can never succeed.
          if (error.name === "ValidationError" || error instanceof SyntaxError || msg.fields.redelivered) {
            Logger.warn(`Message from ${queueName} sending to DLQ due to terminal failure or max retries.`);
            // Reject without requeue, will go to DLX -> DLQ
            channel.nack(msg, false, false);
          } else {
            Logger.warn(`Message from ${queueName} requeuing for retry.`);
            // Requeue for retry
            channel.nack(msg, false, true);
          }
        } catch (nackError) {
          // The channel is gone; the broker redelivers the unacked message on reconnect
          Logger.warn(`Could not nack a message from ${queueName}; it will be redelivered`, nackError);
        }
      }
    });
  }
}

export const rabbitMQBus = new RabbitMQBus();
