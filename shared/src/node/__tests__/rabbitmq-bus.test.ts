import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";
import amqp from "amqplib";
import { RabbitMQBus } from "../messaging/rabbitmq-bus.js";
import { EventType } from "../../events/event-types.js";
import { BaseEvent } from "../../events/base-event.js";

// The shared RabbitMQBus contract, on a real broker, independent of any service: every
// consumer (order, delivery, notification, websocket-gateway, …) relies on it.
// RABBITMQ_TEST_URL: a THROWAWAY broker (skipped otherwise). RABBITMQ_TEST_CONTAINER: its docker
// name, for broker-side connection kills (those cases are skipped without it).

const url = process.env.RABBITMQ_TEST_URL;
const container = process.env.RABBITMQ_TEST_CONTAINER;
const RECONNECT_MS = 200;
// A routing key no service in this suite publishes on its own
const TYPE = EventType.LOW_STOCK;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean | Promise<boolean>, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const ev = (n: number): BaseEvent => ({ id: randomUUID(), type: TYPE, timestamp: new Date(), payload: { n } });
const internals = (b: RabbitMQBus) => b as any;
const connected = (b: RabbitMQBus) => internals(b).isConnected === true && internals(b).channel !== null;

describe("RabbitMQBus on a real broker", { skip: !url && "set RABBITMQ_TEST_URL (throwaway broker) to run" }, () => {
  // Admin checks use a short-lived connection each: a broker-side close_all_connections must
  // not take the test's own probe down, and checkQueue on a missing queue closes its channel.
  const withAdmin = async <T>(fn: (ch: Awaited<ReturnType<Awaited<ReturnType<typeof amqp.connect>>["createChannel"]>>) => Promise<T>): Promise<T> => {
    const conn = await amqp.connect(url!);
    try {
      return await fn(await conn.createChannel());
    } finally {
      await conn.close().catch(() => {});
    }
  };
  const buses: RabbitMQBus[] = [];
  const bus = () => {
    const b = new RabbitMQBus(url!, { reconnectDelayMs: RECONNECT_MS });
    buses.push(b);
    return b;
  };
  const queue = () => `shared_bus_it_${randomUUID().slice(0, 8)}`;
  const consumers = (q: string) => withAdmin(async (ch) => (await ch.checkQueue(q)).consumerCount).catch(() => -1);
  const depth = (q: string) => withAdmin(async (ch) => (await ch.checkQueue(q)).messageCount).catch(() => -1);
  /** Network cut: the socket fails under amqplib (it sees an error, then close). */
  const resetSocket = (b: RabbitMQBus) => internals(b).connection.connection.stream.destroy(new Error("read ECONNRESET"));
  /** Broker-side close of every client connection (what a broker restart / failover does). */
  const brokerKill = () => execFileSync("docker", ["exec", container!, "rabbitmqctl", "close_all_connections", "shared-bus-test"], { stdio: "ignore" });

  after(async () => {
    for (const b of buses) await b.close();
  });

  test("publish → consume → ack (baseline)", async () => {
    const b = bus();
    const q = queue();
    const got: number[] = [];
    await b.subscribe(TYPE, q, async (e) => void got.push(e.payload.n));
    await b.publish(ev(1));
    await waitFor(() => got.length === 1, "delivery");
    assert.deepEqual(got, [1]);
    assert.equal(await consumers(q), 1);
  });

  test("connection reset: one reconnect, channel recreated, consumer re-registered exactly once, publishing recovers", async () => {
    const b = bus();
    const q = queue();
    const got: number[] = [];
    await b.subscribe(TYPE, q, async (e) => void got.push(e.payload.n));
    const oldChannel = internals(b).channel;
    let opens = 0;
    const open = internals(b).open.bind(b);
    internals(b).open = () => (opens++, open());

    resetSocket(b); // amqplib emits BOTH "error" and "close": must still reconnect once
    await waitFor(() => !connected(b), "disconnect");
    await assert.rejects(b.publish(ev(0)), /not connected/, "publishing while down fails loudly (never silently dropped)");
    await waitFor(() => connected(b), "reconnect");
    await sleep(RECONNECT_MS * 3); // a second (duplicate) reconnect would have happened by now
    assert.equal(opens, 1, "exactly one reconnect attempt");
    assert.notEqual(internals(b).channel, oldChannel, "a new channel, never the stale one");
    await waitFor(async () => (await consumers(q)) === 1, "consumer restored");

    await b.publish(ev(2));
    await waitFor(() => got.includes(2), "delivery after reconnect");
    await sleep(200);
    assert.deepEqual(got, [2], "delivered once (one consumer, not two)");
  });

  test("repeated interruptions (resets and broker-side kills): still exactly one consumer and one delivery each time", async () => {
    const b = bus();
    const q = queue();
    const got: number[] = [];
    await b.subscribe(TYPE, q, async (e) => void got.push(e.payload.n));
    for (let i = 1; i <= 6; i++) {
      if (container && i % 2 === 0) brokerKill();
      else resetSocket(b);
      await waitFor(() => !connected(b), `disconnect #${i}`);
      await waitFor(() => connected(b), `reconnect #${i}`);
      await waitFor(async () => (await consumers(q)) === 1, `consumer #${i}`);
      await b.publish(ev(i));
      await waitFor(() => got.includes(i), `delivery #${i}`);
    }
    await sleep(200);
    assert.deepEqual(got, [1, 2, 3, 4, 5, 6]);
    assert.equal(await consumers(q), 1);
  });

  test("several event types on one queue (the gateway pattern): one consumer per queue, every binding restored", async () => {
    const b = bus();
    const q = queue();
    const got: string[] = [];
    for (const t of [EventType.LOW_STOCK, EventType.PRODUCT_AVAILABILITY_CHANGED]) {
      await b.subscribe(t, q, async (e) => {
        if (e.type === t) got.push(t);
      });
    }
    assert.equal(await consumers(q), 1);
    resetSocket(b);
    await waitFor(() => !connected(b), "disconnect");
    await waitFor(() => connected(b), "reconnect");
    await waitFor(async () => (await consumers(q)) === 1, "consumer");
    await b.publish({ ...ev(1), type: EventType.PRODUCT_AVAILABILITY_CHANGED });
    await b.publish(ev(2));
    await waitFor(() => got.length === 2, "both types");
    assert.deepEqual(got.sort(), [EventType.LOW_STOCK, EventType.PRODUCT_AVAILABILITY_CHANGED].sort());
  });

  test("subscribing while disconnected is applied on reconnect", async () => {
    const b = bus();
    await b.connect();
    resetSocket(b);
    await waitFor(() => !connected(b), "disconnect");
    const q = queue();
    const got: number[] = [];
    await b.subscribe(TYPE, q, async (e) => void got.push(e.payload.n)); // the bus reconnects inside or later
    await waitFor(() => connected(b), "reconnect");
    await waitFor(async () => (await consumers(q)) === 1, "late binding consumed");
    await b.publish(ev(7));
    await waitFor(() => got.includes(7), "delivery");
  });

  test("a message in flight when the connection drops is redelivered on the new channel (at least once), no channel error", async () => {
    const b = bus();
    const q = queue();
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await b.subscribe(TYPE, q, async (e) => {
      seen.push(e.id);
      if (seen.length === 1) await gate; // first delivery still in its handler…
    });
    const e = ev(9);
    await b.publish(e);
    await waitFor(() => seen.length === 1, "first delivery");
    resetSocket(b); // …when the connection goes
    release(); // its ack now targets a dead channel: must not touch the new one
    await waitFor(() => connected(b), "reconnect");
    await waitFor(() => seen.length === 2, "redelivery");
    assert.deepEqual(seen, [e.id, e.id], "same event redelivered (consumers dedupe by id)");
    await sleep(300);
    assert.ok(connected(b), "the new channel was not closed by a stale ack");
    assert.equal(await depth(q), 0, "and the redelivery was acked");
  });

  /** Drain a queue through the probe; returns the parsed ids (or raw text) of what was in it. */
  const drain = (q: string) =>
    withAdmin(async (ch) => {
      const out: string[] = [];
      for (let m = await ch.get(q, { noAck: true }); m; m = await ch.get(q, { noAck: true })) {
        const raw = m.content.toString();
        try {
          out.push(JSON.parse(raw).id);
        } catch {
          out.push(raw);
        }
      }
      return out;
    });

  test("handler failure: requeued once, then dead-lettered; non-JSON and ValidationError go straight to the DLQ", async () => {
    // A routing key no other test binds: the shared DLX fans dead letters out by event type
    // (see the next test), so other live queues on the same type would pollute this DLQ
    const T = EventType.SLA_COURIER_PICKUP_EXPIRED;
    const b = bus();
    const q = queue();
    const calls: string[] = [];
    await b.subscribe(T, q, async (e) => {
      calls.push(e.payload.kind);
      if (e.payload.kind === "validation") throw Object.assign(new Error("bad"), { name: "ValidationError" });
      if (e.payload.kind === "flaky") throw new Error("transient");
    });
    const flaky = { ...ev(1), type: T, payload: { kind: "flaky" } };
    const invalid = { ...ev(2), type: T, payload: { kind: "validation" } };
    await b.publish(flaky);
    await b.publish(invalid);
    const conn = await amqp.connect(url!);
    const ch = await conn.createConfirmChannel();
    ch.publish("citymarket_events", T, Buffer.from("{not json"));
    await ch.waitForConfirms(); // the broker has it before the probe connection closes
    await conn.close();
    await waitFor(async () => (await depth(`${q}_dlq`)) === 3, "three dead letters");
    assert.deepEqual((await drain(`${q}_dlq`)).sort(), [flaky.id, invalid.id, "{not json"].sort());
    assert.deepEqual(calls.sort(), ["flaky", "flaky", "validation"], "flaky retried once, validation never, non-JSON never reached a handler");
    assert.equal(await depth(q), 0);
  });

  test("KNOWN (pre-existing topology): a dead letter is copied to EVERY DLQ bound to the same event type", async () => {
    // citymarket_events_dlx is a topic exchange and each <queue>_dlq is bound by event type,
    // with no x-dead-letter-routing-key: one poison message rejected by queue A also lands in
    // queue B's DLQ. Nothing is lost or redelivered to a handler; DLQ counts are inflated.
    // Not changed here: altering x-dead-letter-* on existing durable queues fails the re-declare
    // (406 PRECONDITION_FAILED) until those queues are deleted. Pinned so a fix is noticed.
    const T = EventType.SLA_COURIER_ASSIGNMENT_EXPIRED;
    const a = bus();
    const b = bus();
    const qa = queue();
    const qb = queue();
    await a.subscribe(T, qa, async (e) => {
      if (e.payload.poison) throw Object.assign(new Error("bad"), { name: "ValidationError" });
    });
    let bCalls = 0;
    await b.subscribe(T, qb, async () => void bCalls++);
    const poison = { ...ev(1), type: T, payload: { poison: true } };
    await a.publish(poison);
    await waitFor(async () => (await depth(`${qa}_dlq`)) === 1 && (await depth(`${qb}_dlq`)) === 1, "fan-out");
    assert.equal(bCalls, 1, "B handled its own copy normally");
    assert.deepEqual(await drain(`${qb}_dlq`), [poison.id], "B's DLQ holds A's rejection");
  });

  test("close() while a reconnect is pending: no reconnect ever happens", async () => {
    const b = bus();
    await b.connect();
    let opens = 0;
    const open = internals(b).open.bind(b);
    internals(b).open = () => (opens++, open());
    resetSocket(b);
    await waitFor(() => internals(b).reconnectTimer !== null, "reconnect scheduled");
    await b.close();
    await sleep(RECONNECT_MS * 4);
    assert.equal(opens, 0);
    assert.equal(internals(b).connection, null);
    assert.equal(connected(b), false);
    await assert.rejects(b.publish(ev(1)), /not connected/);
  });

  test("close() while a connect is in flight: the late connection is closed, not leaked", async () => {
    const b = bus();
    const pending = b.connect(); // TCP + AMQP handshake still running
    await b.close();
    await pending;
    await sleep(200);
    assert.equal(internals(b).connection, null);
    assert.equal(connected(b), false);
  });

  test("broker unreachable at start: connect() doesn't throw, keeps retrying, and close() stops it", async () => {
    const b = new RabbitMQBus("amqp://guest:guest@127.0.0.1:1", { reconnectDelayMs: 50 });
    let opens = 0;
    const open = (b as any).open.bind(b);
    (b as any).open = () => (opens++, open());
    await b.connect();
    await waitFor(() => opens >= 3, "retries");
    await b.close();
    const after = opens;
    await sleep(300);
    assert.equal(opens, after, "no retry after close()");
  });
});
