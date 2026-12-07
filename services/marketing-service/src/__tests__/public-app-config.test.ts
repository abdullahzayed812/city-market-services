import "./helpers/env";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import jwt from "jsonwebtoken";
import {
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
} from "@city-market/shared";
import { createApp, DEFAULT_PUBLIC_RATE_LIMIT } from "../app";
import { AppExperienceConfig } from "../core/entities/app-experience-config.entity";
import { AppExperienceRule } from "../core/entities/app-experience-rule.entity";
import { ICache } from "../core/interfaces/cache";
import {
  appConfigSnapshotKey,
  etagOf,
  HTTP_MAX_AGE_SECONDS,
  MAX_STALE_FORCE_UPDATE_SECONDS,
  MAX_STALE_SECONDS,
  REFRESH_INTERVAL_SECONDS,
  SNAPSHOT_TTL_SECONDS,
} from "../application/services/public-app-config.service";
import { MAX_PUBLIC_UPCOMING } from "../application/dto/public-app-config.dto";
import { fakeDb } from "./helpers/fakes";

// P1-05: GET /public/app-config/:appKey, end to end through the real Express app, with
// in-memory repositories, an in-memory cache and a fake clock.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ALL_KEYS = Object.values(AppExperienceKey);
const EMERGENCY_REASON = "INTERNAL-NOTE: payment provider outage, ticket OPS-4711";
const ADMIN_ID = "admin-0000-uuid-secret-actor";

// ---------------------------------------------------------------------------
// Fakes

const baseConfig = (appKey: AppExperienceKey, over: Partial<AppExperienceConfig> = {}): AppExperienceConfig => ({
  appKey,
  minVersionAndroid: null,
  minVersionIos: null,
  latestVersionAndroid: null,
  latestVersionIos: null,
  storeUrlAndroid: null,
  storeUrlIos: null,
  emergencyMode: AppExperienceEmergencyMode.NONE,
  emergencyReason: null,
  emergencyBlockNewWork: true,
  emergencySetBy: null,
  emergencySetAt: null,
  configVersion: 1,
  updatedBy: ADMIN_ID,
  createdAt: new Date(T0 - 100 * HOUR),
  updatedAt: new Date(T0 - HOUR),
  ...over,
});

let ruleSeq = 0;
const rule = (appKey: AppExperienceKey, mode: AppExperienceRuleMode, over: Partial<AppExperienceRule> = {}): AppExperienceRule => ({
  id: `rule-${String(++ruleSeq).padStart(3, "0")}`,
  appKey,
  mode,
  status: AppExperienceRuleStatus.SCHEDULED,
  startsAt: T0 - HOUR,
  endsAt: T0 + HOUR,
  priority: 0,
  allowActiveWork: true,
  blockNewWork: true,
  dismissible: true,
  titleAr: "عنوان",
  titleEn: "Title",
  bodyAr: "نص",
  bodyEn: "Body",
  imageUrl: null,
  countdownTo: null,
  ctaLabelAr: null,
  ctaLabelEn: null,
  ctaUrl: null,
  ...over,
});

interface World {
  now: number;
  configs: Map<AppExperienceKey, AppExperienceConfig>;
  rules: AppExperienceRule[];
  dbDown: boolean;
  /** Repository calls (each counts once). */
  reads: number;
  /** When true the rule repository also returns ended / cancelled / draft rows (as a stale snapshot could). */
  leaky: boolean;
}

const newWorld = (): World => ({
  now: T0,
  configs: new Map(ALL_KEYS.map((k) => [k, baseConfig(k)])),
  rules: [],
  dbDown: false,
  reads: 0,
  leaky: false,
});

const repositories = (w: World) => ({
  configs: {
    findAll: async () => [...w.configs.values()],
    findByKey: async (k: AppExperienceKey) => {
      w.reads++;
      if (w.dbDown) throw new Error("connect ECONNREFUSED 10.0.0.9:3306 (secret-host-detail)");
      return w.configs.get(k) ?? null;
    },
  },
  rules: {
    // Same filter as the SQL: this app, SCHEDULED, not ended at nowMs, earliest start first
    findLiveByAppKey: async (k: AppExperienceKey, nowMs: number) => {
      w.reads++;
      if (w.dbDown) throw new Error("connect ECONNREFUSED 10.0.0.9:3306 (secret-host-detail)");
      return w.rules
        .filter((r) => r.appKey === k && (w.leaky || (r.status === AppExperienceRuleStatus.SCHEDULED && (r.endsAt === null || r.endsAt > nowMs))))
        .sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : 1));
    },
  },
});

const memoryCache = () => {
  const store = new Map<string, { value: string; ttl: number }>();
  const c = {
    down: false,
    store,
    enabled: true,
    getJson: async <T>(key: string): Promise<T | null> => {
      if (c.down) return null;
      const e = store.get(key);
      return e ? (JSON.parse(e.value) as T) : null;
    },
    setJson: async (key: string, value: unknown, ttl: number) => {
      if (c.down) return false;
      store.set(key, { value: JSON.stringify(value), ttl });
      return true;
    },
    del: async (key: string) => store.delete(key),
    // Same contract as RedisCache's Lua scripts: refuse a value older than the key's fence
    fences: new Map<string, number>(),
    setVersioned: async (key: string, value: unknown, ttl: number, version: number) => {
      if (c.down) return false;
      if ((c.fences.get(key) ?? -Infinity) > version) return false;
      store.set(key, { value: JSON.stringify(value), ttl });
      return true;
    },
    fenceAndDelete: async (key: string, version: number, _fenceTtl?: number) => {
      if (c.down) return false;
      c.fences.set(key, Math.max(c.fences.get(key) ?? -Infinity, version));
      store.delete(key);
      return true;
    },
    ping: async () => {},
    readThrough: async <T>(_k: string, _t: number, loader: () => Promise<T>) => loader(),
    close: async () => {},
  };
  return c satisfies ICache & { down: boolean };
};

// ---------------------------------------------------------------------------
// HTTP (raw, so repeated query parameters and exact paths reach the server as written)

type Res = { status: number; headers: http.IncomingHttpHeaders; body: any; raw: string };

const startServer = async (w: World, cache = memoryCache(), opts: { rateLimit?: { max: number; windowMs: number } } = {}) => {
  const app = createApp({
    db: fakeDb("down"), // never used: repositories are injected; a real query would fail loudly
    cache,
    clock: () => w.now,
    repositories: repositories(w),
    publicRateLimit: opts.rateLimit ?? { max: 10_000, windowMs: 60_000 },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const req = (path: string, { method = "GET", headers = {} as Record<string, string> } = {}) =>
    new Promise<Res>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let body: any = null;
          try {
            body = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode!, headers: res.headers, body, raw });
        });
      });
      r.on("error", reject);
      r.end();
    });
  return { req, cache, close: () => new Promise<void>((r) => server.close(() => r())) };
};

let w: World;
let srv: Awaited<ReturnType<typeof startServer>>;
const get = (path: string, headers: Record<string, string> = {}) => srv.req(path, { headers });
const cfg = (key: AppExperienceKey, query = "") => get(`/public/app-config/${key}${query}`);
const data = (r: Res) => r.body?.data;
const maxAge = (r: Res) => Number(/max-age=(\d+)/.exec(String(r.headers["cache-control"]))?.[1]);

const setup = (opts?: Parameters<typeof startServer>[2]) => {
  beforeEach(async () => {
    ruleSeq = 0;
    w = newWorld();
    srv = await startServer(w, memoryCache(), opts);
  });
  afterEach(() => srv.close());
};

// ---------------------------------------------------------------------------

describe("app keys", () => {
  setup();

  test("every supported key → 200 NORMAL with the full public shape", async () => {
    for (const key of ALL_KEYS) {
      const r = await cfg(key);
      assert.equal(r.status, 200, key);
      assert.equal(r.body.success, true);
      const d = data(r);
      assert.equal(d.appKey, key);
      assert.equal(d.configVersion, 1);
      assert.equal(d.serverTime, new Date(T0).toISOString());
      assert.deepEqual(d.effective, {
        mode: "NORMAL",
        source: "DEFAULT",
        blocking: false,
        blockNewWork: false,
        allowActiveWork: true,
        ruleId: null,
        endsAt: null,
        content: null,
        forceUpdate: null,
      });
      assert.equal(d.announcement, null);
      assert.deepEqual(d.upcoming, []);
      assert.equal(d.nextTransitionAt, null);
      assert.deepEqual(d.client, { platform: null, version: null });
      assert.equal(d.refreshIntervalSeconds, REFRESH_INTERVAL_SECONDS);
      assert.equal(d.maxStaleSeconds, MAX_STALE_SECONDS);
      assert.deepEqual(Object.keys(d).sort(), [
        "announcement", "appKey", "client", "configVersion", "effective", "maxStaleSeconds", "nextTransitionAt", "refreshIntervalSeconds", "serverTime", "upcoming",
      ]);
    }
  });

  test("invalid and unsupported keys → 404 unknown_app_key, not cacheable", async () => {
    for (const key of ["ADMIN", "customer", "Customer", "UNKNOWN", "%20CUSTOMER", "CUSTOMER%20", "CUSTOMER%00", "C".repeat(300), "__proto__", "constructor"]) {
      const r = await get(`/public/app-config/${key}`);
      assert.equal(r.status, 404, key);
      assert.equal(r.body.message, "unknown_app_key", key);
      assert.equal(r.headers["cache-control"], "no-store", key);
    }
    assert.equal(w.reads, 0, "an invalid key never reaches the database");
  });

  test("paths around the endpoint → 404 route_not_found", async () => {
    for (const p of ["/public/app-config", "/public/app-config/", "/public/app-config/CUSTOMER/extra"]) {
      const r = await get(p);
      assert.equal(r.status, 404, p);
      assert.equal(r.body.message, "route_not_found", p);
    }
  });

  test("FREE_COURIER and COURIER resolve independently (one Courier binary, two keys)", async () => {
    w.rules.push(rule(AppExperienceKey.COURIER, AppExperienceRuleMode.MAINTENANCE));
    w.configs.set(AppExperienceKey.FREE_COURIER, baseConfig(AppExperienceKey.FREE_COURIER, {
      emergencyMode: AppExperienceEmergencyMode.COMING_SOON,
      emergencyReason: EMERGENCY_REASON,
    }));
    const courier = data(await cfg(AppExperienceKey.COURIER));
    const free = data(await cfg(AppExperienceKey.FREE_COURIER));
    assert.equal(courier.effective.mode, "MAINTENANCE");
    assert.equal(courier.effective.source, "RULE");
    assert.equal(free.effective.mode, "COMING_SOON");
    assert.equal(free.effective.source, "EMERGENCY");
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER)).effective.mode, "NORMAL");
  });
});

describe("platform and version parameters", () => {
  setup();

  test("platform: android, ios, web in any case; echoed normalized", async () => {
    for (const [q, expected] of [["android", "android"], ["IOS", "ios"], ["Web", "web"], ["android%20", "android"]]) {
      const r = await cfg(AppExperienceKey.CUSTOMER, `?platform=${q}`);
      assert.equal(r.status, 200, q);
      assert.equal(data(r).client.platform, expected);
    }
  });

  test("platform: unsupported, empty or repeated → 400 invalid_platform", async () => {
    for (const q of ["?platform=windows", "?platform=", "?platform=android&platform=ios", "?platform[x]=android", "?platform=android%00", "?platform=ANDROID1"]) {
      const r = await cfg(AppExperienceKey.CUSTOMER, q);
      assert.equal(r.status, 400, q);
      assert.equal(r.body.message, "invalid_platform", q);
      assert.equal(r.headers["cache-control"], "no-store");
    }
  });

  test("version: oversized, repeated, empty or with control/space characters → 400 invalid_version", async () => {
    for (const q of [`?platform=android&version=${"1".repeat(65)}`, "?version=1.0&version=2.0", "?version=", "?version=1.0%0A", "?version=1.0%20beta", "?version[a]=1"]) {
      const r = await cfg(AppExperienceKey.CUSTOMER, q);
      assert.equal(r.status, 400, q);
      assert.equal(r.body.message, "invalid_version", q);
    }
  });

  test("version: well-formed but not a version → accepted as unknown (no force update, fail open)", async () => {
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, { minVersionAndroid: "9.0.0" }));
    const r = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=banana");
    assert.equal(r.status, 200);
    assert.equal(data(r).client.version, null);
    assert.equal(data(r).effective.mode, "NORMAL");
  });

  test("version is normalized in the echo; unknown query parameters are ignored", async () => {
    const r = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=v1.2&lang=ar&_=123");
    assert.equal(r.status, 200);
    assert.deepEqual(data(r).client, { platform: "android", version: "1.2.0" });
  });
});

describe("resolution", () => {
  setup();

  test("active maintenance rule: blocking, flags and content from the rule, no admin fields", async () => {
    const m = rule(AppExperienceKey.MERCHANT, AppExperienceRuleMode.MAINTENANCE, { blockNewWork: false, allowActiveWork: true, ctaUrl: "https://citymarket.tech/status" });
    w.rules.push(m);
    const d = data(await cfg(AppExperienceKey.MERCHANT));
    assert.equal(d.effective.mode, "MAINTENANCE");
    assert.equal(d.effective.source, "RULE");
    assert.equal(d.effective.blocking, true);
    assert.equal(d.effective.blockNewWork, false);
    assert.equal(d.effective.allowActiveWork, true);
    assert.equal(d.effective.ruleId, m.id);
    assert.equal(d.effective.endsAt, new Date(T0 + HOUR).toISOString());
    assert.equal(d.effective.content.titleEn, "Title");
    assert.equal(d.effective.content.titleAr, "عنوان");
    assert.equal(d.effective.content.ctaUrl, "https://citymarket.tech/status");
    assert.equal(d.nextTransitionAt, new Date(T0 + HOUR).toISOString());
  });

  test("active coming-soon rule with a countdown", async () => {
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.COMING_SOON, { endsAt: null, countdownTo: T0 + 48 * HOUR }));
    const d = data(await cfg(AppExperienceKey.CUSTOMER));
    assert.equal(d.effective.mode, "COMING_SOON");
    assert.equal(d.effective.endsAt, null);
    assert.equal(d.effective.blockNewWork, true);
    assert.equal(d.effective.content.countdownTo, new Date(T0 + 48 * HOUR).toISOString());
  });

  test("emergency wins over rules and force update; its reason is never returned", async () => {
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, {
      emergencyMode: AppExperienceEmergencyMode.MAINTENANCE,
      emergencyReason: EMERGENCY_REASON,
      emergencyBlockNewWork: false,
      emergencySetBy: ADMIN_ID,
      emergencySetAt: new Date(T0 - MIN),
      minVersionAndroid: "5.0.0",
    }));
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.COMING_SOON, { priority: 999 }));
    const r = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0.0");
    const d = data(r);
    assert.equal(d.effective.mode, "MAINTENANCE");
    assert.equal(d.effective.source, "EMERGENCY");
    assert.equal(d.effective.blockNewWork, false);
    assert.equal(d.effective.allowActiveWork, true);
    assert.equal(d.effective.content, null);
    assert.equal(d.effective.forceUpdate, null);
    assert.ok(!r.raw.includes(EMERGENCY_REASON));
    assert.ok(!r.raw.includes(ADMIN_ID));
  });

  test("force update: allowActiveWork=true and blockNewWork=false, even over an active maintenance rule", async () => {
    w.configs.set(AppExperienceKey.COURIER, baseConfig(AppExperienceKey.COURIER, {
      minVersionAndroid: "2.0.0",
      latestVersionAndroid: "2.3.1",
      storeUrlAndroid: "https://play.google.com/store/apps/details?id=tech.citymarket.courier",
      minVersionIos: "3.0",
      storeUrlIos: "https://apps.apple.com/app/id1",
    }));
    w.rules.push(rule(AppExperienceKey.COURIER, AppExperienceRuleMode.MAINTENANCE, { blockNewWork: true }));

    const d = data(await cfg(AppExperienceKey.COURIER, "?platform=android&version=1.9.9"));
    assert.equal(d.effective.mode, "FORCE_UPDATE");
    assert.equal(d.effective.source, "FORCE_UPDATE");
    assert.equal(d.effective.blocking, true);
    assert.equal(d.effective.allowActiveWork, true);
    assert.equal(d.effective.blockNewWork, false);
    assert.deepEqual(d.effective.forceUpdate, {
      platform: "android",
      minVersion: "2.0.0",
      latestVersion: "2.3.1",
      storeUrl: "https://play.google.com/store/apps/details?id=tech.citymarket.courier",
    });
    assert.equal(d.maxStaleSeconds, MAX_STALE_FORCE_UPDATE_SECONDS);

    const ios = data(await cfg(AppExperienceKey.COURIER, "?platform=ios&version=2.9.0"));
    assert.equal(ios.effective.mode, "FORCE_UPDATE");
    assert.equal(ios.effective.forceUpdate.minVersion, "3.0.0");
    assert.equal(ios.effective.forceUpdate.latestVersion, null);
  });

  test("force update applies only below the platform minimum; never to web or unknown versions", async () => {
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, { minVersionAndroid: "2.0.0", minVersionIos: "2.0.0" }));
    for (const q of ["?platform=android&version=2.0.0", "?platform=android&version=2.0.1", "?platform=web&version=0.1", "?platform=android", "?version=0.1", ""]) {
      assert.equal(data(await cfg(AppExperienceKey.CUSTOMER, q)).effective.mode, "NORMAL", q);
    }
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=2.0.0-beta.1")).effective.mode, "FORCE_UPDATE");
  });

  test("an old client is not blocked by the backend: the response still carries blockNewWork=false", async () => {
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, { minVersionAndroid: "9.0.0" }));
    const r = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0");
    assert.equal(r.status, 200);
    assert.equal(data(r).effective.blockNewWork, false);
  });

  test("priority conflicts: higher priority, then later start, then smaller id; maintenance beats coming soon", async () => {
    const low = rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { priority: 1, titleEn: "low" });
    const high = rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { priority: 5, titleEn: "high" });
    const soon = rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.COMING_SOON, { priority: 100 });
    w.rules.push(low, soon, high);
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER)).effective.ruleId, high.id);

    w.rules = [];
    const early = rule(AppExperienceKey.MERCHANT, AppExperienceRuleMode.MAINTENANCE, { priority: 3, startsAt: T0 - 2 * HOUR });
    const later = rule(AppExperienceKey.MERCHANT, AppExperienceRuleMode.MAINTENANCE, { priority: 3, startsAt: T0 - HOUR });
    w.rules.push(later, early);
    assert.equal(data(await cfg(AppExperienceKey.MERCHANT)).effective.ruleId, later.id);

    w.rules = [];
    const b = rule(AppExperienceKey.COURIER, AppExperienceRuleMode.MAINTENANCE, { id: "b-rule" });
    const a = rule(AppExperienceKey.COURIER, AppExperienceRuleMode.MAINTENANCE, { id: "a-rule" });
    w.rules.push(b, a);
    assert.equal(data(await cfg(AppExperienceKey.COURIER)).effective.ruleId, "a-rule");
  });

  test("expired, cancelled, draft and future rules are not active (even if a stale read returns them)", async () => {
    w.leaky = true;
    w.rules.push(
      rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 - 2 * HOUR, endsAt: T0 - HOUR }),
      rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 - 2 * HOUR, endsAt: T0 }), // end is exclusive
      rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { status: AppExperienceRuleStatus.CANCELLED }),
      rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.COMING_SOON, { status: AppExperienceRuleStatus.DRAFT }),
    );
    const future = rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 + 10 * MIN, endsAt: T0 + 20 * MIN });
    w.rules.push(future);
    const d = data(await cfg(AppExperienceKey.CUSTOMER));
    assert.equal(d.effective.mode, "NORMAL");
    assert.deepEqual(d.upcoming, [{ ruleId: future.id, mode: "MAINTENANCE", startsAt: new Date(T0 + 10 * MIN).toISOString(), endsAt: new Date(T0 + 20 * MIN).toISOString() }]);
    assert.equal(d.nextTransitionAt, new Date(T0 + 10 * MIN).toISOString());
  });

  test("announcement shows alongside NORMAL and doesn't change the effective mode", async () => {
    const ann = rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.ANNOUNCEMENT, { dismissible: false });
    w.rules.push(ann);
    const d = data(await cfg(AppExperienceKey.CUSTOMER));
    assert.equal(d.effective.mode, "NORMAL");
    assert.equal(d.announcement.ruleId, ann.id);
    assert.equal(d.announcement.dismissible, false);
    assert.equal(d.announcement.content.bodyEn, "Body");
  });

  test(`upcoming lists at most ${MAX_PUBLIC_UPCOMING} rules, earliest first, without priority or status`, async () => {
    for (let i = 15; i >= 1; i--) w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.ANNOUNCEMENT, { startsAt: T0 + i * HOUR, endsAt: null, priority: i }));
    const d = data(await cfg(AppExperienceKey.CUSTOMER));
    assert.equal(d.upcoming.length, MAX_PUBLIC_UPCOMING);
    assert.equal(d.upcoming[0].startsAt, new Date(T0 + HOUR).toISOString());
    for (const u of d.upcoming) assert.deepEqual(Object.keys(u).sort(), ["endsAt", "mode", "ruleId", "startsAt"]);
  });
});

describe("time: scheduled edges and the snapshot cache", () => {
  setup();

  test("a rule starting at T is served from T, with no write, even from a cached snapshot", async () => {
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 + 10_000, endsAt: T0 + HOUR }));
    const before = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(data(before).effective.mode, "NORMAL");
    assert.equal(maxAge(before), 10, "max-age never reaches past the next transition");
    const readsAfterFirst = w.reads;

    w.now = T0 + 10_000;
    const at = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(data(at).effective.mode, "MAINTENANCE");
    assert.equal(w.reads, readsAfterFirst, "served from the snapshot (no database read)");
    assert.notEqual(at.headers.etag, before.headers.etag);
  });

  test("an ended maintenance is never served from the cache", async () => {
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 - HOUR, endsAt: T0 + 5_000 }));
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER)).effective.mode, "MAINTENANCE");
    const reads = w.reads;
    w.now = T0 + 5_000; // still inside the snapshot TTL
    const r = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(w.reads, reads);
    assert.equal(data(r).effective.mode, "NORMAL");
    assert.equal(data(r).maxStaleSeconds, MAX_STALE_SECONDS);
  });

  test("the snapshot is cached for 30 s, holds no admin-only data, and a corrupt entry is reloaded", async () => {
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, { emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: EMERGENCY_REASON, emergencySetBy: ADMIN_ID }));
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE));
    await cfg(AppExperienceKey.CUSTOMER);
    const entry = srv.cache.store.get(appConfigSnapshotKey(AppExperienceKey.CUSTOMER))!;
    assert.equal(entry.ttl, SNAPSHOT_TTL_SECONDS);
    for (const forbidden of [EMERGENCY_REASON, ADMIN_ID, "emergencyReason", "emergencySetBy", "updatedBy", "createdBy", "createdAt"]) {
      assert.ok(!entry.value.includes(forbidden), forbidden);
    }
    const reads = w.reads;
    await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(w.reads, reads, "second request served from the snapshot");

    for (const corrupt of [{ v: 2 }, { v: 1, config: { appKey: "MERCHANT", configVersion: 1, emergencyMode: "NONE" }, rules: [] }, "garbage"]) {
      srv.cache.store.set(appConfigSnapshotKey(AppExperienceKey.CUSTOMER), { value: JSON.stringify(corrupt), ttl: 30 });
      const before = w.reads;
      const r = await cfg(AppExperienceKey.CUSTOMER);
      assert.equal(r.status, 200);
      assert.equal(data(r).appKey, "CUSTOMER");
      assert.equal(w.reads, before + 2, "reloaded from the database");
    }
  });
});

describe("HTTP caching", () => {
  setup();

  test("Cache-Control public, max-age=30 and a strong ETag", async () => {
    const r = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(r.headers["cache-control"], `public, max-age=${HTTP_MAX_AGE_SECONDS}`);
    assert.match(String(r.headers.etag), /^"[A-Za-z0-9_-]{32}"$/);
  });

  test("If-None-Match → 304 with the same validators (also W/ and lists); a changed state → 200", async () => {
    const first = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0.0");
    const etag = String(first.headers.etag);
    w.now += 7_000; // serverTime differs; the state doesn't
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const r = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0.0");
      assert.equal(r.headers.etag, etag, "ETag is stable while nothing changes");
      const cond = await get("/public/app-config/CUSTOMER?platform=android&version=1.0.0", { "If-None-Match": inm });
      assert.equal(cond.status, 304, inm);
      assert.equal(cond.raw, "");
      assert.equal(cond.headers.etag, etag);
      assert.equal(cond.headers["cache-control"], `public, max-age=${HTTP_MAX_AGE_SECONDS}`);
    }
    // Another version is another resource (its client echo differs), so another tag
    const other = await cfg(AppExperienceKey.CUSTOMER, "?platform=android&version=2.0.0");
    assert.notEqual(other.headers.etag, etag);

    srv.cache.store.clear();
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, { emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: "x", configVersion: 2 }));
    const changed = await get("/public/app-config/CUSTOMER?platform=android&version=1.0.0", { "If-None-Match": etag });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
  });

  test("offline lifetime (maxStaleSeconds): rule end, 24 h emergency, 7 d force update", async () => {
    // Rule ending in 2 h → 7200 s (under 24 h)
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { endsAt: T0 + 2 * HOUR }));
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER)).maxStaleSeconds, 7200);
    // Rule ending in 3 days, or open-ended → capped at 24 h
    w.rules.push(rule(AppExperienceKey.MERCHANT, AppExperienceRuleMode.COMING_SOON, { endsAt: T0 + 72 * HOUR }));
    assert.equal(data(await cfg(AppExperienceKey.MERCHANT)).maxStaleSeconds, MAX_STALE_SECONDS);
    w.rules.push(rule(AppExperienceKey.COURIER, AppExperienceRuleMode.MAINTENANCE, { endsAt: null }));
    assert.equal(data(await cfg(AppExperienceKey.COURIER)).maxStaleSeconds, MAX_STALE_SECONDS);
    // Emergency → 24 h
    w.configs.set(AppExperienceKey.DELIVERY_OFFICE, baseConfig(AppExperienceKey.DELIVERY_OFFICE, { emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: "x" }));
    assert.equal(data(await cfg(AppExperienceKey.DELIVERY_OFFICE)).maxStaleSeconds, MAX_STALE_SECONDS);
    // Force update → 7 days
    w.configs.set(AppExperienceKey.FREE_COURIER, baseConfig(AppExperienceKey.FREE_COURIER, { minVersionIos: "2.0.0" }));
    assert.equal(data(await cfg(AppExperienceKey.FREE_COURIER, "?platform=ios&version=1.0.0")).maxStaleSeconds, MAX_STALE_FORCE_UPDATE_SECONDS);
  });

  test("errors are never cacheable", async () => {
    for (const p of ["/public/app-config/NOPE", "/public/app-config/CUSTOMER?platform=x", "/public/nothing"]) {
      assert.equal((await get(p)).headers["cache-control"], "no-store", p);
    }
  });

  test("etagOf ignores only serverTime and maxStaleSeconds", async () => {
    const d = data(await cfg(AppExperienceKey.CUSTOMER));
    const tag = etagOf(d);
    assert.equal(etagOf({ ...d, serverTime: "2099-01-01T00:00:00.000Z", maxStaleSeconds: 1 }), tag);
    assert.notEqual(etagOf({ ...d, configVersion: 2 }), tag);
    assert.notEqual(etagOf({ ...d, effective: { ...d.effective, blockNewWork: true } }), tag);
  });
});

describe("failures and fallback", () => {
  setup();

  test("database down and no snapshot → 503 app_config_unavailable, Retry-After, no-store, no detail leaked", async () => {
    w.dbDown = true;
    const r = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { success: false, message: "app_config_unavailable" });
    assert.equal(r.headers["retry-after"], "30");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers.etag, undefined);
    assert.ok(!r.raw.includes("secret-host-detail") && !r.raw.includes("ECONNREFUSED"));
  });

  test("database down with a valid snapshot → still served (time-based state stays correct)", async () => {
    w.rules.push(rule(AppExperienceKey.CUSTOMER, AppExperienceRuleMode.MAINTENANCE, { endsAt: T0 + 5_000 }));
    assert.equal(data(await cfg(AppExperienceKey.CUSTOMER)).effective.mode, "MAINTENANCE");
    w.dbDown = true;
    w.now = T0 + 6_000;
    const r = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(r.status, 200);
    assert.equal(data(r).effective.mode, "NORMAL", "the ended rule is not served");
  });

  test("cache down → read from the database on every request", async () => {
    srv.cache.down = true;
    const r1 = await cfg(AppExperienceKey.CUSTOMER);
    const r2 = await cfg(AppExperienceKey.CUSTOMER);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(w.reads, 4);
  });

  test("a valid key with no baseline row → 503 (never a guessed mode)", async () => {
    w.configs.delete(AppExperienceKey.MERCHANT);
    const r = await cfg(AppExperienceKey.MERCHANT);
    assert.equal(r.status, 503);
    assert.equal(r.body.message, "app_config_unavailable");
    assert.equal(srv.cache.store.size, 0, "nothing cached");
  });
});

describe("public data only", () => {
  setup();

  const FORBIDDEN_KEYS = new Set([
    "emergencyReason", "emergencySetBy", "emergencySetAt", "emergencyMode", "updatedBy", "createdBy", "createdAt", "updatedAt",
    "status", "priority", "reason", "notes", "adminNotes", "audit", "actorUserId", "before", "after", "minVersionAndroid",
    "minVersionIos", "storeUrlAndroid", "storeUrlIos", "password", "secret", "token",
  ]);
  const keysDeep = (v: unknown, out: string[] = []): string[] => {
    if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) out.push(k), keysDeep(x, out);
    return out;
  };

  test("no internal or admin field appears in any response, in any mode", async () => {
    const createdBy = randomUUID();
    w.configs.set(AppExperienceKey.CUSTOMER, baseConfig(AppExperienceKey.CUSTOMER, {
      emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: EMERGENCY_REASON, emergencySetBy: ADMIN_ID,
    }));
    w.configs.set(AppExperienceKey.COURIER, baseConfig(AppExperienceKey.COURIER, { minVersionAndroid: "3.0.0", storeUrlAndroid: "https://play.google.com/x" }));
    for (const k of ALL_KEYS) {
      w.rules.push(
        { ...rule(k, AppExperienceRuleMode.MAINTENANCE), createdBy, updatedBy: ADMIN_ID, adminNotes: "do not show" } as any,
        rule(k, AppExperienceRuleMode.ANNOUNCEMENT),
        rule(k, AppExperienceRuleMode.COMING_SOON, { startsAt: T0 + HOUR, endsAt: null }),
      );
    }
    for (const k of ALL_KEYS) {
      for (const q of ["", "?platform=android&version=1.0.0", "?platform=ios&version=1.0.0"]) {
        const r = await cfg(k, q);
        assert.equal(r.status, 200);
        const leaked = keysDeep(r.body).filter((x) => FORBIDDEN_KEYS.has(x));
        assert.deepEqual(leaked, [], `${k}${q}`);
        for (const v of [EMERGENCY_REASON, ADMIN_ID, createdBy, "do not show"]) assert.ok(!r.raw.includes(v), `${k}${q}: ${v}`);
      }
    }
  });
});

describe("access", () => {
  setup();

  test("no token needed; a bad or foreign token is ignored, never evaluated", async () => {
    assert.equal((await cfg(AppExperienceKey.CUSTOMER)).status, 200);
    const forged = jwt.sign({ userId: "x", role: "ADMIN" }, "not-the-real-secret-".repeat(3));
    for (const authorization of ["Bearer garbage", `Bearer ${forged}`, "Basic Zm9vOmJhcg=="]) {
      const r = await get("/public/app-config/CUSTOMER", { authorization });
      assert.equal(r.status, 200, authorization);
    }
  });

  test("read-only: only GET and HEAD are served", async () => {
    const head = await srv.req("/public/app-config/CUSTOMER", { method: "HEAD" });
    assert.equal(head.status, 200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await srv.req("/public/app-config/CUSTOMER", { method });
      assert.equal(r.status, 404, method);
    }
    assert.equal(w.reads, 2, "only the HEAD read the data");
  });

  test("the admin and internal guards are unchanged", async () => {
    assert.equal((await get("/admin/app-config/CUSTOMER")).status, 401);
    assert.equal((await get("/internal/app-config/CUSTOMER")).status, 401);
    assert.equal((await get("/INTERNAL/app-config/CUSTOMER")).status, 401);
  });
});

describe("rate limiting", () => {
  setup({ rateLimit: { max: 3, windowMs: 60_000 } });

  test("per IP: over the limit → 429 with Retry-After; the window resets", async () => {
    const ip = { "X-Forwarded-For": "203.0.113.7" };
    for (let i = 0; i < 3; i++) assert.equal((await get("/public/app-config/CUSTOMER", ip)).status, 200);
    const limited = await get("/public/app-config/CUSTOMER", ip);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.message, "too_many_requests");
    assert.equal(limited.headers["retry-after"], "60");
    assert.equal(limited.headers["cache-control"], "no-store");

    // Another client is unaffected
    assert.equal((await get("/public/app-config/CUSTOMER", { "X-Forwarded-For": "203.0.113.8" })).status, 200);

    w.now += 60_000;
    assert.equal((await get("/public/app-config/CUSTOMER", ip)).status, 200);
  });

  test("a client can't escape its bucket by prepending its own X-Forwarded-For entries", async () => {
    // nginx appends the real address; only that last, untrusted hop is the key
    for (let i = 0; i < 3; i++) {
      assert.equal((await get("/public/app-config/CUSTOMER", { "X-Forwarded-For": `10.9.9.${i}, 198.51.100.4` })).status, 200);
    }
    assert.equal((await get("/public/app-config/CUSTOMER", { "X-Forwarded-For": "1.1.1.1, 198.51.100.4" })).status, 429);
  });

  test("applies to /public only: health stays reachable", async () => {
    for (let i = 0; i < 5; i++) await get("/public/app-config/CUSTOMER");
    assert.equal((await get("/health/live")).status, 200);
  });
});

describe("rate limiting defaults", () => {
  test("default limit comfortably covers normal app traffic (startup bursts from a shared IP)", async () => {
    assert.ok(DEFAULT_PUBLIC_RATE_LIMIT.max >= 300 && DEFAULT_PUBLIC_RATE_LIMIT.windowMs === 60_000);
    const world = newWorld();
    const s = await startServer(world, memoryCache(), { rateLimit: DEFAULT_PUBLIC_RATE_LIMIT });
    try {
      // 50 devices behind one NAT starting the app twice, all five keys between them
      for (let i = 0; i < 100; i++) {
        const r = await s.req(`/public/app-config/${ALL_KEYS[i % ALL_KEYS.length]}?platform=android&version=1.0.0`);
        assert.equal(r.status, 200);
      }
    } finally {
      await s.close();
    }
  });

  test("a non-positive limit is refused at startup", () => {
    assert.throws(() => createApp({ db: fakeDb("up"), cache: memoryCache(), publicRateLimit: { max: 0, windowMs: 1000 } }));
  });
});
