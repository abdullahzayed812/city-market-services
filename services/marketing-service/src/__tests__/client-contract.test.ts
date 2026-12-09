import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import {
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  createCacheRecord,
  evaluateAppExperience,
  parsePublicAppConfigResponse,
} from "@city-market/shared";
import { createApp } from "../app";
import { AppExperienceConfig } from "../core/entities/app-experience-config.entity";
import { AppExperienceRule } from "../core/entities/app-experience-rule.entity";
import { fakeDb } from "./helpers/fakes";

// MEM P1-18: the client parser in @city-market/shared (parsePublicAppConfigResponse) must accept
// every answer the real endpoint produces, and cross-origin web apps must be able to read ETag
// and Retry-After and send the X-App-* request headers. If the public DTO changes, this test
// fails until the shared client types/parser are updated too.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const HOUR = 3_600_000;
const ORIGIN = "https://vendor.citymarket.example";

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
  configVersion: 7,
  updatedBy: null,
  createdAt: new Date(T0 - 100 * HOUR),
  updatedAt: new Date(T0 - HOUR),
  ...over,
});

const rule = (appKey: AppExperienceKey, id: string, mode: AppExperienceRuleMode, over: Partial<AppExperienceRule> = {}): AppExperienceRule => ({
  id,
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

const K = AppExperienceKey;
// One app key per scenario, so a single server covers every mode
const configs = new Map<AppExperienceKey, AppExperienceConfig>([
  [K.CUSTOMER, baseConfig(K.CUSTOMER)], // NORMAL + announcement + upcoming
  [K.MERCHANT, baseConfig(K.MERCHANT)], // MAINTENANCE rule
  [K.DELIVERY_OFFICE, baseConfig(K.DELIVERY_OFFICE, { emergencyMode: AppExperienceEmergencyMode.MAINTENANCE })], // EMERGENCY
  [
    K.COURIER,
    baseConfig(K.COURIER, {
      minVersionAndroid: "2.0.0",
      minVersionIos: "3.0.0",
      latestVersionAndroid: "2.5.0",
      storeUrlAndroid: "https://play.google.com/store/apps/details?id=com.courier",
      storeUrlIos: "https://apps.apple.com/app/id1",
    }),
  ], // FORCE_UPDATE on android/ios below min
  [K.FREE_COURIER, baseConfig(K.FREE_COURIER)], // COMING_SOON rule, open-ended, countdown
]);
const rules: AppExperienceRule[] = [
  rule(K.CUSTOMER, "ann-1", AppExperienceRuleMode.ANNOUNCEMENT, { dismissible: false, ctaUrl: "https://citymarket.example/offer", ctaLabelEn: "See offer" }),
  rule(K.CUSTOMER, "up-1", AppExperienceRuleMode.MAINTENANCE, { startsAt: T0 + 2 * HOUR, endsAt: T0 + 3 * HOUR }),
  rule(K.MERCHANT, "mnt-1", AppExperienceRuleMode.MAINTENANCE, { blockNewWork: false, allowActiveWork: true }),
  rule(K.FREE_COURIER, "cs-1", AppExperienceRuleMode.COMING_SOON, { endsAt: null, countdownTo: T0 + 48 * HOUR }),
];

let base: { port: number; close: () => Promise<void> };

const req = (path: string, opts: { method?: string; headers?: Record<string, string> } = {}) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: base.port, method: opts.method ?? "GET", path, headers: opts.headers ?? {} }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        let body: any = null;
        try {
          body = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode!, headers: res.headers, body });
      });
    });
    r.on("error", reject);
    r.end();
  });

before(async () => {
  const app = createApp({
    db: fakeDb("down"),
    cache: {
      enabled: false,
      getJson: async () => null,
      setJson: async () => false,
      del: async () => false,
      setVersioned: async () => false,
      fenceAndDelete: async () => false,
      ping: async () => {},
      readThrough: async (_k: string, _t: number, loader: () => Promise<any>) => loader(),
      close: async () => {},
    } as any,
    clock: () => T0,
    repositories: {
      configs: { findAll: async () => [...configs.values()], findByKey: async (k: AppExperienceKey) => configs.get(k) ?? null } as any,
      rules: {
        findLiveByAppKey: async (k: AppExperienceKey, nowMs: number) =>
          rules.filter((r) => r.appKey === k && (r.endsAt === null || r.endsAt > nowMs)).sort((a, b) => a.startsAt - b.startsAt),
      } as any,
    },
    publicRateLimit: { max: 10_000, windowMs: 60_000 },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = { port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => server.close(() => r())) };
});
after(() => base.close());

const parsed = async (key: AppExperienceKey, query: string) => {
  const r = await req(`/public/app-config/${key}${query}`);
  assert.equal(r.status, 200, `${key}${query}`);
  const p = parsePublicAppConfigResponse(r.body, key);
  assert.ok(p, `client parser accepts ${key}${query}: ${JSON.stringify(r.body)}`);
  return p;
};

describe("client parser accepts every mode the endpoint produces", () => {
  test("NORMAL with announcement (non-dismissible, CTA) and upcoming maintenance", async () => {
    const p = await parsed(K.CUSTOMER, "?platform=android&version=1.0.0");
    assert.equal(p.effective.mode, "NORMAL");
    assert.equal(p.announcement?.ruleId, "ann-1");
    assert.equal(p.announcement?.dismissible, false);
    assert.equal(p.announcement?.content.ctaUrl, "https://citymarket.example/offer");
    assert.equal(p.upcoming[0]?.mode, "MAINTENANCE");
    assert.equal(p.nextTransitionAt, new Date(T0 + HOUR).toISOString());
    const v = evaluateAppExperience({ appKey: K.CUSTOMER, cache: createCacheRecord(p, { deviceNow: T0 }), deviceNow: T0 });
    assert.equal(v.announcement?.ruleId, "ann-1");
    assert.equal(v.blocking, false);
  });

  test("MAINTENANCE rule (web)", async () => {
    const p = await parsed(K.MERCHANT, "?platform=web");
    assert.equal(p.effective.mode, "MAINTENANCE");
    assert.equal(p.effective.source, "RULE");
    assert.equal(p.effective.blockNewWork, false);
    assert.equal(p.effective.content?.titleEn, "Title");
  });

  test("EMERGENCY (no content)", async () => {
    const p = await parsed(K.DELIVERY_OFFICE, "?platform=ios&version=1.0");
    assert.equal(p.effective.source, "EMERGENCY");
    assert.equal(p.effective.content, null);
    const v = evaluateAppExperience({ appKey: K.DELIVERY_OFFICE, cache: createCacheRecord(p, { deviceNow: T0 }), deviceNow: T0 });
    assert.equal(v.emergency, true);
  });

  test("FORCE_UPDATE per platform with the platform's store url; web never forced", async () => {
    const a = await parsed(K.COURIER, "?platform=android&version=1.9.0");
    assert.equal(a.effective.mode, "FORCE_UPDATE");
    assert.deepEqual(a.effective.forceUpdate, { platform: "android", minVersion: "2.0.0", latestVersion: "2.5.0", storeUrl: "https://play.google.com/store/apps/details?id=com.courier" });
    const i = await parsed(K.COURIER, "?platform=ios&version=2.9.9");
    assert.equal(i.effective.forceUpdate?.platform, "ios");
    assert.equal(i.effective.forceUpdate?.storeUrl, "https://apps.apple.com/app/id1");
    const ok = await parsed(K.COURIER, "?platform=android&version=2.0.0");
    assert.equal(ok.effective.mode, "NORMAL");
    const web = await parsed(K.COURIER, "?platform=web");
    assert.equal(web.effective.mode, "NORMAL");
    // Local re-evaluation after updating the app clears the cached gate
    const v = evaluateAppExperience({ appKey: K.COURIER, cache: createCacheRecord(a, { deviceNow: T0 }), deviceNow: T0, installedVersion: "2.0.0" });
    assert.equal(v.blocking, false);
  });

  test("COMING_SOON open-ended with countdown", async () => {
    const p = await parsed(K.FREE_COURIER, "?platform=android&version=1.0.0");
    assert.equal(p.effective.mode, "COMING_SOON");
    assert.equal(p.effective.endsAt, null);
    assert.equal(p.effective.content?.countdownTo, new Date(T0 + 48 * HOUR).toISOString());
  });
});

describe("CORS for cross-origin web apps", () => {
  test("ETag and Retry-After are exposed on the public config (and nothing else)", async () => {
    const r = await req(`/public/app-config/${K.MERCHANT}?platform=web`, { headers: { Origin: ORIGIN } });
    assert.equal(r.status, 200);
    assert.equal(r.headers["access-control-allow-origin"], ORIGIN);
    assert.equal(r.headers["access-control-expose-headers"], "ETag,Retry-After");
    assert.ok(r.headers["etag"]);
  });

  test("errors carry the same exposure (Retry-After readable on a 404/503 path too)", async () => {
    const r = await req(`/public/app-config/ADMIN`, { headers: { Origin: ORIGIN } });
    assert.equal(r.status, 404);
    assert.equal(r.headers["access-control-expose-headers"], "ETag,Retry-After");
  });

  test("preflight with the X-App-* request headers is allowed (headers reflected)", async () => {
    const r = await req(`/public/app-config/${K.MERCHANT}`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-app-key,x-platform,x-app-version,if-none-match" },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers["access-control-allow-origin"], ORIGIN);
    assert.equal(r.headers["access-control-allow-headers"], "x-app-key,x-platform,x-app-version,if-none-match");
  });
});
