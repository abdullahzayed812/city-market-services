import amqp, { ChannelModel, ConfirmChannel } from "amqplib";
import { BaseEvent } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { EventBus } from "./marketing-event.publisher";

/** The slice of amqplib this publisher uses (tests pass a fake). */
export interface AmqpConnector {
  connect(url: string, socketOptions?: unknown): Promise<Pick<ChannelModel, "createConfirmChannel" | "on" | "close">>;
}

export interface ConfirmingPublisherOptions {
  url: string;
  /** Same topic exchange as the shared bus: consumers see no difference. */
  exchange?: string;
  /** Connect (TCP + AMQP handshake + channel) deadline. Default 5000 ms. */
  connectTimeoutMs?: number;
  /** How long to wait for the broker's ack of one message. Default 5000 ms. */
  confirmTimeoutMs?: number;
  amqp?: AmqpConnector;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Closes a connection without ever hanging: a polite close needs the broker's reply, which a
 * dead socket never delivers. After closeTimeoutMs the socket is destroyed.
 */
const closeQuietly = async (conn: { close(): Promise<void> } | null, closeTimeoutMs = 1000): Promise<void> => {
  if (!conn) return;
  let timer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    conn.close().then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), closeTimeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (!closed) {
    // amqplib internals: stop the heartbeat timers too, or they keep the process alive
    const c = (conn as any).connection;
    c?.heartbeater?.clear?.();
    c?.stream?.destroy?.();
  }
};

/**
 * Publishes events on a RabbitMQ CONFIRM channel (MEM P1-07). publish() resolves only after
 * the broker acknowledged the message (it is then routed to every bound durable queue and,
 * being persistent, survives a broker restart); it rejects on a nack, a timeout, or no
 * connection. Never queues offline: the caller (the outbox relay) owns retries.
 *
 * The connection is opened on first use and re-opened on the next publish after it drops.
 * The broker URL (it carries credentials) is never logged.
 *
 * The shared RabbitMQBus is deliberately not used for this: its publish() returns before the
 * broker has accepted the message, so it can't tell "published" from "lost".
 */
export class ConfirmingPublisher implements EventBus {
  private readonly exchange: string;
  private readonly connectTimeoutMs: number;
  private readonly confirmTimeoutMs: number;
  private readonly amqp: AmqpConnector;
  private conn: Awaited<ReturnType<AmqpConnector["connect"]>> | null = null;
  private channel: ConfirmChannel | null = null;
  private opening: Promise<ConfirmChannel> | null = null;
  private closed = false;
  /** Logged on the transitions only, so a long outage doesn't flood the log. */
  private reachable = true;

  constructor(private readonly options: ConfirmingPublisherOptions) {
    this.exchange = options.exchange ?? "citymarket_events";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 5000;
    this.amqp = options.amqp ?? (amqp as unknown as AmqpConnector);
  }

  async publish(event: BaseEvent): Promise<void> {
    if (this.closed) throw new Error("publisher closed");
    let channel: ConfirmChannel;
    try {
      channel = await withTimeout(this.channelFor(), this.connectTimeoutMs, "RabbitMQ connect");
    } catch (err) {
      this.markUnreachable(err);
      throw new Error(`RabbitMQ unavailable: ${message(err)}`);
    }
    const body = Buffer.from(JSON.stringify(event));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A channel that doesn't confirm in time is not trusted again
        this.drop(channel);
        reject(new Error("RabbitMQ publish confirmation timed out"));
      }, this.confirmTimeoutMs);
      try {
        channel.publish(
          this.exchange,
          event.type,
          body,
          { persistent: true, messageId: event.id, contentType: "application/json" },
          (err: unknown) => {
            clearTimeout(timer);
            if (err) reject(new Error("RabbitMQ did not confirm the event"));
            else resolve();
          },
        );
      } catch (err) {
        clearTimeout(timer);
        this.drop(channel);
        reject(err);
      }
    });
    if (!this.reachable) {
      this.reachable = true;
      Logger.info("[marketing] RabbitMQ reachable again; publishing resumed");
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const conn = this.conn;
    this.conn = null;
    this.channel = null;
    await closeQuietly(conn);
  }

  private channelFor(): Promise<ConfirmChannel> {
    if (this.channel) return Promise.resolve(this.channel);
    if (!this.opening) {
      this.opening = this.open().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private async open(): Promise<ConfirmChannel> {
    const conn = await this.amqp.connect(this.options.url, { timeout: this.connectTimeoutMs });
    conn.on("error", (err: unknown) => Logger.warn("[marketing] RabbitMQ connection error", { error: message(err) }));
    conn.on("close", () => {
      if (this.conn === conn) {
        this.conn = null;
        this.channel = null;
        if (!this.closed) this.markUnreachable(new Error("connection closed"));
      }
    });
    try {
      const channel = await conn.createConfirmChannel();
      channel.on("error", (err: unknown) => Logger.warn("[marketing] RabbitMQ channel error", { error: message(err) }));
      // A channel closed by the broker (e.g. 404 on a missing exchange) leaves its connection
      // open: drop both, so the next publish starts clean and no connection leaks
      channel.on("close", () => this.drop(channel));
      await channel.assertExchange(this.exchange, "topic", { durable: true });
      if (this.closed) throw new Error("publisher closed");
      this.conn = conn;
      this.channel = channel;
      Logger.info("[marketing] RabbitMQ confirm channel open");
      return channel;
    } catch (err) {
      await closeQuietly(conn);
      throw err;
    }
  }

  private drop(channel: ConfirmChannel): void {
    if (this.channel !== channel) return;
    const conn = this.conn;
    this.channel = null;
    this.conn = null;
    void closeQuietly(conn);
  }

  private markUnreachable(err: unknown): void {
    if (this.reachable) {
      this.reachable = false;
      Logger.warn("[marketing] RabbitMQ unavailable; App Experience events stay in the outbox until it is back", { error: message(err) });
    }
  }
}
