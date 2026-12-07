import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../app";
import { startApp, userToken } from "./helpers/http";
import { fakeCache, fakeDb } from "./helpers/fakes";

const run = async (db: ReturnType<typeof fakeDb>, cache: ReturnType<typeof fakeCache>, fn: (http: Awaited<ReturnType<typeof startApp>>) => Promise<void>) => {
  const http = await startApp(createApp({ db, cache, healthCheckTimeoutMs: 200 }));
  try {
    await fn(http);
  } finally {
    await http.close();
  }
};

describe("liveness", () => {
  test("200 while the process runs, even with the database and Redis down", () =>
    run(fakeDb("down"), fakeCache("down"), async ({ get }) => {
      const r = await get("/health/live");
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { status: "alive", service: "marketing-service" });
    }));

  test("checks no dependency", async () => {
    const db = fakeDb("up");
    await run(db, fakeCache("up"), async ({ get }) => {
      await get("/health/live");
      assert.equal(db.queries, 0);
    });
  });
});

describe("readiness", () => {
  for (const path of ["/health/ready", "/health"]) {
    test(`${path}: database and Redis up → 200 ready`, () =>
      run(fakeDb("up"), fakeCache("up"), async ({ get }) => {
        const r = await get(path);
        assert.equal(r.status, 200);
        assert.equal(r.body.status, "ready");
        assert.equal(r.body.service, "marketing-service");
        assert.equal(r.body.checks.database.status, "up");
        assert.equal(r.body.checks.database.required, true);
        assert.equal(r.body.checks.redis.status, "up");
        assert.equal(r.body.checks.redis.required, false);
        assert.equal(typeof r.body.checks.database.latencyMs, "number");
      }));

    test(`${path}: Redis down alone → 200 degraded (still ready to serve)`, () =>
      run(fakeDb("up"), fakeCache("down"), async ({ get }) => {
        const r = await get(path);
        assert.equal(r.status, 200);
        assert.equal(r.body.status, "degraded");
        assert.equal(r.body.checks.database.status, "up");
        assert.equal(r.body.checks.redis.status, "down");
        assert.equal(r.body.checks.redis.latencyMs, null);
      }));

    test(`${path}: database down → 503 unavailable`, () =>
      run(fakeDb("down"), fakeCache("up"), async ({ get }) => {
        const r = await get(path);
        assert.equal(r.status, 503);
        assert.equal(r.body.status, "unavailable");
        assert.equal(r.body.checks.database.status, "down");
        assert.equal(r.body.checks.redis.status, "up");
      }));
  }

  test("database and Redis both down → 503 unavailable", () =>
    run(fakeDb("down"), fakeCache("down"), async ({ get }) => {
      const r = await get("/health/ready");
      assert.equal(r.status, 503);
      assert.equal(r.body.status, "unavailable");
    }));

  test("a database that hangs is reported down after the timeout", () =>
    run(fakeDb("hang"), fakeCache("up"), async ({ get }) => {
      const started = Date.now();
      const r = await get("/health/ready");
      assert.equal(r.status, 503);
      assert.equal(r.body.checks.database.status, "down");
      assert.ok(Date.now() - started < 2000);
    }));

  test("REDIS_ENABLED=false → redis 'disabled', service ready (not degraded)", () =>
    run(fakeDb("up"), fakeCache("disabled"), async ({ get }) => {
      const r = await get("/health/ready");
      assert.equal(r.status, 200);
      assert.equal(r.body.status, "ready");
      assert.equal(r.body.checks.redis.status, "disabled");
    }));

  test("error details are never exposed in the response", () =>
    run(fakeDb("down"), fakeCache("down"), async ({ get }) => {
      const r = await get("/health/ready");
      const text = JSON.stringify(r.body);
      assert.doesNotMatch(text, /ECONNREFUSED|secret-host-detail|Connection is closed/);
    }));

  test("health routes need no token", () =>
    run(fakeDb("up"), fakeCache("up"), async ({ get }) => {
      for (const path of ["/health", "/health/live", "/health/ready"]) assert.notEqual((await get(path)).status, 401);
    }));
});

describe("middleware chain", () => {
  test("correlation id is generated, or propagated when given", () =>
    run(fakeDb("up"), fakeCache("up"), async ({ get }) => {
      const generated = await get("/health/live");
      assert.match(generated.headers.get("x-correlation-id") ?? "", /^[0-9a-f-]{36}$/);
      const given = await get("/health/live", { "x-correlation-id": "corr-123" });
      assert.equal(given.headers.get("x-correlation-id"), "corr-123");
    }));

  test("any other path requires a token (401), then is unknown (404)", () =>
    run(fakeDb("up"), fakeCache("up"), async ({ get }) => {
      const anon = await get("/admin/not-an-endpoint");
      assert.equal(anon.status, 401);
      assert.equal(anon.body.success, false);
      const authed = await get("/admin/not-an-endpoint", { authorization: `Bearer ${userToken("ADMIN")}` });
      assert.equal(authed.status, 404);
      assert.equal(authed.body.message, "route_not_found");
    }));

  test("business endpoints: public app config (P1-05) and the permission-gated App Experience admin API (P1-06)", () =>
    run(fakeDb("down"), fakeCache("up"), async ({ get }) => {
      const admin = { authorization: `Bearer ${userToken("ADMIN")}` };
      // Routed (the database is down here, so it answers 503 rather than 404)
      assert.equal((await get("/public/app-config/CUSTOMER")).status, 503);
      assert.equal((await get("/admin/audit", admin)).status, 404);
      // Routed, and refused before any database access: this ADMIN token has no perms claim
      const r = await get("/admin/app-experience", admin);
      assert.equal(r.status, 401);
      assert.equal(r.body.message, "invalid_permission_claim");
    }));
});
