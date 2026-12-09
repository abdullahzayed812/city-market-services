import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey, ClientPlatform } from "../../../enums/app-experience.enum.js";
import { AppExperienceController, appConfigDismissedStorageKey, appConfigStorageKey } from "../client-controller.js";
import { attachAppExperienceToAxios, isAppUnavailableError } from "../client-axios.js";
import { createCacheRecord, parsePublicAppConfig, serializeCacheRecord } from "../client-config.js";
import { FakeEnv, HOUR, MIN, SEC, T0, announcement, body, data, pending } from "./client-fixtures.js";

const C = AppExperienceKey.CUSTOMER;
const ok = (d: any, etag = '"e1"') => () => ({ status: 200, body: body(d), etag });

const make = (env: FakeEnv, over: Partial<ConstructorParameters<typeof AppExperienceController>[0]> = {}) =>
  new AppExperienceController({ appKey: C, platform: ClientPlatform.ANDROID, version: "1.0.0", ...env.options(), ...over });

const seedCache = (env: FakeEnv, d: any, fetchedAt = T0, key = C) => {
  const r = createCacheRecord(parsePublicAppConfig(d)!, { deviceNow: fetchedAt, etag: '"cached"' });
  env.store.set(appConfigStorageKey("citymarket", key), serializeCacheRecord(r));
};

describe("startup", () => {
  test("first answer before the timeout: ready as soon as it arrives, one request", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ mode: "MAINTENANCE" })));
    const c = make(env);
    const ready = c.start();
    await env.flush();
    await ready;
    assert.equal(c.getSnapshot().ready, true);
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].reason, "startup");
    assert.equal(env.calls[0].version, "1.0.0");
  });

  test("hanging request: ready after exactly 2 s with NORMAL, fetch continues in background", async () => {
    const env = new FakeEnv();
    const p = pending();
    env.respond(() => p.promise);
    const c = make(env);
    let readyAt = -1;
    void c.start().then(() => (readyAt = env.now));
    await env.advance(1999);
    assert.equal(c.getSnapshot().ready, false);
    await env.advance(1);
    assert.equal(readyAt, T0 + 2 * SEC);
    assert.equal(c.getSnapshot().view.blocking, false);
    p.release({ status: 200, body: body(data({ mode: "COMING_SOON" })), etag: '"x"' });
    await env.flush();
    assert.equal(c.getSnapshot().view.gate, "COMING_SOON", "late answer applied");
    assert.equal(env.calls.length, 1);
  });

  test("hanging request with a valid cached block: the cached block is honoured at startup", async () => {
    const env = new FakeEnv();
    seedCache(env, data({ mode: "MAINTENANCE", endsAt: T0 + HOUR }), T0 - MIN);
    env.respond(() => pending().promise);
    const c = make(env);
    void c.start();
    await env.advance(2 * SEC);
    assert.equal(c.getSnapshot().ready, true);
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
    assert.equal(env.calls[0].etag, '"cached"', "conditional request with the cached ETag");
  });

  test("network failure and no cache → NORMAL (fail open), ready immediately", async () => {
    const env = new FakeEnv();
    env.respond(() => Promise.reject(new Error("offline")));
    const c = make(env);
    await Promise.race([c.start(), env.advance(10)]);
    await env.flush();
    assert.equal(c.getSnapshot().ready, true);
    assert.equal(c.getSnapshot().view.blocking, false);
    assert.equal(c.getSnapshot().lastError, "network");
  });

  test("failure with a valid cache keeps it; an expired cached block is never shown", async () => {
    const env = new FakeEnv();
    seedCache(env, data({ mode: "MAINTENANCE", endsAt: T0 + HOUR }), T0 - MIN);
    env.respond(() => ({ status: 503, body: { success: false, message: "app_config_unavailable" }, retryAfter: "30" }));
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
    const env2 = new FakeEnv();
    seedCache(env2, data({ mode: "MAINTENANCE", endsAt: T0 - SEC }), T0 - HOUR);
    env2.respond(() => ({ status: 0 }));
    const c2 = make(env2);
    void c2.start();
    await env2.flush();
    assert.equal(c2.getSnapshot().view.blocking, false);
  });

  test("corrupt cache is discarded and removed from storage", async () => {
    const env = new FakeEnv();
    env.store.set(appConfigStorageKey("citymarket", C), "{corrupt");
    env.respond(() => ({ status: 0 }));
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.blocking, false);
    assert.equal(env.store.has(appConfigStorageKey("citymarket", C)), false);
    assert.equal(env.calls[0].etag, null);
  });

  test("invalid 200 body counts as a failure (unknown mode)", async () => {
    const env = new FakeEnv();
    const d = data();
    d.effective.mode = "PARTY";
    env.respond(() => ({ status: 200, body: body(d) }));
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().lastError, "invalid_response");
    assert.equal(c.getSnapshot().view.blocking, false);
  });

  test("start() is idempotent (StrictMode double effects): one request", async () => {
    const env = new FakeEnv();
    env.respond(ok(data()));
    const c = make(env);
    void c.start();
    void c.start();
    await env.flush();
    assert.equal(env.calls.length, 1);
  });

  test("success is persisted; a new controller starts from it", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ mode: "COMING_SOON" })));
    const c = make(env);
    void c.start();
    await env.flush();
    c.stop();
    env.responders = [];
    env.fallback = () => pending().promise;
    const c2 = make(env);
    void c2.start();
    await env.flush();
    assert.equal(c2.getSnapshot().view.gate, "COMING_SOON");
  });
});

describe("refresh triggers", () => {
  test("every 5 minutes while active (±10% jitter, deterministic here)", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(env.calls.length, 1);
    await env.advance(5 * MIN - SEC);
    assert.equal(env.calls.length, 1);
    await env.advance(SEC);
    assert.equal(env.calls.length, 2);
    assert.equal(env.calls[1].reason, "timer");
    await env.advance(5 * MIN);
    assert.equal(env.calls.length, 3);
  });

  test("background: no polling; foreground: exactly one refresh per resume", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    c.setActive(false);
    await env.advance(30 * MIN);
    assert.equal(env.calls.length, 1);
    c.setActive(true);
    c.setActive(true);
    await env.flush();
    assert.equal(env.calls.length, 2);
    assert.equal(env.calls[1].reason, "foreground");
  });

  test("304 renews the cache (no body needed); ETag sent", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ mode: "MAINTENANCE", endsAt: T0 + HOUR }), '"v1"'), () => ({ status: 304 }));
    const c = make(env);
    void c.start();
    await env.flush();
    c.setActive(false);
    c.setActive(true);
    await env.flush();
    assert.equal(env.calls[1].etag, '"v1"');
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
    assert.equal(c.getSnapshot().lastError, null);
  });

  test("failure backoff: 15 s, 30 s, 60 s … no storm; Retry-After honoured", async () => {
    const env = new FakeEnv();
    env.fallback = () => ({ status: 0 });
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(15 * SEC);
    assert.equal(env.calls.length, 2);
    await env.advance(30 * SEC);
    assert.equal(env.calls.length, 3);
    await env.advance(59 * SEC);
    assert.equal(env.calls.length, 3);
    await env.advance(SEC);
    assert.equal(env.calls.length, 4);
    const env2 = new FakeEnv();
    env2.fallback = () => ({ status: 429, body: { success: false, message: "too_many_requests" }, retryAfter: "120" });
    const c2 = make(env2);
    void c2.start();
    await env2.flush();
    await env2.advance(119 * SEC);
    assert.equal(env2.calls.length, 1);
    await env2.advance(SEC);
    assert.equal(env2.calls.length, 2);
  });

  test("request timeout (10 s) is a failure, not a hang", async () => {
    const env = new FakeEnv();
    env.respond(() => pending().promise);
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.advance(10 * SEC);
    assert.equal(c.getSnapshot().lastError, "timeout");
    await env.advance(15 * SEC);
    assert.equal(env.calls.length, 2);
    assert.equal(c.getSnapshot().lastError, null);
  });
});

describe("expiry and scheduled transitions while the app stays open (no socket)", () => {
  test("a cached block disappears at endsAt even when every request fails", async () => {
    const env = new FakeEnv();
    seedCache(env, data({ mode: "MAINTENANCE", endsAt: T0 + 90 * SEC, maxStaleSeconds: 86_400 }), T0);
    env.fallback = () => ({ status: 0 });
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.blocking, true);
    await env.advance(90 * SEC - 1);
    assert.equal(c.getSnapshot().view.blocking, true);
    await env.advance(1);
    assert.equal(c.getSnapshot().view.blocking, false, "dropped at the exact instant, no request needed");
  });

  test("NORMAL → MAINTENANCE at nextTransitionAt: fetched 1 s after, applied without socket or worker", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ mode: "NORMAL", nextTransitionAt: T0 + 3 * MIN })));
    env.fallback = ok(data({ mode: "MAINTENANCE", serverTime: T0 + 3 * MIN + SEC, endsAt: T0 + HOUR }));
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(3 * MIN);
    assert.equal(c.getSnapshot().view.blocking, false);
    await env.advance(SEC);
    assert.equal(env.calls.length, 2);
    assert.equal(env.calls[1].reason, "transition");
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
  });

  test("MAINTENANCE → NORMAL at its end, offline: unblocked at the boundary", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ mode: "MAINTENANCE", endsAt: T0 + 2 * MIN, nextTransitionAt: T0 + 2 * MIN })));
    env.fallback = () => ({ status: 0 });
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(2 * MIN);
    assert.equal(c.getSnapshot().view.blocking, false);
  });

  test("announcement appears and disappears at its window edges", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ announcement: announcement({ startsAt: new Date(T0 + 30 * SEC).toISOString(), endsAt: new Date(T0 + 50 * SEC).toISOString() }) })));
    env.fallback = () => pending().promise;
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.announcement, null);
    await env.advance(30 * SEC);
    assert.equal(c.getSnapshot().view.announcement?.ruleId, "ann-1");
    await env.advance(20 * SEC);
    assert.equal(c.getSnapshot().view.announcement, null);
  });
});

describe("socket events", () => {
  const ev = (eventId: string, appKey = "CUSTOMER") => ({ appKey, configVersion: 3, eventId });

  test("correct key → one refresh; duplicate eventId → ignored; other key → ignored", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.handleSocketEvent(ev("e1")), true);
    await env.flush();
    assert.equal(env.calls.length, 2);
    assert.equal(env.calls[1].reason, "socket");
    assert.equal(c.handleSocketEvent(ev("e1")), false);
    assert.equal(c.handleSocketEvent(ev("e9", "MERCHANT")), false);
    assert.equal(c.handleSocketEvent({ bogus: true }), false);
    await env.flush();
    assert.equal(env.calls.length, 2);
  });

  test("events during a request: single flight, exactly one follow-up", async () => {
    const env = new FakeEnv();
    const p = pending();
    env.respond(ok(data()), () => p.promise);
    env.fallback = ok(data({ mode: "MAINTENANCE" }));
    const c = make(env);
    void c.start();
    await env.flush();
    c.handleSocketEvent(ev("a"));
    await env.flush();
    c.handleSocketEvent(ev("b"));
    c.handleSocketEvent(ev("c"));
    await env.flush();
    assert.equal(env.calls.length, 2, "no concurrent request");
    p.release({ status: 200, body: body(data()), etag: '"z"' });
    await env.flush();
    assert.equal(env.calls.length, 3, "one follow-up for b and c together");
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
  });

  test("socket loss does not disable polling", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(10 * MIN);
    assert.equal(env.calls.length, 3);
  });
});

describe("503 app_unavailable", () => {
  test("triggers a throttled refresh; other 503s don't", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data({ mode: "MAINTENANCE" }));
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(10 * SEC);
    assert.equal(c.handleApiResponse(503, { success: false, message: "app_config_unavailable" }), false);
    assert.equal(c.handleApiResponse(502, { message: "app_unavailable" }), false);
    assert.equal(c.handleApiResponse(503, { success: false, message: "app_unavailable" }), true);
    await env.flush();
    assert.equal(env.calls.length, 2);
    for (let i = 0; i < 20; i++) c.handleApiResponse(503, { success: false, message: "app_unavailable" });
    await env.flush();
    assert.equal(env.calls.length, 2, "burst within 5 s → no extra request");
    await env.advance(5 * SEC);
    c.handleApiResponse(503, { success: false, message: "app_unavailable" });
    await env.flush();
    assert.equal(env.calls.length, 3);
  });

  test("axios integration: headers on requests, localized message, other errors untouched", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env, { appKey: AppExperienceKey.COURIER, version: "2.1.0" });
    let reqFn: (cfg: any) => any = (x) => x;
    let errFn: (e: any) => any = (e) => e;
    const axiosLike = {
      interceptors: {
        request: { use: (f: any) => ((reqFn = f), 0) },
        response: { use: (_f: any, r: any) => ((errFn = r), 0) },
      },
    };
    let lang = "ar";
    attachAppExperienceToAxios(axiosLike, c, { getLanguage: () => lang });
    const cfg = reqFn({ headers: {} });
    assert.deepEqual(cfg.headers, { "X-App-Key": "COURIER", "X-Platform": "android", "X-App-Version": "2.1.0" });
    const setCalls: string[] = [];
    reqFn({ headers: { set: (k: string) => setCalls.push(k) } });
    assert.deepEqual(setCalls, ["X-App-Key", "X-Platform", "X-App-Version"]);
    c.setAppKey(AppExperienceKey.FREE_COURIER);
    assert.equal(reqFn({ headers: {} }).headers["X-App-Key"], "FREE_COURIER", "current key");

    const e1: any = { response: { status: 503, data: { success: false, message: "app_unavailable" } } };
    await assert.rejects(errFn(e1));
    assert.equal(e1.appUnavailable, true);
    assert.equal(e1.response.data.code, "app_unavailable");
    assert.match(e1.response.data.message, /متوقفة/);
    assert.equal(isAppUnavailableError(e1), true);
    lang = "en";
    const e2: any = { response: { status: 503, data: { success: false, message: "app_unavailable" } } };
    await assert.rejects(errFn(e2));
    assert.match(e2.response.data.message, /paused/);
    const e3: any = { response: { status: 503, data: { success: false, message: "service_unavailable" } } };
    await assert.rejects(errFn(e3));
    assert.equal(e3.response.data.message, "service_unavailable");
    assert.equal(isAppUnavailableError(e3), false);
    const e4: any = new Error("Network Error");
    await assert.rejects(errFn(e4));
    assert.equal(e4.appUnavailable, undefined);
  });
});

describe("app key switching (Courier COURIER ↔ FREE_COURIER)", () => {
  test("caches are isolated per key; switching fetches the new key and drops the old view", async () => {
    const env = new FakeEnv();
    seedCache(env, data({ appKey: "FREE_COURIER", mode: "MAINTENANCE" }), T0, AppExperienceKey.FREE_COURIER);
    env.respond(ok(data({ appKey: "COURIER", mode: "NORMAL" })));
    const p = pending();
    env.respond(() => p.promise);
    const c = make(env, { appKey: AppExperienceKey.COURIER });
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.blocking, false);
    c.setAppKey(AppExperienceKey.FREE_COURIER);
    await env.flush();
    assert.equal(c.getSnapshot().appKey, "FREE_COURIER");
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE", "FREE_COURIER's own cache");
    assert.equal(env.calls[1].appKey, "FREE_COURIER");
    assert.equal(env.calls[1].reason, "key_change");
    // Back to COURIER before the FREE_COURIER answer: that late answer must not leak
    env.fallback = () => pending().promise;
    c.setAppKey(AppExperienceKey.COURIER);
    await env.flush();
    p.release({ status: 200, body: body(data({ appKey: "FREE_COURIER", mode: "COMING_SOON" })) });
    await env.flush();
    assert.equal(c.getSnapshot().appKey, "COURIER");
    assert.equal(c.getSnapshot().view.blocking, false);
  });

  test("an answer for the wrong key is rejected", async () => {
    const env = new FakeEnv();
    env.respond(ok(data({ appKey: "FREE_COURIER", mode: "MAINTENANCE" })));
    const c = make(env, { appKey: AppExperienceKey.COURIER });
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.blocking, false);
    assert.equal(c.getSnapshot().lastError, "invalid_response");
  });

  test("socket events: each key's event only acts for the current key", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data({ appKey: "COURIER" }));
    const c = make(env, { appKey: AppExperienceKey.COURIER });
    void c.start();
    await env.flush();
    assert.equal(c.handleSocketEvent({ appKey: "FREE_COURIER", configVersion: 2, eventId: "f1" }), false);
    assert.equal(c.handleSocketEvent({ appKey: "COURIER", configVersion: 2, eventId: "c1" }), true);
  });
});

describe("announcement dismissal", () => {
  test("persists per ruleId per key, survives restart, new rule shows again", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data({ announcement: announcement() }));
    const c = make(env);
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.announcement?.ruleId, "ann-1");
    c.dismissAnnouncement("ann-1");
    await env.flush();
    assert.equal(c.getSnapshot().view.announcement, null);
    assert.equal(env.store.get(appConfigDismissedStorageKey("citymarket", C)), JSON.stringify(["ann-1"]));
    c.stop();
    const c2 = make(env);
    void c2.start();
    await env.flush();
    assert.equal(c2.getSnapshot().view.announcement, null);
    env.fallback = ok(data({ announcement: announcement({ ruleId: "ann-2" }) }));
    await env.advance(2 * SEC);
    await c2.retry();
    await env.flush();
    assert.equal(c2.getSnapshot().view.announcement?.ruleId, "ann-2");
  });
});

describe("store behaviour", () => {
  test("listeners fire only on visible changes (no render on identical answers)", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    const before = c.getSnapshot().view;
    let n = 0;
    c.subscribe(() => n++);
    await env.advance(5 * MIN);
    assert.equal(c.getSnapshot().view, before, "same view object for an identical answer");
    assert.ok(n <= 2, `only fetching on/off, got ${n}`);
  });

  test("storage failures don't break the controller", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data({ mode: "MAINTENANCE" }));
    const c = make(env, {
      storage: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => Promise.reject(new Error("quota")),
        removeItem: () => undefined,
      },
    });
    void c.start();
    await env.flush();
    assert.equal(c.getSnapshot().view.gate, "MAINTENANCE");
  });

  test("retry button: throttled to 1 per second", async () => {
    const env = new FakeEnv();
    env.fallback = ok(data());
    const c = make(env);
    void c.start();
    await env.flush();
    await env.advance(2 * SEC);
    await c.retry();
    await c.retry();
    assert.equal(env.calls.length, 2);
  });
});
