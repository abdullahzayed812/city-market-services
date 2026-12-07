import { BaseEvent } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { OutboxEvent, OutboxOutcome, OutboxRow } from "../../core/entities/app-experience-events.entity";
import { IEventOutboxRepository } from "../../core/interfaces/event-outbox.repository";
import { EventBus } from "../../infrastructure/messaging/marketing-event.publisher";

// MEM P1-07: publishes the App Experience event outbox.
//
// Delivery guarantee: AT LEAST ONCE, as long as RabbitMQ accepts the event within
// maxEventAgeMs (24 h) of the change. A row is marked PUBLISHED only after the broker
// confirmed it. Two paths, both safe to run in every replica:
//   1. dispatch(): right after its transaction commits, the writer publishes its own events
//      (lowest latency) and marks them. Best effort: a failure only leaves the rows PENDING.
//   2. the relay loop: every idleIntervalMs, or when nudged, it takes due PENDING rows
//      (FOR UPDATE SKIP LOCKED, so two replicas never take the same row), publishes them and
//      records the outcome. Failed rows are retried with exponential backoff.
// A duplicate can reach the broker when a publish was confirmed but marking it failed, or a
// relay crashed before its commit: it carries the same event id, and consumers drop it.

export interface EventDispatcher {
  /** Publish events of a committed transaction now; never throws. */
  dispatch(events: readonly OutboxEvent[]): Promise<void>;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface OutboxRelayOptions {
  outbox: IEventOutboxRepository;
  /** Without a bus nothing is published (rows stay PENDING). */
  bus?: EventBus;
  clock?: () => number;
  timers?: Timers;
  batchSize?: number;
  /** Poll interval when idle. Default 5000 ms. */
  idleIntervalMs?: number;
  /** Retry backoff: base * 2^(attempts), capped. Defaults 1000 ms / 60000 ms. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** An event the broker didn't accept within this age is given up (FAILED). Default 24 h. */
  maxEventAgeMs?: number;
  /** PUBLISHED/FAILED rows are deleted after this. Default 7 days. */
  retentionMs?: number;
}

export interface DrainResult {
  taken: number;
  published: number;
  retried: number;
  failed: number;
}

const DAY = 24 * 60 * 60 * 1000;
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const toWireEvent = (e: Pick<OutboxEvent, "eventId" | "type" | "payload" | "createdAt">): BaseEvent => ({
  id: e.eventId,
  type: e.type,
  timestamp: new Date(e.createdAt),
  payload: e.payload,
});

export class OutboxRelay implements EventDispatcher {
  private readonly clock: () => number;
  private readonly timers: Timers;
  private readonly batchSize: number;
  private readonly idleIntervalMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly maxEventAgeMs: number;
  private readonly retentionMs: number;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private started = false;
  private lastPurge = 0;
  private failing = false;

  constructor(private readonly o: OutboxRelayOptions) {
    this.clock = o.clock ?? Date.now;
    this.timers = o.timers ?? realTimers;
    this.batchSize = o.batchSize ?? 50;
    this.idleIntervalMs = Math.max(500, o.idleIntervalMs ?? 5000);
    this.retryBaseMs = o.retryBaseMs ?? 1000;
    this.retryMaxMs = o.retryMaxMs ?? 60_000;
    this.maxEventAgeMs = o.maxEventAgeMs ?? DAY;
    this.retentionMs = o.retentionMs ?? 7 * DAY;
  }

  async dispatch(events: readonly OutboxEvent[]): Promise<void> {
    const bus = this.o.bus;
    if (!bus || events.length === 0) return;
    // All publishes start synchronously, in order (one confirm channel keeps the order)
    const results = await Promise.allSettled(events.map((e) => bus.publish(toWireEvent(e))));
    const published = events.filter((_, i) => results[i].status === "fulfilled").map((e) => e.eventId);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length > 0) {
      Logger.warn("[marketing] event publish failed; the outbox relay retries it (the change is saved)", {
        events: failed.length,
        error: errorMessage(failed[0].reason),
      });
    }
    if (published.length > 0) {
      try {
        await this.o.outbox.markPublished(published, this.clock());
        Logger.debug("[marketing] events published", { events: published.length });
      } catch (err) {
        // The broker has them; a relay may publish them again later (same ids)
        Logger.warn("[marketing] could not mark published events; they may be delivered twice", { error: errorMessage(err) });
      }
    }
  }

  /** One batch: due PENDING rows → broker → outcome per row. */
  async drainOnce(): Promise<DrainResult> {
    const result: DrainResult = { taken: 0, published: 0, retried: 0, failed: 0 };
    const bus = this.o.bus;
    if (!bus) return result;
    const now = this.clock();
    result.taken = await this.o.outbox.processDue(this.batchSize, now, async (rows) => {
      const outcomes: OutboxOutcome[] = [];
      let brokerError: string | null = null;
      for (const row of rows) {
        if (brokerError !== null) {
          // The broker just failed: don't hammer it, and don't count an attempt for these
          outcomes.push({ seq: row.seq, result: "skipped" });
          continue;
        }
        try {
          await bus.publish(toWireEvent(row));
          outcomes.push({ seq: row.seq, result: "published" });
          result.published++;
        } catch (err) {
          brokerError = errorMessage(err);
          outcomes.push(this.failure(row, brokerError, now));
        }
      }
      for (const o of outcomes) {
        if (o.result === "retry") result.retried++;
        if (o.result === "failed") result.failed++;
      }
      return outcomes;
    });
    return result;
  }

  private failure(row: OutboxRow, error: string, now: number): OutboxOutcome {
    if (now - row.createdAt >= this.maxEventAgeMs) {
      Logger.error(`[marketing] giving up on event ${row.type} ${row.eventId} (${row.appKey}) after ${row.attempts + 1} attempts`, { error });
      return { seq: row.seq, result: "failed", error };
    }
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(row.attempts, 20));
    return { seq: row.seq, result: "retry", nextAttemptAt: now + delay, error };
  }

  /** Runs batches until nothing is due (bounded), then purges old rows once an hour. */
  async runCycle(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          for (let i = 0; i < 20; i++) {
            const r = await this.drainOnce();
            if (r.published + r.retried + r.failed > 0) {
              Logger.info("[marketing] outbox relay batch", r);
            }
            // A full batch that all went out: there may be more
            if (r.taken < this.batchSize || r.published < r.taken) break;
          }
          await this.purgeIfDue();
          if (this.failing) {
            this.failing = false;
            Logger.info("[marketing] outbox relay recovered");
          }
        } catch (err) {
          // Database unavailable: keep the rows, try again on the next tick
          if (!this.failing) Logger.warn("[marketing] outbox relay failed; retrying", { error: errorMessage(err) });
          this.failing = true;
        }
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async purgeIfDue(): Promise<void> {
    const now = this.clock();
    if (now - this.lastPurge < 60 * 60 * 1000) return;
    this.lastPurge = now;
    let total = 0;
    for (let i = 0; i < 10; i++) {
      const n = await this.o.outbox.purge(now - this.retentionMs, 1000);
      total += n;
      if (n < 1000) break;
    }
    if (total > 0) Logger.info("[marketing] outbox retention purge", { deleted: total });
  }

  start(): void {
    if (this.started || !this.o.bus) return;
    this.started = true;
    this.schedule(0);
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  /** Run soon (e.g. a commit whose own publish failed, or the broker came back). */
  nudge(delayMs = 0): void {
    if (this.started) this.schedule(delayMs);
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.runCycle().finally(() => {
        if (this.started && this.timer === null) this.schedule(this.idleIntervalMs);
      });
    }, delayMs);
  }

  /** Waits for a cycle in progress (shutdown, tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }
}
