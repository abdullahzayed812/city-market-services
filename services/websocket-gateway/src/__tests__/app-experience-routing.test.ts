import "./setup-env";
// Profile lookups (vendor / courier / office rooms) fail fast in these tests
process.env.VENDOR_SERVICE_URL = "http://127.0.0.1:9";
process.env.DELIVERY_SERVICE_URL = "http://127.0.0.1:9";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import jwt from "jsonwebtoken";
import { Server } from "socket.io";
import { io as connectClient, Socket as ClientSocket } from "socket.io-client";
import { EventType, RecentEventIds, UserRole } from "@city-market/shared";
import { RabbitMQBus } from "@city-market/shared/node";
import { createEventHandler, setupEventConsumer } from "../events";
import { setupSocketServer } from "../socket";
import { appRoomsForRole } from "../app-experience-routing";

// MEM P1-07: App Experience routing in the websocket-gateway.

type Emit = { room: string; type: string; payload: any };
const fakeIo = () => {
  const emits: Emit[] = [];
  const io = { to: (room: string) => ({ emit: (type: string, payload: any) => void emits.push({ room, type, payload }) }) } as any;
  return { io, emits };
};
const noLookup = async () => null;
const appEvent = (appKey: string, configVersion = 3, id: string = randomUUID(), extra: object = {}) => ({
  id,
  type: EventType.APP_CONFIG_CHANGED,
  timestamp: new Date().toISOString(),
  payload: { appKey, configVersion, ...extra },
});
const adminEvent = (id: string = randomUUID(), payload: any = { resource: "app-experience", resourceId: "COURIER", action: "SCHEDULE_TRANSITION", appKey: "COURIER", actorUserId: null }) => ({
  id,
  type: EventType.ADMIN_DATA_CHANGED,
  timestamp: new Date().toISOString(),
  payload,
});

describe("app rooms come from the verified role only", () => {
  test("role → app rooms", () => {
    assert.deepEqual(appRoomsForRole(UserRole.CUSTOMER), ["app:CUSTOMER"]);
    assert.deepEqual(appRoomsForRole(UserRole.VENDOR), ["app:MERCHANT"]);
    assert.deepEqual(appRoomsForRole(UserRole.DELIVERY_MANAGER), ["app:DELIVERY_OFFICE"]);
    assert.deepEqual(appRoomsForRole(UserRole.COURIER), ["app:COURIER", "app:FREE_COURIER"]);
    assert.deepEqual(appRoomsForRole(UserRole.ADMIN), [], "admins are never gated: no app room");
    for (const bad of ["", "admin", "__proto__", "constructor", undefined, null, 42]) assert.deepEqual(appRoomsForRole(bad), []);
  });
});

describe("APP_CONFIG_CHANGED / ADMIN_DATA_CHANGED routing", () => {
  test("APP_CONFIG_CHANGED reaches only the affected app's room, never admins", async () => {
    const { io, emits } = fakeIo();
    const ev = appEvent("FREE_COURIER", 7);
    await createEventHandler(io, noLookup)(ev);
    assert.deepEqual(emits, [{ room: "app:FREE_COURIER", type: EventType.APP_CONFIG_CHANGED, payload: { appKey: "FREE_COURIER", configVersion: 7, eventId: ev.id } }]);
  });

  test("trigger (ADMIN | SCHEDULE) is forwarded; absent on older events; anything else is malformed", async () => {
    const { io, emits } = fakeIo();
    const handle = createEventHandler(io, noLookup);
    const sched = appEvent("COURIER", 4, randomUUID(), { trigger: "SCHEDULE" });
    await handle(sched);
    await handle(appEvent("COURIER", 5, randomUUID(), { trigger: "ADMIN" }));
    const legacy = appEvent("COURIER", 5);
    await handle(legacy);
    assert.deepEqual(emits.map((e) => e.payload), [
      { appKey: "COURIER", configVersion: 4, eventId: sched.id, trigger: "SCHEDULE" },
      { appKey: "COURIER", configVersion: 5, eventId: emits[1].payload.eventId, trigger: "ADMIN" },
      { appKey: "COURIER", configVersion: 5, eventId: legacy.id },
    ]);
    for (const bad of ["schedule", "", 1, null, "SYSTEM"]) {
      await assert.rejects(handle(appEvent("COURIER", 5, randomUUID(), { trigger: bad })), { name: "ValidationError" }, String(bad));
    }
  });

  test("only the validated fields are forwarded to apps (anything else in the payload is dropped)", async () => {
    const { io, emits } = fakeIo();
    await createEventHandler(io, noLookup)(appEvent("CUSTOMER", 2, randomUUID(), { emergencyReason: "OPS-4711 secret", actorUserId: "admin-1", token: "eyJ..." }));
    assert.deepEqual(Object.keys(emits[0].payload).sort(), ["appKey", "configVersion", "eventId"]);
    assert.ok(!JSON.stringify(emits).includes("OPS-4711"));
  });

  test("a duplicate delivery (same event id) is emitted once", async () => {
    const { io, emits } = fakeIo();
    const handle = createEventHandler(io, noLookup, new RecentEventIds(100));
    const ev = appEvent("MERCHANT");
    await handle(ev);
    await handle(ev);
    await handle({ ...ev });
    assert.equal(emits.length, 1);
    const admin = adminEvent();
    await handle(admin);
    await handle(admin);
    assert.equal(emits.filter((e) => e.type === EventType.ADMIN_DATA_CHANGED).length, 1);
  });

  test("malformed APP_CONFIG_CHANGED → ValidationError (dead-lettered by the bus), nothing emitted", async () => {
    const bad = [
      { ...appEvent("CUSTOMER"), id: undefined },
      { ...appEvent("CUSTOMER"), id: "has spaces and ;" },
      appEvent("ADMIN"),
      appEvent("customer"),
      appEvent("__proto__"),
      appEvent("CUSTOMER", 0),
      appEvent("CUSTOMER", 1.5),
      appEvent("CUSTOMER", "3" as any),
      { id: randomUUID(), type: EventType.APP_CONFIG_CHANGED, payload: null },
      { id: randomUUID(), type: EventType.APP_CONFIG_CHANGED, payload: ["CUSTOMER"] },
    ];
    for (const ev of bad) {
      const { io, emits } = fakeIo();
      await assert.rejects(createEventHandler(io, noLookup)(ev), (err: any) => err.name === "ValidationError", JSON.stringify(ev));
      assert.equal(emits.length, 0);
    }
  });

  test("ADMIN_DATA_CHANGED goes to admins only, payload kept as it is; malformed → ValidationError", async () => {
    const { io, emits } = fakeIo();
    const ev = adminEvent();
    await createEventHandler(io, noLookup)(ev);
    assert.deepEqual(emits, [{ room: `role:${UserRole.ADMIN}`, type: EventType.ADMIN_DATA_CHANGED, payload: { ...ev.payload, eventId: ev.id } }]);
    await assert.rejects(createEventHandler(io, noLookup)(adminEvent(randomUUID(), null)), { name: "ValidationError" });
    await assert.rejects(createEventHandler(io, noLookup)({ ...adminEvent(), id: 5 }), { name: "ValidationError" });
  });
});

// ---------------------------------------------------------------------------
// Real socket.io server and clients

const key = () => process.env.JWT_ACCESS_SECRET!;
const userToken = (role: string, userId: string = randomUUID()) => jwt.sign({ userId, email: "u@test", role }, key(), { expiresIn: "5m" });

interface Live {
  io: Server;
  url: string;
  close: () => Promise<void>;
}

const startGateway = async (): Promise<Live> => {
  const server = http.createServer();
  const io = new Server(server);
  setupSocketServer(io);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    io,
    url,
    close: () =>
      new Promise<void>((r) => {
        io.close();
        server.close(() => r());
      }),
  };
};

/** A connected client that records every event it receives. */
const client = async (url: string, auth: Record<string, unknown>, query: Record<string, string> = {}) => {
  const socket: ClientSocket = connectClient(url, { auth, query, transports: ["websocket"], reconnection: false, forceNew: true });
  const got: { type: string; payload: any }[] = [];
  socket.onAny((type, payload) => got.push({ type, payload }));
  const error = await new Promise<Error | null>((resolve) => {
    socket.once("connect", () => resolve(null));
    socket.once("connect_error", (e) => resolve(e));
  });
  return { socket, got, error };
};

const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
const roomsOf = (io: Server) => new Set([...io.of("/").adapter.rooms.keys()]);

describe("socket.io end to end", () => {
  let gw: Live;
  before(async () => {
    gw = await startGateway();
  });
  after(async () => {
    await gw.close();
  });

  test("each app hears its own changes only; admins hear ADMIN_DATA_CHANGED only; clients can't pick rooms", async () => {
    const customer = await client(gw.url, { token: userToken(UserRole.CUSTOMER) });
    const courier = await client(gw.url, { token: userToken(UserRole.COURIER) });
    const admin = await client(gw.url, { token: userToken(UserRole.ADMIN) });
    // A customer trying to choose its app / admin rooms: handshake fields and messages are ignored
    const sneaky = await client(gw.url, { token: userToken(UserRole.CUSTOMER), appKey: "COURIER", rooms: ["role:ADMIN", "app:COURIER"] }, { appKey: "COURIER", room: "role:ADMIN" });
    for (const c of [customer, courier, admin, sneaky]) assert.equal(c.error, null);
    for (const msg of ["subscribe", "join", "app-config:subscribe"]) {
      sneaky.socket.emit(msg, { appKey: "COURIER" });
      sneaky.socket.emit(msg, "role:ADMIN");
    }
    await settle();

    const handle = createEventHandler(gw.io, noLookup);
    await handle(appEvent("CUSTOMER", 2));
    await handle(appEvent("COURIER", 3));
    await handle(appEvent("FREE_COURIER", 4));
    await handle(appEvent("MERCHANT", 5));
    await handle(adminEvent());
    await settle();

    const seen = (c: { got: { type: string; payload: any }[] }) => c.got.map((g) => `${g.type}:${g.payload.appKey}`).sort();
    assert.deepEqual(seen(customer), ["APP_CONFIG_CHANGED:CUSTOMER"]);
    assert.deepEqual(seen(sneaky), ["APP_CONFIG_CHANGED:CUSTOMER"]);
    assert.deepEqual(seen(courier), ["APP_CONFIG_CHANGED:COURIER", "APP_CONFIG_CHANGED:FREE_COURIER"]);
    assert.deepEqual(seen(admin), ["ADMIN_DATA_CHANGED:COURIER"]);
    for (const c of [customer, courier, admin, sneaky]) c.socket.disconnect();
  });

  test("handshake: unsigned / wrong-algorithm tokens and tokens without a known role are refused", async () => {
    const none = jwt.sign({ userId: "u1", role: "ADMIN" }, "", { algorithm: "none" } as any);
    const hs512 = jwt.sign({ userId: "u1", role: "ADMIN" }, key(), { algorithm: "HS512" });
    const noRole = jwt.sign({ userId: "u1" }, key());
    const oddRole = jwt.sign({ userId: "u1", role: "SUPERADMIN" }, key());
    const noUser = jwt.sign({ role: "ADMIN" }, key());
    for (const token of [none, hs512, noRole, oddRole, noUser]) {
      const c = await client(gw.url, { token });
      assert.match(String(c.error?.message), /Authentication error/);
      c.socket.close();
    }
  });

  test("disconnect removes every room; reconnecting restores only what the new token allows", async () => {
    const userId = randomUUID();
    const first = await client(gw.url, { token: userToken(UserRole.COURIER, userId) });
    await settle();
    assert.ok(roomsOf(gw.io).has("app:COURIER"));
    first.socket.disconnect();
    await settle();
    const after = roomsOf(gw.io);
    for (const r of ["app:COURIER", "app:FREE_COURIER", `user:${userId}`, "role:COURIER"]) assert.ok(!after.has(r), r);

    // Same user, now with a customer token: only the customer app room
    const again = await client(gw.url, { token: userToken(UserRole.CUSTOMER, userId) });
    await settle();
    const handle = createEventHandler(gw.io, noLookup);
    await handle(appEvent("COURIER"));
    await handle(appEvent("CUSTOMER"));
    await settle();
    assert.deepEqual(again.got.map((g) => g.payload.appKey), ["CUSTOMER"]);
    const [id] = [...gw.io.of("/").sockets.keys()];
    assert.deepEqual([...gw.io.of("/").sockets.get(id)!.rooms].filter((r) => r.startsWith("app:")), ["app:CUSTOMER"]);
    again.socket.disconnect();
  });
});

// ---------------------------------------------------------------------------
// Real RabbitMQ: consumer restart, broker connection loss, duplicates, dead-lettering.
// Run with RABBITMQ_TEST_URL (a throwaway broker); skipped otherwise.

const brokerUrl = process.env.RABBITMQ_TEST_URL;

describe("websocket-gateway consumer on RabbitMQ", { skip: !brokerUrl && "set RABBITMQ_TEST_URL to run" }, () => {
  let gw: Live;
  let bus: RabbitMQBus;
  let publisher: RabbitMQBus;
  before(async () => {
    gw = await startGateway();
    bus = new RabbitMQBus(brokerUrl!, { reconnectDelayMs: 300 });
    publisher = new RabbitMQBus(brokerUrl!, { reconnectDelayMs: 300 });
    await bus.connect();
    await publisher.connect();
    await setupEventConsumer(gw.io, bus);
  });
  after(async () => {
    await bus?.close();
    await publisher?.close();
    await gw?.close();
  });

  const waitFor = async (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out");
      await settle(50);
    }
  };

  test("broker → gateway → the app's sockets; a duplicate message is emitted once", async () => {
    const c = await client(gw.url, { token: userToken(UserRole.VENDOR) });
    const ev = appEvent("MERCHANT", 9);
    await publisher.publish(ev as any);
    await publisher.publish(ev as any); // at-least-once: same id delivered twice
    await waitFor(() => c.got.length >= 1);
    await settle(300);
    assert.deepEqual(c.got, [{ type: EventType.APP_CONFIG_CHANGED, payload: { appKey: "MERCHANT", configVersion: 9, eventId: ev.id } }]);
    c.socket.disconnect();
  });

  test("connection lost → the consumer comes back by itself and keeps routing", async () => {
    const c = await client(gw.url, { token: userToken(UserRole.CUSTOMER) });
    // Reset the TCP connection under the consumer (as a network cut would)
    (bus as any).connection.connection.stream.destroy(new Error("read ECONNRESET"));
    await waitFor(() => (bus as any).isConnected === false);
    await waitFor(() => (bus as any).isConnected === true && (bus as any).consuming.size === 1);
    const ev = appEvent("CUSTOMER", 11);
    await publisher.publish(ev as any);
    await waitFor(() => c.got.length >= 1);
    assert.equal(c.got[0].payload.eventId, ev.id);
    c.socket.disconnect();
  });

  test("broker closes every connection (as on a broker restart): consumer and publisher come back", { skip: !process.env.RABBITMQ_TEST_CONTAINER && "set RABBITMQ_TEST_CONTAINER (docker name of the throwaway broker)" }, async () => {
    const { execFileSync } = await import("child_process");
    const c = await client(gw.url, { token: userToken(UserRole.COURIER) });
    execFileSync("docker", ["exec", process.env.RABBITMQ_TEST_CONTAINER!, "rabbitmqctl", "close_all_connections", "p1-07 test"], { stdio: "ignore" });
    await waitFor(() => (bus as any).isConnected === false && (publisher as any).isConnected === false);
    await waitFor(() => (bus as any).isConnected === true && (bus as any).consuming.size === 1 && (publisher as any).isConnected === true);
    const ev = appEvent("FREE_COURIER", 21);
    await publisher.publish(ev as any);
    await waitFor(() => c.got.length >= 1);
    assert.deepEqual(c.got.map((g) => g.payload.appKey), ["FREE_COURIER"]);
    c.socket.disconnect();
  });

  test("a malformed event is dead-lettered (not retried), and routing goes on", async () => {
    const c = await client(gw.url, { token: userToken(UserRole.CUSTOMER) });
    const amqp = await import("amqplib");
    const conn = await amqp.connect(brokerUrl!);
    const ch = await conn.createChannel();
    const dlqBefore = (await ch.checkQueue("websocket-gateway-queue_dlq")).messageCount;
    await publisher.publish(appEvent("NOT_AN_APP") as any);
    const ok = appEvent("CUSTOMER", 12);
    await publisher.publish(ok as any);
    await waitFor(() => c.got.length >= 1);
    let dlqAfter = dlqBefore;
    const end = Date.now() + 5000;
    while (dlqAfter === dlqBefore && Date.now() < end) {
      await settle(100);
      dlqAfter = (await ch.checkQueue("websocket-gateway-queue_dlq")).messageCount;
    }
    assert.equal(dlqAfter, dlqBefore + 1);
    assert.deepEqual(c.got.map((g) => g.payload.appKey), ["CUSTOMER"]);
    await conn.close();
    c.socket.disconnect();
  });
});
