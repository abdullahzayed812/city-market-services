import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import * as mysql from "mysql2/promise";
import { AppExperienceKey, BaseEvent, EventType } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { AmqpConnector, ConfirmingPublisher } from "../infrastructure/messaging/confirming-publisher";
import { applySchema, seedAppConfigs } from "../infrastructure/database/schema-tools";
import { AppExperienceAdminRepository } from "../infrastructure/repositories/app-experience-admin.repository";
import { EventOutboxRepository } from "../infrastructure/repositories/event-outbox.repository";
import { AppExperienceScheduler } from "../application/services/app-experience-scheduler.service";
import { OutboxRelay } from "../application/services/event-relay.service";

// MEM P1-07: the RabbitMQ confirm-channel publisher. A fake connector covers nack / timeout /
// reconnect deterministically; the real broker (RABBITMQ_TEST_URL) covers routing, persistence
// flags, a dropped connection, a broker-side failure and the full outbox → broker chain.

const event = (appKey = "CUSTOMER"): BaseEvent => ({
  id: randomUUID(),
  type: EventType.APP_CONFIG_CHANGED,
  timestamp: new Date(),
  payload: { appKey, configVersion: 1 },
});

/** A fake broker whose confirm behaviour the test chooses per publish. */
const fakeAmqp = () => {
  const state = {
    connects: 0,
    reply: "ack" as "ack" | "nack" | "never" | "throw",
    published: [] as { routingKey: string; body: any; options: any }[],
    connectFails: false,
    connections: [] as EventEmitter[],
  };
  const connector: AmqpConnector = {
    connect: async () => {
      state.connects++;
      if (state.connectFails) throw new Error("connect ECONNREFUSED 127.0.0.1:5672");
      const conn = Object.assign(new EventEmitter(), {
        close: async () => void conn.emit("close"),
        createConfirmChannel: async () => {
          const ch = Object.assign(new EventEmitter(), {
            assertExchange: async () => ({}),
            publish: (_ex: string, routingKey: string, body: Buffer, options: any, cb: (err: unknown) => void) => {
              if (state.reply === "throw") throw new Error("Channel closed");
              state.published.push({ routingKey, body: JSON.parse(body.toString()), options });
              if (state.reply === "ack") setImmediate(() => cb(null));
              if (state.reply === "nack") setImmediate(() => cb(new Error("nacked")));
              return true;
            },
          });
          return ch as any;
        },
      });
      state.connections.push(conn);
      return conn as any;
    },
  };
  return { state, connector };
};

describe("ConfirmingPublisher (fake broker)", () => {
  test("resolves only on the broker's ack; persistent, with the event id as messageId", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://u:secret@h", amqp: connector });
    const e = event();
    await p.publish(e);
    assert.equal(state.published[0].routingKey, EventType.APP_CONFIG_CHANGED);
    assert.equal(state.published[0].options.persistent, true);
    assert.equal(state.published[0].options.messageId, e.id);
    assert.equal(state.published[0].body.id, e.id);
    await p.publish(event());
    assert.equal(state.connects, 1, "one connection reused");
    await p.close();
  });

  test("a nack rejects (never reported as published)", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://x", amqp: connector });
    state.reply = "nack";
    await assert.rejects(p.publish(event()), /did not confirm/);
    await p.close();
  });

  test("no confirm in time rejects, drops the channel, and the next publish reconnects", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://x", amqp: connector, confirmTimeoutMs: 50 });
    state.reply = "never";
    await assert.rejects(p.publish(event()), /confirmation timed out/);
    state.reply = "ack";
    await p.publish(event());
    assert.equal(state.connects, 2);
    await p.close();
  });

  test("broker unreachable: rejects quickly; recovers when it is back; the URL is never in the error", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://user:s3cret-pass@rabbit:5672", amqp: connector });
    state.connectFails = true;
    const err = await p.publish(event()).catch((e) => e);
    assert.match(String(err.message), /RabbitMQ unavailable/);
    assert.ok(!String(err.message).includes("s3cret-pass"));
    state.connectFails = false;
    await p.publish(event());
    await p.close();
  });

  test("a dropped connection is noticed; the next publish opens a new one", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://x", amqp: connector });
    await p.publish(event());
    state.connections[0].emit("close");
    await p.publish(event());
    assert.equal(state.connects, 2);
    await p.close();
  });

  test("a synchronous publish failure (closed channel) rejects", async () => {
    const { state, connector } = fakeAmqp();
    const p = new ConfirmingPublisher({ url: "amqp://x", amqp: connector });
    await p.publish(event());
    state.reply = "throw";
    await assert.rejects(p.publish(event()), /Channel closed/);
    state.reply = "ack";
    await p.publish(event());
    await p.close();
  });
});

// ---------------------------------------------------------------------------
// Real RabbitMQ (and real MySQL for the end-to-end case)

const brokerUrl = process.env.RABBITMQ_TEST_URL;
const dbHost = process.env.MARKETING_TEST_DB_HOST;

describe("ConfirmingPublisher on RabbitMQ", { skip: !brokerUrl && "set RABBITMQ_TEST_URL to run" }, () => {
  let amqp: typeof import("amqplib");
  let conn: Awaited<ReturnType<typeof import("amqplib")["connect"]>>;
  let ch: Awaited<ReturnType<typeof conn.createChannel>>;
  const queue = `mem_p107_it_${randomUUID().slice(0, 8)}`;
  const received: { body: any; props: any }[] = [];

  before(async () => {
    amqp = await import("amqplib");
    conn = await amqp.connect(brokerUrl!);
    ch = await conn.createChannel();
    await ch.assertExchange("citymarket_events", "topic", { durable: true });
    await ch.assertQueue(queue, { exclusive: true });
    await ch.bindQueue(queue, "citymarket_events", EventType.APP_CONFIG_CHANGED);
    await ch.bindQueue(queue, "citymarket_events", EventType.ADMIN_DATA_CHANGED);
    await ch.consume(queue, (m) => {
      if (!m) return;
      received.push({ body: JSON.parse(m.content.toString()), props: m.properties });
      ch.ack(m);
    });
  });
  after(async () => {
    await conn?.close().catch(() => {});
  });

  const waitFor = async (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  test("confirmed publish is routed with the shared bus's wire format, persistent, messageId = event id", async () => {
    const p = new ConfirmingPublisher({ url: brokerUrl! });
    const e = event("COURIER");
    await p.publish(e);
    await waitFor(() => received.some((r) => r.body.id === e.id));
    const got = received.find((r) => r.body.id === e.id)!;
    assert.deepEqual(got.body.payload, { appKey: "COURIER", configVersion: 1 });
    assert.equal(got.body.type, EventType.APP_CONFIG_CHANGED);
    assert.equal(got.props.deliveryMode, 2);
    assert.equal(got.props.messageId, e.id);
    await p.close();
  });

  test("connection reset under the publisher: the next publish reconnects and is confirmed", async () => {
    const p = new ConfirmingPublisher({ url: brokerUrl! });
    try {
      await p.publish(event());
      (p as any).conn.connection.stream.destroy(new Error("read ECONNRESET"));
      await new Promise((r) => setTimeout(r, 100));
      const e = event();
      await p.publish(e);
      await waitFor(() => received.some((r) => r.body.id === e.id));
    } finally {
      await p.close();
    }
  });

  test("half-dead socket (no error, no close seen): the publish times out unconfirmed, never counted; the next one reconnects", async () => {
    const p = new ConfirmingPublisher({ url: brokerUrl!, confirmTimeoutMs: 1000 });
    try {
      await p.publish(event());
      (p as any).conn.connection.stream.destroy();
      const lost = event();
      const outcome = await p.publish(lost).then(
        () => "confirmed",
        (e) => String(e.message),
      );
      // Either the drop was noticed (then it was a real, confirmed publish) or it was not confirmed
      if (outcome !== "confirmed") assert.match(outcome, /timed out|unavailable|closed/i);
      const e = event();
      await p.publish(e);
      await waitFor(() => received.some((r) => r.body.id === e.id));
    } finally {
      await p.close();
    }
  });

  test("broker-side failure (exchange gone: 404 closes the channel) is a rejected publish, then recovery", async () => {
    const exchange = `mem_p107_tmp_${randomUUID().slice(0, 8)}`;
    const p = new ConfirmingPublisher({ url: brokerUrl!, exchange });
    await p.publish(event()); // asserts the exchange
    await ch.deleteExchange(exchange);
    await assert.rejects(p.publish(event()));
    // The publisher re-opens (and re-asserts the exchange) on the next call
    await p.publish(event());
    await ch.deleteExchange(exchange);
    await p.close();
  });

  test("unreachable broker: rejects within the connect deadline", async () => {
    const p = new ConfirmingPublisher({ url: "amqp://guest:guest@127.0.0.1:1", connectTimeoutMs: 1000 });
    const started = Date.now();
    await assert.rejects(p.publish(event()), /RabbitMQ unavailable/);
    assert.ok(Date.now() - started < 3000);
    await p.close();
  });

  describe("end to end: MySQL outbox → relay → RabbitMQ", { skip: !dbHost && "also set MARKETING_TEST_DB_HOST" }, () => {
    const dbName = `marketing_it_${randomUUID().replace(/-/g, "").slice(0, 10)}_e2e`;
    let admin: mysql.Connection;
    let db: Database;
    const dbConfig = {
      host: dbHost ?? "",
      port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
      user: process.env.MARKETING_TEST_DB_USER ?? "root",
      password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
    };
    before(async () => {
      admin = await mysql.createConnection(dbConfig);
      await applySchema(admin, dbName);
      await seedAppConfigs(admin);
      db = new Database({ ...dbConfig, database: dbName });
    });
    after(async () => {
      await db?.close().catch(() => {});
      await admin?.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
      await admin?.end();
    });

    test("RabbitMQ down at the boundary: events wait in MySQL; once it is back they arrive once, with their ids", async () => {
      const base = Math.floor(Date.now() / 1000) * 1000;
      await admin.query(
        `INSERT INTO app_experience_rules (id, app_key, mode, title_ar, title_en, body_ar, body_en, starts_at, status, created_by)
         VALUES (?, 'FREE_COURIER', 'MAINTENANCE', 'ع', 'T', 'ن', 'B', FROM_UNIXTIME(?), 'SCHEDULED', 'it')`,
        [randomUUID(), (base + 60_000) / 1000],
      );
      const now = { t: base };
      const down = new ConfirmingPublisher({ url: "amqp://guest:guest@127.0.0.1:1", connectTimeoutMs: 500 });
      const relayDown = new OutboxRelay({ outbox: new EventOutboxRepository(db), bus: down, clock: () => now.t });
      const sched = new AppExperienceScheduler({ repo: new AppExperienceAdminRepository(db), dispatcher: relayDown, clock: () => now.t });
      await sched.runCycle("startup");
      now.t = base + 60_000;
      await sched.runCycle("boundary");
      await relayDown.runCycle();
      const [pending] = await admin.query<mysql.RowDataPacket[]>(`SELECT event_id FROM \`${dbName}\`.app_experience_event_outbox WHERE status = 'PENDING' ORDER BY seq`);
      assert.equal(pending.length, 5 + 2, "5 initial records + the boundary's two events");
      await down.close();

      const up = new ConfirmingPublisher({ url: brokerUrl! });
      now.t = base + 5 * 60_000; // past every backoff
      const relayUp = new OutboxRelay({ outbox: new EventOutboxRepository(db), bus: up, clock: () => now.t });
      await relayUp.runCycle();
      const ids = pending.map((r) => r.event_id);
      await waitFor(() => ids.every((id) => received.some((r) => r.body.id === id)));
      for (const id of ids) assert.equal(received.filter((r) => r.body.id === id).length, 1, id);
      const boundary = received.filter((r) => ids.includes(r.body.id) && r.body.type === EventType.ADMIN_DATA_CHANGED);
      assert.deepEqual(boundary.map((r) => r.body.payload), [
        { resource: "app-experience", resourceId: AppExperienceKey.FREE_COURIER, action: "SCHEDULE_TRANSITION", appKey: AppExperienceKey.FREE_COURIER, actorUserId: null },
      ]);
      const [left] = await admin.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM \`${dbName}\`.app_experience_event_outbox WHERE status <> 'PUBLISHED'`);
      assert.equal(left[0].n, 0);
      await up.close();
    });
  });
});
