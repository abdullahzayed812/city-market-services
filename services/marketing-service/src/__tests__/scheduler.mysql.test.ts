import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { AddressInfo } from "net";
import * as mysql from "mysql2/promise";
import { AdminPermission, AppExperienceKey, BaseEvent, EventType } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { applySchema, readSchemaStatements, seedAppConfigs } from "../infrastructure/database/schema-tools";
import { AppExperienceAdminRepository } from "../infrastructure/repositories/app-experience-admin.repository";
import { EventOutboxRepository } from "../infrastructure/repositories/event-outbox.repository";
import { IAppExperienceAdminRepository } from "../core/interfaces/app-experience-admin.repository";
import { OutboxEvent } from "../core/entities/app-experience-events.entity";
import { AppExperienceScheduler, AppOutcome } from "../application/services/app-experience-scheduler.service";
import { EVENT_HANDOFF_MS } from "../application/services/app-experience-state";
import { OutboxRelay } from "../application/services/event-relay.service";
import { NoCache, RedisCache } from "../infrastructure/cache/redis-cache";
import { appConfigSnapshotKey } from "../application/services/public-app-config.service";
import { createAuthPermissionVerifier } from "../infrastructure/http/auth-permission.verifier";
import { createApp } from "../app";
import { fakeAuthFetch, makeAdmin, newAuthWorld } from "./helpers/admin-world";

// MEM P1-07 on real MySQL: SKIP LOCKED row locks, two "replicas" (separate pools) racing,
// rollback on a crash, the outbox relay's transaction, and the additive schema change.
// Throwaway database marketing_it_*_sch, dropped afterwards. Run with MARKETING_TEST_DB_HOST
// (/ _PORT / _USER / _PASSWORD); skipped otherwise.
const host = process.env.MARKETING_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
  user: process.env.MARKETING_TEST_DB_USER ?? "root",
  password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
};
const dbName = `marketing_it_${randomUUID().replace(/-/g, "").slice(0, 10)}_sch`;
const SEC = 1000;
const MIN = 60 * SEC;
// Whole seconds (rule instants are stored in seconds), within the TIMESTAMP range
const BASE = Math.floor(Date.now() / 1000) * 1000;

const recordingBus = () => {
  const bus = {
    fail: false,
    published: [] as BaseEvent[],
    publish: async (e: BaseEvent) => {
      if (bus.fail) throw new Error("RabbitMQ unavailable: connect ECONNREFUSED 127.0.0.1:1");
      bus.published.push(e);
    },
  };
  return bus;
};

describe("P1-07 scheduler and outbox on MySQL", { skip: !host && "set MARKETING_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  const pools: Database[] = [];
  /** A separate connection pool: one service replica. Sessions in a non-UTC zone. */
  const replica = () => {
    const db = new Database({ ...dbConfig, database: dbName });
    db.getPool().on("connection", (c: any) => {
      c.query(`SET SESSION time_zone = '+05:30'`);
    });
    pools.push(db);
    return db;
  };
  const rows = async (sql: string, params: unknown[] = []) => (await conn.query<mysql.RowDataPacket[]>(sql, params))[0];
  const insertRule = async (appKey: AppExperienceKey, mode: string, startsAt: number, endsAt: number | null, status = "SCHEDULED", priority = 0) => {
    const id = randomUUID();
    await conn.query(
      `INSERT INTO app_experience_rules (id, app_key, mode, title_ar, title_en, body_ar, body_en, starts_at, ends_at, priority, status, created_by)
       VALUES (?, ?, ?, 'ع', 'T', 'ن', 'B', FROM_UNIXTIME(?), ${endsAt === null ? "NULL" : "FROM_UNIXTIME(?)"}, ?, ?, 'admin-it')`,
      [id, appKey, mode, startsAt / 1000, ...(endsAt === null ? [] : [endsAt / 1000]), priority, status],
    );
    return id;
  };
  const outbox = (where = "1=1", params: unknown[] = []) =>
    rows(`SELECT seq, event_id, event_type, app_key, payload, status, attempts, available_at_ms, created_at_ms, last_error FROM app_experience_event_outbox WHERE ${where} ORDER BY seq`, params);
  const reset = async () => {
    await conn.query(`DELETE FROM app_experience_event_outbox`);
    await conn.query(`DELETE FROM app_experience_effective_state`);
    await conn.query(`DELETE FROM app_experience_rules`);
    await conn.query(`UPDATE app_experience_configs SET emergency_mode = 'NONE', emergency_reason = NULL, config_version = 1`);
  };
  const scheduler = (db: Database, now: { t: number }, bus = recordingBus(), wrap?: (r: IAppExperienceAdminRepository) => IAppExperienceAdminRepository) => {
    const clock = () => now.t;
    const relay = new OutboxRelay({ outbox: new EventOutboxRepository(db), bus, clock });
    const repo = new AppExperienceAdminRepository(db);
    const sched = new AppExperienceScheduler({ repo: wrap ? wrap(repo) : repo, dispatcher: relay, clock });
    return { sched, relay, bus };
  };

  before(async () => {
    conn = await mysql.createConnection(dbConfig);
    // Additive change on a database that already holds P1-03..P1-06 data: apply the old
    // three tables first, add data, then the full schema (as db-init does on `docker compose up`)
    const statements = readSchemaStatements();
    const old = statements.filter((s) => /CREATE TABLE IF NOT EXISTS (app_experience_configs|app_experience_rules|admin_audit_log) /.test(s));
    assert.equal(old.length, 3);
    await applySchema(conn, dbName, old);
    await seedAppConfigs(conn);
    await conn.query(`UPDATE app_experience_configs SET config_version = 7, min_version_android = '2.0.0' WHERE app_key = 'COURIER'`);
    await applySchema(conn, dbName);
    await applySchema(conn, dbName); // and once more: repeatable
    await conn.query(`SET time_zone = '+00:00'`);
  });

  after(async () => {
    for (const db of pools) await db.close().catch(() => {});
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.end();
  });

  test("schema change is additive and repeatable: existing rows untouched, new tables empty", async () => {
    const [cfg] = await rows(`SELECT config_version, min_version_android FROM app_experience_configs WHERE app_key = 'COURIER'`);
    assert.equal(cfg.config_version, 7);
    assert.equal(cfg.min_version_android, "2.0.0");
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_configs`))[0].n, 5);
    for (const t of ["app_experience_effective_state", "app_experience_event_outbox"]) {
      assert.equal((await rows(`SELECT COUNT(*) AS n FROM ${t}`))[0].n, 0, t);
    }
  });

  test("boundaries on real rows: start and end detected once each; nothing written to rules or configs", async () => {
    await reset();
    const id = await insertRule(AppExperienceKey.COURIER, "MAINTENANCE", BASE + 10 * MIN, BASE + 20 * MIN);
    const now = { t: BASE };
    const { sched, bus } = scheduler(replica(), now);
    await sched.runCycle("startup");
    assert.equal(bus.published.length, 5, "first record of each app");
    const before = await rows(`SELECT updated_at, config_version FROM app_experience_configs ORDER BY app_key`);
    const ruleBefore = await rows(`SELECT updated_at, status FROM app_experience_rules`);

    now.t = BASE + 10 * MIN - 1;
    await sched.runCycle("poll");
    now.t = BASE + 10 * MIN;
    await sched.runCycle("boundary");
    await sched.runCycle("poll");
    now.t = BASE + 20 * MIN;
    await sched.runCycle("boundary");

    const courier = bus.published.slice(5).filter((e) => e.type === EventType.APP_CONFIG_CHANGED);
    assert.equal(courier.length, 2);
    assert.deepEqual(courier[0].payload, { appKey: "COURIER", configVersion: 1, trigger: "SCHEDULE" });
    const [st] = await rows(`SELECT * FROM app_experience_effective_state WHERE app_key = 'COURIER'`);
    assert.equal(st.effective_mode, "NORMAL");
    assert.equal(st.changed_by, "SCHEDULER");
    assert.equal(Number(st.changed_at_ms), BASE + 20 * MIN);
    assert.deepEqual(await rows(`SELECT updated_at, config_version FROM app_experience_configs ORDER BY app_key`), before);
    assert.deepEqual(await rows(`SELECT updated_at, status FROM app_experience_rules`), ruleBefore);
    const published = await outbox(`status = 'PUBLISHED'`);
    assert.equal(published.length, 5 + 4);
    void id;
  });

  test("two replicas (separate pools) racing on the same boundary: exactly one announcement per app", async () => {
    await reset();
    for (const k of [AppExperienceKey.CUSTOMER, AppExperienceKey.COURIER, AppExperienceKey.MERCHANT]) {
      await insertRule(k, "MAINTENANCE", BASE + MIN, null);
    }
    const now = { t: BASE };
    const a = scheduler(replica(), now);
    const b = scheduler(replica(), now);
    await a.sched.runCycle("startup");
    now.t = BASE + MIN;
    const locked: AppOutcome[] = [];
    for (let round = 0; round < 20; round++) {
      const res = await Promise.all([a.sched.runCycle("boundary"), b.sched.runCycle("boundary"), a.sched.reconcileApp(AppExperienceKey.CUSTOMER, now.t), b.sched.reconcileApp(AppExperienceKey.CUSTOMER, now.t)]);
      locked.push(...res.slice(0, 2).flatMap((r: any) => r.outcomes.filter((o: AppOutcome) => o.status === "locked")));
    }
    const changed = await outbox(`event_type = 'APP_CONFIG_CHANGED' AND created_at_ms = ?`, [BASE + MIN]);
    assert.deepEqual(changed.map((r) => r.app_key).sort(), ["COURIER", "CUSTOMER", "MERCHANT"]);
    const admin = await outbox(`event_type = 'ADMIN_DATA_CHANGED' AND created_at_ms = ?`, [BASE + MIN]);
    assert.equal(admin.length, 3);
    // Inline publishes depend on which caller won each row lock: runCycle() dispatches what it
    // committed, a bare reconcileApp() only enqueues (production calls it from runCycle only).
    // Whatever was not published inline is still PENDING and goes out through the relay once the
    // handoff window has passed. The invariant: every committed event reaches the broker exactly once.
    const inline = [...a.bus.published, ...b.bus.published].filter((e) => e.timestamp.getTime() === BASE + MIN).map((e) => e.id);
    assert.equal(new Set(inline).size, inline.length, "no event id published twice inline");
    now.t = BASE + MIN + EVENT_HANDOFF_MS;
    await Promise.all([a.relay.runCycle(), b.relay.runCycle()]);
    const all = [...a.bus.published, ...b.bus.published].filter((e) => e.timestamp.getTime() === BASE + MIN).map((e) => e.id);
    assert.equal(new Set(all).size, all.length, "no event id published twice, inline + relay");
    assert.deepEqual(all.sort(), [...changed, ...admin].map((r) => r.event_id).sort(), "exactly the 6 committed events, each once");
    assert.equal((await outbox(`status <> 'PUBLISHED' AND created_at_ms = ?`, [BASE + MIN])).length, 0);
  });

  test("a bare reconcileApp() commits its events for the relay; it does not publish them inline", async () => {
    await reset();
    await insertRule(AppExperienceKey.CUSTOMER, "MAINTENANCE", BASE + MIN, null);
    const now = { t: BASE };
    const { sched, relay, bus } = scheduler(replica(), now);
    await sched.runCycle("startup");
    now.t = BASE + MIN;
    assert.equal((await sched.reconcileApp(AppExperienceKey.CUSTOMER, now.t)).status, "changed");
    assert.equal(bus.published.filter((e) => e.timestamp.getTime() === BASE + MIN).length, 0);
    const pending = await outbox(`status = 'PENDING' AND created_at_ms = ?`, [BASE + MIN]);
    assert.equal(pending.length, 2);
    await relay.runCycle();
    assert.equal(bus.published.filter((e) => e.timestamp.getTime() === BASE + MIN).length, 0, "invisible during the handoff window");
    now.t = BASE + MIN + EVENT_HANDOFF_MS;
    await relay.runCycle();
    assert.deepEqual(bus.published.filter((e) => e.timestamp.getTime() === BASE + MIN).map((e) => e.id).sort(), pending.map((r) => r.event_id).sort());
  });

  test("SKIP LOCKED: an app whose row another transaction holds is skipped at once, not waited for", async () => {
    await reset();
    const holder = await mysql.createConnection({ ...dbConfig, database: dbName });
    try {
      await holder.beginTransaction();
      await holder.query(`SELECT * FROM app_experience_configs WHERE app_key = 'MERCHANT' FOR UPDATE`);
      const now = { t: BASE };
      const { sched } = scheduler(replica(), now);
      const started = Date.now();
      const r = await sched.runCycle("startup");
      assert.ok(Date.now() - started < 2000, "did not wait for the lock");
      assert.equal(r.outcomes.find((o) => o.appKey === AppExperienceKey.MERCHANT)!.status, "locked");
      assert.equal(r.outcomes.filter((o) => o.status === "initialized").length, 4);
      assert.equal(r.nextRunAt, BASE + 1000, "retried after the short delay");
      await holder.rollback();
      const again = await sched.runCycle("retry");
      assert.equal(again.outcomes.find((o) => o.appKey === AppExperienceKey.MERCHANT)!.status, "initialized");
    } finally {
      await holder.end();
    }
  });

  test("a crash inside the reconciliation transaction rolls back the state AND the outbox rows", async () => {
    await reset();
    await insertRule(AppExperienceKey.CUSTOMER, "COMING_SOON", BASE + MIN, null);
    const now = { t: BASE };
    const db = replica();
    const healthy = scheduler(db, now);
    await healthy.sched.runCycle("startup");
    const stateBefore = await rows(`SELECT * FROM app_experience_effective_state ORDER BY app_key`);
    const outboxBefore = (await outbox()).length;

    const crashing = scheduler(db, now, recordingBus(), (real) => ({
      ...real,
      transaction: (fn) =>
        real.transaction((tx) =>
          fn({
            ...tx,
            lockConfig: tx.lockConfig.bind(tx),
            tryLockConfig: tx.tryLockConfig.bind(tx),
            readConfig: tx.readConfig.bind(tx),
            liveRules: tx.liveRules.bind(tx),
            getEffectiveState: tx.getEffectiveState.bind(tx),
            saveEffectiveState: tx.saveEffectiveState.bind(tx),
            enqueueEvents: async (events: readonly OutboxEvent[]) => {
              await tx.enqueueEvents(events);
              throw new Error("process killed mid-transaction");
            },
          } as any),
        ),
    }));
    now.t = BASE + MIN;
    const r = await crashing.sched.runCycle("boundary");
    assert.equal(r.outcomes.find((o) => o.appKey === AppExperienceKey.CUSTOMER)!.status, "error");
    assert.deepEqual(await rows(`SELECT * FROM app_experience_effective_state ORDER BY app_key`), stateBefore);
    assert.equal((await outbox()).length, outboxBefore);

    await healthy.sched.runCycle("retry");
    assert.equal((await outbox(`event_type = 'APP_CONFIG_CHANGED' AND created_at_ms = ?`, [BASE + MIN])).length, 1);
  });

  test("admin writes put their events in the outbox in the SAME transaction (rolled back together)", async () => {
    await reset();
    const db = replica();
    const auth = newAuthWorld();
    const bus = recordingBus();
    bus.fail = true; // broker down: the events must survive in MySQL
    const app = createApp({
      db,
      cache: new NoCache(),
      clock: () => BASE,
      events: bus,
      permissionVerifier: createAuthPermissionVerifier({
        authServiceUrl: "http://auth.test:3001",
        timeoutMs: 2000,
        tokens: { getServiceToken: async () => "svc", invalidate: () => {} },
        fetchImpl: fakeAuthFetch(auth),
      }),
      secondInvalidationDelayMs: 0,
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const emergency = makeAdmin(auth, [AdminPermission.APP_EMERGENCY]);
      const res = await fetch(`${base}/admin/app-experience/DELIVERY_OFFICE/emergency`, {
        method: "POST",
        headers: { authorization: `Bearer ${emergency.token}`, "content-type": "application/json" },
        body: JSON.stringify({ mode: "MAINTENANCE", reason: "Payment provider outage, incident OPS-4711", expectedConfigVersion: 1 }),
      });
      assert.equal(res.status, 200);
      const rowsNow = await outbox(`app_key = 'DELIVERY_OFFICE'`);
      assert.deepEqual(rowsNow.map((r) => [r.event_type, r.status]), [
        ["APP_CONFIG_CHANGED", "PENDING"],
        ["ADMIN_DATA_CHANGED", "PENDING"],
      ]);
      assert.deepEqual(rowsNow[0].payload, { appKey: "DELIVERY_OFFICE", configVersion: 2, trigger: "ADMIN" });
      assert.equal(rowsNow[1].payload.actorUserId, emergency.userId);
      assert.equal(Number(rowsNow[0].available_at_ms), BASE + EVENT_HANDOFF_MS);
      assert.ok(!JSON.stringify(rowsNow).includes("OPS-4711"));
      const [st] = await rows(`SELECT * FROM app_experience_effective_state WHERE app_key = 'DELIVERY_OFFICE'`);
      assert.equal(st.changed_by, "ADMIN");
      assert.equal(st.effective_mode, "MAINTENANCE");
      assert.equal(st.config_version, 2);

      // A rejected write (stale version): nothing in the outbox
      const stale = await fetch(`${base}/admin/app-experience/DELIVERY_OFFICE/emergency`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${emergency.token}`, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Payment provider back, incident OPS-4711", expectedConfigVersion: 1 }),
      });
      assert.equal(stale.status, 409);
      assert.equal((await outbox(`app_key = 'DELIVERY_OFFICE'`)).length, 2);

      // The scheduler doesn't announce what the admin write already did
      const now = { t: BASE };
      const s = scheduler(db, now);
      const r = await s.sched.runCycle("startup");
      assert.equal(r.outcomes.find((o) => o.appKey === AppExperienceKey.DELIVERY_OFFICE)!.status, "unchanged");

      // Broker back: the relay publishes them, same ids
      now.t = BASE + EVENT_HANDOFF_MS;
      await s.relay.runCycle();
      const ids = s.bus.published.filter((e) => (e.payload as any).appKey === "DELIVERY_OFFICE").map((e) => e.id);
      assert.deepEqual(ids, rowsNow.map((r) => r.event_id));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("ETag across a boundary on real MySQL + Redis: old If-None-Match → 200 with the new mode, snapshot kept", { skip: !process.env.MARKETING_TEST_REDIS_URL && "set MARKETING_TEST_REDIS_URL too" }, async () => {
    await reset();
    const db = replica();
    const cache = new RedisCache(process.env.MARKETING_TEST_REDIS_URL!);
    // A key of its own per run: other test files share this Redis
    const now = { t: BASE };
    await insertRule(AppExperienceKey.MERCHANT, "MAINTENANCE", BASE + MIN, BASE + 2 * MIN);
    const app = createApp({ db, cache, clock: () => now.t, secondInvalidationDelayMs: 0 });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      await cache.del(appConfigSnapshotKey(AppExperienceKey.MERCHANT));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/public/app-config/MERCHANT?platform=ios`;
      const get = async (inm?: string) => {
        const res = await fetch(url, { headers: inm ? { "if-none-match": inm } : {} });
        const text = await res.text();
        return { status: res.status, etag: String(res.headers.get("etag")), body: text ? JSON.parse(text).data : null };
      };
      const before = await get();
      assert.equal(before.body.effective.mode, "NORMAL");
      assert.equal((await get(before.etag)).status, 304);
      assert.ok(await cache.getJson(appConfigSnapshotKey(AppExperienceKey.MERCHANT)), "raw snapshot cached in Redis");
      now.t = BASE + MIN;
      const started = await get(before.etag);
      assert.equal(started.status, 200);
      assert.equal(started.body.effective.mode, "MAINTENANCE");
      assert.equal(started.body.configVersion, before.body.configVersion);
      now.t = BASE + 2 * MIN;
      const ended = await get(started.etag);
      assert.equal(ended.status, 200);
      assert.equal(ended.body.effective.mode, "NORMAL");
      assert.equal((await get(ended.etag)).status, 304);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await cache.close();
    }
  });

  test("relay: two replicas drain concurrently, every event reaches the broker exactly once", async () => {
    await reset();
    const values = Array.from({ length: 120 }, (_, i) => [randomUUID(), "APP_CONFIG_CHANGED", "CUSTOMER", JSON.stringify({ appKey: "CUSTOMER", configVersion: i + 1 }), BASE, BASE]);
    await conn.query(`INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms) VALUES ?`, [values]);
    const bus = recordingBus();
    const slow = { publish: async (e: BaseEvent) => (await new Promise((r) => setTimeout(r, 2)), bus.publish(e)) };
    const a = new OutboxRelay({ outbox: new EventOutboxRepository(replica()), bus: slow, clock: () => BASE, batchSize: 10 });
    const b = new OutboxRelay({ outbox: new EventOutboxRepository(replica()), bus: slow, clock: () => BASE, batchSize: 10 });
    await Promise.all([a.runCycle(), b.runCycle(), a.runCycle(), b.runCycle()]);
    while ((await outbox(`status = 'PENDING'`)).length > 0) await Promise.all([a.runCycle(), b.runCycle()]);
    const ids = bus.published.map((e) => e.id);
    assert.equal(ids.length, 120);
    assert.equal(new Set(ids).size, 120);
  });

  test("relay: broker down → attempts, backoff and error recorded, nothing marked; recovery publishes", async () => {
    await reset();
    await conn.query(`INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms) VALUES (?, 'APP_CONFIG_CHANGED', 'MERCHANT', '{"appKey":"MERCHANT","configVersion":1}', ?, ?)`, [randomUUID(), BASE, BASE]);
    const bus = recordingBus();
    bus.fail = true;
    const now = { t: BASE };
    const relay = new OutboxRelay({ outbox: new EventOutboxRepository(replica()), bus, clock: () => now.t });
    await relay.runCycle();
    let [row] = await outbox();
    assert.equal(row.status, "PENDING");
    assert.equal(row.attempts, 1);
    assert.equal(Number(row.available_at_ms), BASE + 1000);
    assert.match(row.last_error, /RabbitMQ unavailable/);
    bus.fail = false;
    now.t = BASE + 1000;
    await relay.runCycle();
    [row] = await outbox();
    assert.equal(row.status, "PUBLISHED");
    assert.equal(bus.published.length, 1);
  });

  test("relay crash before its commit: the rows stay PENDING and go out later with the same ids", async () => {
    await reset();
    const id = randomUUID();
    await conn.query(`INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms) VALUES (?, 'APP_CONFIG_CHANGED', 'COURIER', '{"appKey":"COURIER","configVersion":1}', ?, ?)`, [id, BASE, BASE]);
    const repo = new EventOutboxRepository(replica());
    // The broker confirmed, then the process died before the commit
    await assert.rejects(repo.processDue(10, BASE, async () => Promise.reject(new Error("killed"))));
    assert.equal((await outbox())[0].status, "PENDING");
    const bus = recordingBus();
    await new OutboxRelay({ outbox: repo, bus, clock: () => BASE }).runCycle();
    assert.deepEqual(bus.published.map((e) => e.id), [id]);
  });

  test("a relay holding rows never blocks a writer's outbox insert (READ COMMITTED, record locks only)", async () => {
    await reset();
    await conn.query(`INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms) VALUES (?, 'APP_CONFIG_CHANGED', 'COURIER', '{"appKey":"COURIER","configVersion":1}', ?, ?)`, [randomUUID(), BASE, BASE]);
    const repo = new EventOutboxRepository(replica());
    let insertMs = -1;
    await repo.processDue(10, BASE, async (taken) => {
      const t = Date.now();
      const writer = new AppExperienceAdminRepository(replica());
      await writer.transaction((tx) =>
        tx.enqueueEvents([{ eventId: randomUUID(), type: EventType.APP_CONFIG_CHANGED, appKey: AppExperienceKey.COURIER, payload: { appKey: "COURIER", configVersion: 2 }, createdAt: BASE, availableAt: BASE }]),
      );
      insertMs = Date.now() - t;
      return taken.map((r) => ({ seq: r.seq, result: "published" as const }));
    });
    assert.ok(insertMs >= 0 && insertMs < 1000, `insert waited ${insertMs} ms`);
    assert.deepEqual((await outbox()).map((r) => r.status), ["PUBLISHED", "PENDING"]);
  });

  test("retention purge: only PUBLISHED / FAILED rows older than the cut-off", async () => {
    await reset();
    const old = BASE - 8 * 24 * 60 * MIN;
    for (const [status, created] of [["PUBLISHED", old], ["FAILED", old], ["PENDING", old], ["PUBLISHED", BASE]] as const) {
      await conn.query(`INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, status, available_at_ms, created_at_ms) VALUES (?, 'APP_CONFIG_CHANGED', 'COURIER', '{}', ?, ?, ?)`, [
        randomUUID(),
        status,
        BASE + 60 * MIN,
        created,
      ]);
    }
    const n = await new EventOutboxRepository(replica()).purge(BASE - 7 * 24 * 60 * MIN, 1000);
    assert.equal(n, 2);
    assert.deepEqual((await outbox()).map((r) => r.status).sort(), ["PENDING", "PUBLISHED"]);
  });
});
