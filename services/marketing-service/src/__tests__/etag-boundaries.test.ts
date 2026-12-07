import "./helpers/env";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { Server } from "http";
import { AdminPermission, AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus, BaseEvent, EventType } from "@city-market/shared";
import { createApp } from "../app";
import { AdminRule } from "../core/entities/app-experience-admin.entity";
import { appConfigSnapshotKey } from "../application/services/public-app-config.service";
import { AppExperienceScheduler } from "../application/services/app-experience-scheduler.service";
import { OutboxRelay } from "../application/services/event-relay.service";
import { createAuthPermissionVerifier } from "../infrastructure/http/auth-permission.verifier";
import { fakeDb } from "./helpers/fakes";
import { fakeAuthFetch, HOUR, makeAdmin, memoryAdminRepo, memoryCache, memoryOutbox, MIN, newAuthWorld, newStore, publicRepos, Store, T0 } from "./helpers/admin-world";

// MEM P1-07 review: HTTP validators across scheduled boundaries. A rule starting or ending
// bumps no config_version, so the ETag must follow the RESOLVED response (P1-05 etagOf), never
// the version alone: an If-None-Match from before a boundary must get 200 + the new answer.

const KEY = AppExperienceKey.CUSTOMER;
const PATH = `/public/app-config/${KEY}?platform=android&version=3.0.0`;

let n = 0;
const addRule = (s: Store, mode: AppExperienceRuleMode, startsAt: number, endsAt: number | null, priority = 0): AdminRule => {
  const r: AdminRule = {
    id: `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`,
    appKey: KEY,
    mode,
    status: AppExperienceRuleStatus.SCHEDULED,
    titleAr: "ع",
    titleEn: `Rule ${n}`,
    bodyAr: "ن",
    bodyEn: "Body",
    imageUrl: null,
    countdownTo: null,
    ctaLabelAr: null,
    ctaLabelEn: null,
    ctaUrl: null,
    startsAt,
    endsAt,
    priority,
    allowActiveWork: true,
    blockNewWork: true,
    dismissible: true,
    createdBy: "admin-1",
    updatedBy: "admin-1",
    createdAt: T0 - HOUR,
    updatedAt: T0 - HOUR,
  };
  s.rules.set(r.id, r);
  return r;
};

interface World {
  s: Store;
  cache: ReturnType<typeof memoryCache>;
  /** Database reads by the public read path */
  reads: { n: number };
  get: (inm?: string) => Promise<{ status: number; etag: string; maxAge: number; body: any }>;
  /** Scheduler on the same store: boundary events it publishes */
  sched: AppExperienceScheduler;
  events: BaseEvent[];
  admin: (method: string, path: string, body: unknown) => Promise<number>;
  emergencyToken: string;
  close: () => Promise<void>;
}

let w: World;

const start = async (): Promise<World> => {
  const s = newStore();
  const cache = memoryCache();
  const reads = { n: 0 };
  const pub = publicRepos(s);
  const counted = {
    configs: { ...pub.configs, findByKey: async (k: AppExperienceKey) => (reads.n++, pub.configs.findByKey(k)) },
    rules: pub.rules,
  };
  const auth = newAuthWorld();
  const events: BaseEvent[] = [];
  const bus = { publish: async (e: BaseEvent) => void events.push(e) };
  const outbox = memoryOutbox(s);
  const app = createApp({
    db: fakeDb("down"),
    cache,
    clock: () => s.now,
    repositories: { ...counted, admin: memoryAdminRepo(s), outbox },
    publicRateLimit: { max: 100_000, windowMs: 60_000 },
    permissionVerifier: createAuthPermissionVerifier({
      authServiceUrl: "http://auth.test:3001",
      timeoutMs: 2000,
      tokens: { getServiceToken: async () => "svc", invalidate: () => {} },
      fetchImpl: fakeAuthFetch(auth),
    }),
    events: bus,
    secondInvalidationDelayMs: 0,
  });
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sched = new AppExperienceScheduler({
    repo: memoryAdminRepo(s),
    dispatcher: new OutboxRelay({ outbox, bus, clock: () => s.now }),
    clock: () => s.now,
    timers: { set: () => 0, clear: () => {} },
  });
  const emergency = makeAdmin(auth, [AdminPermission.APP_EMERGENCY]);
  return {
    s,
    cache,
    reads,
    events,
    sched,
    emergencyToken: emergency.token,
    get: async (inm) => {
      const res = await fetch(`${base}${PATH}`, { headers: inm ? { "if-none-match": inm } : {} });
      const text = await res.text();
      return {
        status: res.status,
        etag: String(res.headers.get("etag")),
        maxAge: Number(/max-age=(\d+)/.exec(String(res.headers.get("cache-control")))?.[1]),
        body: text ? JSON.parse(text).data : null,
      };
    },
    admin: async (method, path, body) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${emergency.token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...(body as object), expectedConfigVersion: s.configs.get(KEY)!.configVersion }),
      });
      await res.text();
      return res.status;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
};

beforeEach(async () => {
  w = await start();
});
afterEach(async () => {
  await w.close();
});

const configEvents = () => w.events.filter((e) => e.type === EventType.APP_CONFIG_CHANGED);

/**
 * The scenario of the review: fetch, keep the ETag, move the clock past `at`, send the old
 * If-None-Match. Returns both answers and the conditional one.
 */
const across = async (at: number) => {
  const before = await w.get();
  assert.equal(before.status, 200);
  const unchanged = await w.get(before.etag);
  assert.equal(unchanged.status, 304, "nothing crossed yet: the old ETag still matches");
  w.s.now = at;
  const conditional = await w.get(before.etag);
  const fresh = await w.get();
  return { before, conditional, fresh };
};

describe("ETag / If-None-Match across scheduled boundaries (no config_version bump)", () => {
  test("rule START: old If-None-Match → 200 with the new effective mode; the new ETag then gives 304", async () => {
    const r = addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + HOUR);
    await w.sched.runCycle("startup");
    const { before, conditional } = await across(T0 + 10 * MIN);
    assert.equal(before.body.effective.mode, "NORMAL");
    assert.equal(conditional.status, 200, "never a stale 304 across a boundary");
    assert.equal(conditional.body.effective.mode, "MAINTENANCE");
    assert.equal(conditional.body.effective.ruleId, r.id);
    assert.notEqual(conditional.etag, before.etag);
    assert.equal(conditional.body.configVersion, before.body.configVersion, "config_version is NOT bumped by a boundary");
    assert.equal((await w.get(conditional.etag)).status, 304);
  });

  test("rule EXPIRY: old If-None-Match → 200 with NORMAL", async () => {
    addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + 5 * MIN);
    const { before, conditional } = await across(T0 + 5 * MIN);
    assert.equal(before.body.effective.mode, "MAINTENANCE");
    assert.equal(conditional.status, 200);
    assert.equal(conditional.body.effective.mode, "NORMAL");
    assert.equal(conditional.body.configVersion, before.body.configVersion);
  });

  test("OVERLAP: the higher-priority rule ends and the lower one takes over → 200 with the new winner", async () => {
    addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + 10 * MIN, 10);
    const low = addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + HOUR, 1);
    const { before, conditional } = await across(T0 + 10 * MIN);
    assert.equal(before.body.effective.mode, "MAINTENANCE");
    assert.equal(conditional.status, 200);
    assert.equal(conditional.body.effective.mode, "MAINTENANCE", "same mode…");
    assert.equal(conditional.body.effective.ruleId, low.id, "…but another rule, content and end: a new answer");
    assert.notEqual(conditional.body.effective.endsAt, before.body.effective.endsAt);
  });

  test("LOWER-PRIORITY start under a higher rule: effective unchanged; the public body still changes (upcoming / nextTransitionAt) → 200; no APP_CONFIG_CHANGED", async () => {
    const high = addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + HOUR, 10);
    addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + 2 * HOUR, 1);
    await w.sched.runCycle("startup");
    const eventsBefore = configEvents().length;
    const { before, conditional } = await across(T0 + 10 * MIN);
    assert.deepEqual(conditional.body.effective, before.body.effective, "what the app shows / enforces is identical");
    assert.equal(conditional.body.effective.ruleId, high.id);
    // The response is not identical (the started rule left `upcoming`, the next transition moved),
    // so a 304 would be wrong; a 200 here costs one small body, never a wrong answer.
    assert.equal(before.body.upcoming.length, 1);
    assert.equal(conditional.body.upcoming.length, 0);
    assert.equal(conditional.status, 200);
    await w.sched.runCycle("boundary");
    assert.equal(configEvents().length, eventsBefore, "no event: nothing the app shows changed");
  });

  test("NO boundary crossed: the clock moving alone keeps the ETag (serverTime / maxStale are excluded) → 304", async () => {
    addRule(w.s, AppExperienceRuleMode.ANNOUNCEMENT, T0 - HOUR, T0 + HOUR);
    const first = await w.get();
    w.s.now = T0 + 30 * MIN;
    const later = await w.get(first.etag);
    assert.equal(later.status, 304);
    assert.equal(later.etag, first.etag);
  });

  test("EMERGENCY on / off (admin writes, version bumped, snapshot fenced): old If-None-Match → 200 each time", async () => {
    const before = await w.get();
    assert.equal(await w.admin("POST", `/admin/app-experience/${KEY}/emergency`, { mode: "MAINTENANCE", reason: "Payment provider outage, incident OPS-4711" }), 200);
    const on = await w.get(before.etag);
    assert.equal(on.status, 200);
    assert.equal(on.body.effective.source, "EMERGENCY");
    assert.equal(on.body.configVersion, before.body.configVersion + 1);
    assert.equal(await w.admin("DELETE", `/admin/app-experience/${KEY}/emergency`, { reason: "Provider recovered, incident OPS-4711" }), 200);
    const off = await w.get(on.etag);
    assert.equal(off.status, 200);
    assert.equal(off.body.effective.mode, "NORMAL");
    // Back to the original effective answer; only configVersion differs (it is in the ETag),
    // so even the very first ETag does not match any more
    assert.equal((await w.get(before.etag)).status, 200);
    assert.deepEqual(configEvents().map((e) => (e.payload as any).trigger), ["ADMIN", "ADMIN"]);
  });

  test("Redis snapshot across a boundary: never invalidated, still served (no DB read), and still right", async () => {
    addRule(w.s, AppExperienceRuleMode.COMING_SOON, T0 + 10 * MIN, null);
    await w.sched.runCycle("startup");
    const first = await w.get();
    const readsAfterFirst = w.reads.n;
    assert.ok(w.cache.store.has(appConfigSnapshotKey(KEY)), "snapshot cached");
    assert.equal(first.maxAge, 30);
    w.s.now = T0 + 10 * MIN - 5_000;
    assert.equal((await w.get()).maxAge, 5, "HTTP max-age never reaches past the boundary");

    w.s.now = T0 + 10 * MIN;
    await w.sched.runCycle("boundary");
    const after = await w.get(first.etag);
    assert.equal(after.status, 200);
    assert.equal(after.body.effective.mode, "COMING_SOON");
    assert.equal(w.reads.n, readsAfterFirst, "served from the raw snapshot: no database read");
    assert.deepEqual(w.cache.dels, [], "the boundary deleted nothing");
    assert.equal(w.cache.fences.size, 0, "and fenced nothing");
    const ev = configEvents().at(-1)!;
    assert.deepEqual(ev.payload, { appKey: KEY, configVersion: 1, trigger: "SCHEDULE" });
    assert.equal(after.body.configVersion, 1, "the event's configVersion = the persisted version, unchanged by the boundary");
  });

  test("public response contract unchanged: same top-level keys before and after a boundary", async () => {
    addRule(w.s, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, T0 + HOUR);
    const { before, fresh } = await across(T0 + MIN);
    const keys = ["announcement", "appKey", "client", "configVersion", "effective", "maxStaleSeconds", "nextTransitionAt", "refreshIntervalSeconds", "serverTime", "upcoming"];
    assert.deepEqual(Object.keys(before.body).sort(), keys);
    assert.deepEqual(Object.keys(fresh.body).sort(), keys);
  });
});
