import "./helpers/env";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import * as net from "net";
import { NoCache, RedisCache } from "../infrastructure/cache/redis-cache";
import { createApp } from "../app";
import { startApp } from "./helpers/http";
import { fakeDb } from "./helpers/fakes";

// A port with nothing listening, so the real ioredis client fails to connect
const closedPort = async (): Promise<number> => {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
};

describe("RedisCache with Redis down (real ioredis client, nothing listening)", async () => {
  const cache = new RedisCache(`redis://127.0.0.1:${await closedPort()}`, { retryStrategy: () => 200 });
  after(() => cache.close());

  test("reads are misses, writes report false, nothing throws", async () => {
    assert.equal(await cache.getJson("k"), null);
    assert.equal(await cache.setJson("k", { a: 1 }, 30), false);
    assert.equal(await cache.del("k"), false);
  });

  test("readThrough falls back to the database loader on every call", async () => {
    let loads = 0;
    const loader = async () => ({ appKey: "CUSTOMER", loadedFrom: "db", n: ++loads });
    const a = await cache.readThrough("appcfg:CUSTOMER", 30, loader);
    const b = await cache.readThrough("appcfg:CUSTOMER", 30, loader);
    assert.deepEqual(a, { appKey: "CUSTOMER", loadedFrom: "db", n: 1 });
    assert.equal(b.n, 2);
  });

  test("calls fail fast instead of queueing until Redis returns", async () => {
    const started = Date.now();
    await cache.readThrough("x", 30, async () => 1);
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  });

  test("a database error still propagates (only Redis failures are absorbed)", async () => {
    await assert.rejects(
      cache.readThrough("x", 30, async () => {
        throw new Error("db down");
      }),
      /db down/,
    );
  });

  test("ping rejects, so readiness reports Redis down", async () => {
    await assert.rejects(cache.ping());
  });

  test("the service stays ready (200 degraded) with the database up", async () => {
    const http = await startApp(createApp({ db: fakeDb("up"), cache, healthCheckTimeoutMs: 500 }));
    try {
      const r = await http.get("/health/ready");
      assert.equal(r.status, 200);
      assert.equal(r.body.status, "degraded");
      assert.equal(r.body.checks.redis.status, "down");
    } finally {
      await http.close();
    }
  });
});

describe("NoCache (REDIS_ENABLED=false)", () => {
  test("always loads from the database and stores nothing", async () => {
    const cache = new NoCache();
    let loads = 0;
    await cache.readThrough("k", 30, async () => ++loads);
    await cache.readThrough("k", 30, async () => ++loads);
    assert.equal(loads, 2);
    assert.equal(await cache.setJson("k", 1, 30), false);
    assert.equal(cache.enabled, false);
    await cache.ping();
  });
});

// Real Redis, when available: MARKETING_TEST_REDIS_URL=redis://127.0.0.1:6379
const redisUrl = process.env.MARKETING_TEST_REDIS_URL;
describe("RedisCache with Redis up", { skip: !redisUrl && "set MARKETING_TEST_REDIS_URL to run" }, () => {
  test("caches the loader result and serves it until deleted", async () => {
    const cache = new RedisCache(redisUrl!);
    const key = `test:${Date.now()}:${Math.random()}`;
    try {
      // Commands fail fast until the connection is ready (no offline queue), so wait for it
      for (let i = 0; ; i++) {
        try {
          await cache.ping();
          break;
        } catch (err) {
          if (i >= 40) throw err;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      let loads = 0;
      const loader = async () => ({ n: ++loads });
      assert.deepEqual(await cache.readThrough(key, 30, loader), { n: 1 });
      assert.deepEqual(await cache.readThrough(key, 30, loader), { n: 1 });
      assert.equal(await cache.del(key), true);
      assert.deepEqual(await cache.readThrough(key, 30, loader), { n: 2 });
      await cache.del(key);
    } finally {
      await cache.close();
    }
  });
});

// The version fence on real Redis (Lua scripts): MARKETING_TEST_REDIS_URL
describe("RedisCache version fence (real Redis)", { skip: !redisUrl && "set MARKETING_TEST_REDIS_URL to run" }, () => {
  const ready = async (cache: RedisCache) => {
    for (let i = 0; ; i++) {
      try {
        await cache.ping();
        return;
      } catch (err) {
        if (i >= 40) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  };

  test("setVersioned stores until a newer version is fenced; older values are refused afterwards", async () => {
    const cache = new RedisCache(redisUrl!);
    const raw = new (require("ioredis"))(redisUrl!);
    const key = `test:fence:${Date.now()}:${Math.random()}`;
    const other = `${key}:other-app`;
    try {
      await ready(cache);
      // No fence yet: any version is stored
      assert.equal(await cache.setVersioned(key, { v: 4 }, 30, 4), true);
      assert.deepEqual(await cache.getJson(key), { v: 4 });
      assert.equal(await cache.setVersioned(other, { v: 1 }, 30, 1), true);

      // A write committed version 5: fence + delete in one step
      assert.equal(await cache.fenceAndDelete(key, 5, 3600), true);
      assert.equal(await cache.getJson(key), null);
      assert.equal(await raw.get(`mem:${key}:fence`), "5");
      const ttl = await raw.ttl(`mem:${key}:fence`);
      assert.ok(ttl > 3500 && ttl <= 3600, `fence ttl ${ttl}`);

      // A delayed reader with version 4 rows can't store them; 5 and newer can
      assert.equal(await cache.setVersioned(key, { v: 4 }, 30, 4), false);
      assert.equal(await cache.getJson(key), null);
      assert.equal(await cache.setVersioned(key, { v: 5 }, 30, 5), true);
      assert.equal(await cache.setVersioned(key, { v: 4 }, 30, 4), false, "an older value never replaces a newer one");
      assert.deepEqual(await cache.getJson(key), { v: 5 });
      const snapTtl = await raw.ttl(`mem:${key}`);
      assert.ok(snapTtl > 0 && snapTtl <= 30, "the 30 s snapshot TTL is kept");

      // The fence never moves down; its lifetime is renewed
      await raw.expire(`mem:${key}:fence`, 100);
      assert.equal(await cache.fenceAndDelete(key, 3, 3600), true);
      assert.equal(await raw.get(`mem:${key}:fence`), "5");
      assert.ok((await raw.ttl(`mem:${key}:fence`)) > 3500);

      // Other keys are untouched by this key's fence
      assert.deepEqual(await cache.getJson(other), { v: 1 });
      assert.equal(await raw.get(`mem:${other}:fence`), null);
    } finally {
      await raw.del(`mem:${key}`, `mem:${key}:fence`, `mem:${other}`);
      raw.disconnect();
      await cache.close();
    }
  });
});

describe("RedisCache version fence with Redis down", async () => {
  const cache = new RedisCache(`redis://127.0.0.1:${await closedPort()}`, { retryStrategy: () => 200 });
  after(() => cache.close());

  test("setVersioned and fenceAndDelete report false and never throw", async () => {
    assert.equal(await cache.setVersioned("k", { a: 1 }, 30, 1), false);
    assert.equal(await cache.fenceAndDelete("k", 2, 3600), false);
  });

  test("NoCache: both are no-ops", async () => {
    const none = new NoCache();
    assert.equal(await none.setVersioned(), false);
    assert.equal(await none.fenceAndDelete(), false);
  });
});
