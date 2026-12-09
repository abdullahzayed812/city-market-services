import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey, ClientPlatform } from "../../../enums/app-experience.enum.js";
import {
  APP_CONFIG_CACHE_SCHEMA,
  buildAppConfigPath,
  buildAppExperienceHeaders,
  cacheExpiresAt,
  createCacheRecord,
  decideGate,
  defaultAppExperienceView,
  evaluateAppExperience,
  failureBackoffMs,
  isAnnouncementVisible,
  isAppUnavailableResponse,
  isCacheValid,
  isForceUpdateSatisfied,
  matchesRoute,
  nextRefreshAt,
  nextWakeAt,
  parseAppConfigChangedEvent,
  parseCacheRecord,
  parsePublicAppConfig,
  parsePublicAppConfigResponse,
  parseRetryAfter,
  renewCacheRecord,
  sanitizeVersionParam,
  serializeCacheRecord,
  transitionFetchAt,
  announcementDismissalId,
} from "../client-config.js";
import { countdownParts, formatCountdown, localizeAnnouncement, localizeGateContent, normalizeAppExperienceLanguage } from "../client-text.js";
import { HOUR, MIN, SEC, T0, announcement, body, content, data, iso } from "./client-fixtures.js";

const C = AppExperienceKey.CUSTOMER;
const rec = (d: any, opts: { deviceNow?: number; etag?: string | null } = {}) =>
  createCacheRecord(parsePublicAppConfig(d)!, { deviceNow: opts.deviceNow ?? T0, etag: opts.etag ?? '"e1"' });
const view = (d: any, now: number, extra: { installedVersion?: string | null; dismissed?: string[]; deviceNow?: number } = {}) =>
  evaluateAppExperience({ appKey: d.appKey ?? C, cache: rec(d, { deviceNow: extra.deviceNow }), deviceNow: now, installedVersion: extra.installedVersion, dismissed: extra.dismissed });

// ---------------------------------------------------------------------------
describe("parsePublicAppConfig: accepts every mode the server produces", () => {
  for (const [mode, source] of [
    ["NORMAL", "DEFAULT"],
    ["MAINTENANCE", "RULE"],
    ["COMING_SOON", "RULE"],
    ["MAINTENANCE", "EMERGENCY"],
    ["COMING_SOON", "EMERGENCY"],
    ["FORCE_UPDATE", "FORCE_UPDATE"],
  ] as const) {
    test(`${mode} / ${source}`, () => {
      const d = data({ mode, source, content: source === "EMERGENCY" ? null : undefined, endsAt: source === "EMERGENCY" ? null : undefined });
      if (source === "EMERGENCY") d.effective.ruleId = null;
      const p = parsePublicAppConfig(d);
      assert.ok(p, "parsed");
      assert.equal(p.effective.mode, mode);
      assert.equal(p.effective.source, source);
      assert.equal(p.effective.blocking, mode !== "NORMAL");
    });
  }

  test("announcement and upcoming are parsed; ANNOUNCEMENT is never an effective mode", () => {
    const d = data({ announcement: announcement(), upcoming: [{ ruleId: "u1", mode: "ANNOUNCEMENT", startsAt: iso(T0 + HOUR), endsAt: null }] });
    const p = parsePublicAppConfig(d)!;
    assert.equal(p.announcement?.ruleId, "ann-1");
    assert.equal(p.announcement?.dismissible, true);
    assert.equal(p.upcoming[0].mode, "ANNOUNCEMENT");
    assert.equal(parsePublicAppConfig({ ...d, effective: { ...d.effective, mode: "ANNOUNCEMENT" } }), null);
  });

  test("unknown fields are dropped (never copied into the result)", () => {
    const d = data({ mode: "MAINTENANCE" });
    d.emergencyReason = "secret";
    d.effective.adminNote = "secret";
    d.effective.content.internal = "secret";
    const p = parsePublicAppConfig(d)!;
    assert.ok(!JSON.stringify(p).includes("secret"));
  });

  test("envelope: only {success:true, data}", () => {
    assert.ok(parsePublicAppConfigResponse(body(data())));
    assert.equal(parsePublicAppConfigResponse({ success: false, message: "app_config_unavailable" }), null);
    assert.equal(parsePublicAppConfigResponse(data()), null);
    assert.equal(parsePublicAppConfigResponse(null), null);
    assert.equal(parsePublicAppConfigResponse("x"), null);
  });

  test("expected app key: another app's config is rejected", () => {
    assert.ok(parsePublicAppConfig(data(), C));
    assert.equal(parsePublicAppConfig(data(), AppExperienceKey.MERCHANT), null);
  });

  test("refreshIntervalSeconds: missing/bad → 300, clamped to [30, 3600]", () => {
    assert.equal(parsePublicAppConfig({ ...data(), refreshIntervalSeconds: undefined })!.refreshIntervalSeconds, 300);
    assert.equal(parsePublicAppConfig({ ...data(), refreshIntervalSeconds: -5 })!.refreshIntervalSeconds, 300);
    assert.equal(parsePublicAppConfig({ ...data(), refreshIntervalSeconds: 1 })!.refreshIntervalSeconds, 30);
    assert.equal(parsePublicAppConfig({ ...data(), refreshIntervalSeconds: 999_999 })!.refreshIntervalSeconds, 3600);
  });
});

describe("parsePublicAppConfig: rejects invalid or incomplete responses", () => {
  const bad: [string, (d: any) => void][] = [
    ["unknown mode", (d) => (d.effective.mode = "PARTY")],
    ["unknown source", (d) => (d.effective.source = "ADMIN")],
    ["missing effective", (d) => delete d.effective],
    ["blocking inconsistent with mode", (d) => (d.effective.blocking = true)],
    ["blocking not boolean", (d) => (d.effective.blocking = "false")],
    ["blockNewWork missing", (d) => delete d.effective.blockNewWork],
    ["allowActiveWork null", (d) => (d.effective.allowActiveWork = null)],
    ["unknown appKey", (d) => (d.appKey = "ADMIN")],
    ["lower-case appKey", (d) => (d.appKey = "customer")],
    ["serverTime without zone", (d) => (d.serverTime = "2030-03-01T12:00:00")],
    ["serverTime garbage", (d) => (d.serverTime = "yesterday")],
    ["nextTransitionAt garbage", (d) => (d.nextTransitionAt = "soon")],
    ["maxStaleSeconds negative", (d) => (d.maxStaleSeconds = -1)],
    ["maxStaleSeconds missing", (d) => delete d.maxStaleSeconds],
    ["maxStaleSeconds fractional", (d) => (d.maxStaleSeconds = 1.5)],
    ["configVersion string", (d) => (d.configVersion = "3")],
    ["upcoming not array", (d) => (d.upcoming = {})],
    ["upcoming bad mode", (d) => (d.upcoming = [{ ruleId: "x", mode: "FORCE_UPDATE", startsAt: iso(T0), endsAt: null }])],
    ["announcement without content", (d) => (d.announcement = { ...announcement(), content: null })],
    ["announcement dismissible missing", (d) => (d.announcement = { ...announcement(), dismissible: undefined })],
    ["content field not a string", (d) => (d.effective.content = { ...content(), titleEn: 5 })],
  ];
  for (const [name, mutate] of bad) {
    test(name, () => {
      const d = data({ mode: name.includes("content") ? "MAINTENANCE" : "NORMAL" });
      mutate(d);
      assert.equal(parsePublicAppConfig(d), null);
    });
  }

  test("FORCE_UPDATE without forceUpdate data, or forceUpdate on another mode", () => {
    const a = data({ mode: "FORCE_UPDATE" });
    a.effective.forceUpdate = null;
    assert.equal(parsePublicAppConfig(a), null);
    const b = data({ mode: "NORMAL", forceUpdate: { platform: "android", minVersion: "2.0.0", latestVersion: null, storeUrl: null } });
    assert.equal(parsePublicAppConfig(b), null);
    const c = data({ mode: "FORCE_UPDATE", forceUpdate: { platform: "web", minVersion: "2.0.0", latestVersion: null, storeUrl: null } });
    assert.equal(parsePublicAppConfig(c), null);
  });

  test("non-objects", () => {
    for (const v of [null, undefined, 1, "x", [], true]) assert.equal(parsePublicAppConfig(v), null);
  });
});

// ---------------------------------------------------------------------------
describe("cache records", () => {
  test("round trip, skew from serverTime", () => {
    const r = rec(data({ serverTime: T0 + 5 * SEC }), { deviceNow: T0 });
    assert.equal(r.skewMs, 5 * SEC);
    assert.equal(r.schema, APP_CONFIG_CACHE_SCHEMA);
    const back = parseCacheRecord(serializeCacheRecord(r), C, T0);
    assert.deepEqual(back, r);
  });

  test("corrupt, other-key, wrong-schema, future-dated or invalid config → discarded", () => {
    const r = rec(data());
    assert.equal(parseCacheRecord("{not json", C), null);
    assert.equal(parseCacheRecord(serializeCacheRecord(r), AppExperienceKey.MERCHANT), null);
    assert.equal(parseCacheRecord({ ...r, schema: 99 }, C), null);
    assert.equal(parseCacheRecord({ ...r, fetchedAt: "x" }, C), null);
    assert.equal(parseCacheRecord({ ...r, skewMs: NaN }, C), null);
    assert.equal(parseCacheRecord({ ...r, config: { ...r.config, effective: { ...r.config.effective, mode: "X" } } }, C), null);
    assert.equal(parseCacheRecord({ ...r, fetchedAt: T0 + 10 * HOUR }, C, T0), null);
    assert.equal(parseCacheRecord(null, C), null);
  });

  test("304 renews fetchedAt only", () => {
    const r = rec(data({ mode: "MAINTENANCE" }));
    const n = renewCacheRecord(r, T0 + HOUR);
    assert.equal(n.fetchedAt, T0 + HOUR);
    assert.deepEqual(n.config, r.config);
    assert.equal(n.skewMs, r.skewMs);
  });
});

describe("expiry: earliest of fetchedAt+maxStale, endsAt (RULE), nextTransitionAt (RULE/DEFAULT)", () => {
  test("maxStaleSeconds bounds every mode", () => {
    const r = rec(data({ mode: "NORMAL", maxStaleSeconds: 600 }));
    assert.equal(cacheExpiresAt(r), T0 + 600 * SEC);
    assert.ok(isCacheValid(r, T0 + 600 * SEC - 1));
    assert.ok(!isCacheValid(r, T0 + 600 * SEC), "exclusive at the boundary");
  });

  test("RULE block: endsAt wins when earlier", () => {
    const r = rec(data({ mode: "MAINTENANCE", endsAt: T0 + 30 * MIN, maxStaleSeconds: 86_400 }));
    assert.equal(cacheExpiresAt(r), T0 + 30 * MIN);
  });

  test("nextTransitionAt wins when earliest (RULE and DEFAULT sources)", () => {
    const r = rec(data({ mode: "MAINTENANCE", endsAt: T0 + 2 * HOUR, nextTransitionAt: T0 + 10 * MIN }));
    assert.equal(cacheExpiresAt(r), T0 + 10 * MIN);
    const n = rec(data({ mode: "NORMAL", nextTransitionAt: T0 + 20 * MIN }));
    assert.equal(cacheExpiresAt(n), T0 + 20 * MIN);
  });

  test("maxStale wins when earliest", () => {
    const r = rec(data({ mode: "MAINTENANCE", endsAt: T0 + 5 * HOUR, nextTransitionAt: T0 + 5 * HOUR, maxStaleSeconds: 60 }));
    assert.equal(cacheExpiresAt(r), T0 + 60 * SEC);
  });

  test("EMERGENCY and FORCE_UPDATE: a rule edge does not end them (maxStale only)", () => {
    const e = data({ mode: "MAINTENANCE", source: "EMERGENCY", content: null, endsAt: null, nextTransitionAt: T0 + 5 * MIN });
    e.effective.ruleId = null;
    assert.equal(cacheExpiresAt(rec(e)), T0 + 86_400 * SEC);
    const f = data({ mode: "FORCE_UPDATE", nextTransitionAt: T0 + 5 * MIN, maxStaleSeconds: 604_800 });
    assert.equal(cacheExpiresAt(rec(f)), T0 + 604_800 * SEC);
  });

  test("open-ended RULE (endsAt null) → maxStale", () => {
    const r = rec(data({ mode: "COMING_SOON", endsAt: null, maxStaleSeconds: 86_400 }));
    assert.equal(cacheExpiresAt(r), T0 + 86_400 * SEC);
  });

  test("server instants are skew-corrected to device time", () => {
    // Device clock 10 min behind the server: the server's endsAt T0+30m is device T0+20m
    const r = rec(data({ mode: "MAINTENANCE", serverTime: T0 + 10 * MIN, endsAt: T0 + 30 * MIN }), { deviceNow: T0 });
    assert.equal(cacheExpiresAt(r), T0 + 20 * MIN);
  });

  test("zero maxStale (rule ending now) is immediately expired", () => {
    const r = rec(data({ mode: "MAINTENANCE", maxStaleSeconds: 0 }));
    assert.ok(!isCacheValid(r, T0));
  });
});

// ---------------------------------------------------------------------------
describe("evaluateAppExperience", () => {
  test("no cache → NORMAL default (fail open)", () => {
    const v = evaluateAppExperience({ appKey: C, cache: null, deviceNow: T0 });
    assert.deepEqual(v, defaultAppExperienceView(C));
    assert.equal(v.blocking, false);
    assert.equal(v.origin, "default");
  });

  test("valid MAINTENANCE cache is shown, then disappears exactly at expiry", () => {
    const d = data({ mode: "MAINTENANCE", endsAt: T0 + HOUR });
    const before = view(d, T0 + HOUR - 1);
    assert.equal(before.gate, "MAINTENANCE");
    assert.equal(before.blocking, true);
    assert.equal(before.blockNewWork, true);
    assert.equal(before.endsAt, T0 + HOUR);
    const after = view(d, T0 + HOUR);
    assert.equal(after.blocking, false);
    assert.equal(after.origin, "default");
  });

  test("blocked → unblocked and unblocked → blocked by successive answers", () => {
    const blocked = view(data({ mode: "COMING_SOON" }), T0);
    assert.equal(blocked.gate, "COMING_SOON");
    const open = view(data({ mode: "NORMAL" }), T0);
    assert.equal(open.gate, "NONE");
    assert.equal(open.origin, "config");
  });

  test("EMERGENCY: emergency flag, no content", () => {
    const d = data({ mode: "MAINTENANCE", source: "EMERGENCY", content: null, endsAt: null });
    d.effective.ruleId = null;
    const v = view(d, T0);
    assert.equal(v.emergency, true);
    assert.equal(v.content, null);
    assert.equal(v.gate, "MAINTENANCE");
  });

  test("cache of another app key is never used", () => {
    const r = rec(data({ mode: "MAINTENANCE" }));
    const v = evaluateAppExperience({ appKey: AppExperienceKey.FREE_COURIER, cache: r, deviceNow: T0 });
    assert.equal(v.blocking, false);
    assert.equal(v.appKey, AppExperienceKey.FREE_COURIER);
  });

  test("upcoming rules are never applied locally", () => {
    const d = data({ mode: "NORMAL", upcoming: [{ ruleId: "u", mode: "MAINTENANCE", startsAt: iso(T0 + MIN), endsAt: null }], nextTransitionAt: T0 + MIN });
    assert.equal(view(d, T0 + 30 * SEC).blocking, false);
    // After the transition the cache is expired → still NORMAL (a fetch decides)
    assert.equal(view(d, T0 + 2 * MIN).blocking, false);
  });
});

describe("force update", () => {
  const fu = (minVersion: string, platform = "android") => data({ mode: "FORCE_UPDATE", maxStaleSeconds: 604_800, forceUpdate: { platform, minVersion, latestVersion: "9.0.0", storeUrl: "https://store/x" } });

  test("installed below min → FORCE_UPDATE with store url; at/above min → cleared at once", () => {
    const below = view(fu("2.0.0"), T0, { installedVersion: "1.9.9" });
    assert.equal(below.gate, "FORCE_UPDATE");
    assert.equal(below.forceUpdate?.storeUrl, "https://store/x");
    assert.equal(below.blockNewWork, false);
    assert.equal(below.allowActiveWork, true);
    assert.equal(view(fu("2.0.0"), T0, { installedVersion: "2.0.0" }).blocking, false);
    assert.equal(view(fu("2.0.0"), T0, { installedVersion: "2.0.1" }).blocking, false);
  });

  test("unknown or invalid installed version keeps the cached decision", () => {
    assert.equal(view(fu("2.0.0"), T0, { installedVersion: null }).gate, "FORCE_UPDATE");
    assert.equal(view(fu("2.0.0"), T0, { installedVersion: "banana" }).gate, "FORCE_UPDATE");
  });

  test("version comparison: numeric not lexical, pre-releases below the release, v-prefix, missing parts", () => {
    const f = { platform: ClientPlatform.ANDROID as const, minVersion: "1.10.0", latestVersion: null, storeUrl: null };
    assert.equal(isForceUpdateSatisfied(f, "1.9.9"), false);
    assert.equal(isForceUpdateSatisfied(f, "1.10"), true);
    assert.equal(isForceUpdateSatisfied(f, "v1.10.0"), true);
    assert.equal(isForceUpdateSatisfied(f, "1.10.0-beta.1"), false);
    assert.equal(isForceUpdateSatisfied({ ...f, platform: ClientPlatform.IOS, minVersion: "2" }, "1.99.99"), false);
    assert.equal(isForceUpdateSatisfied({ ...f, minVersion: "1.0" }, "1.0"), true);
  });

  test("iOS store url is kept as sent for the platform", () => {
    const v = view(fu("3.0.0", "ios"), T0, { installedVersion: "2.0" });
    assert.equal(v.forceUpdate?.platform, "ios");
  });
});

describe("announcements", () => {
  const withAnn = (over: Record<string, unknown> = {}, mode: any = "NORMAL") => data({ mode, announcement: announcement(over) });

  test("visible inside its window while not blocked", () => {
    assert.equal(view(withAnn(), T0).announcement?.ruleId, "ann-1");
  });

  test("hidden while blocked; data kept, shown again when unblocked", () => {
    const blocked = view(withAnn({}, "MAINTENANCE"), T0);
    assert.equal(blocked.announcement, null);
    assert.equal(view(withAnn({}, "NORMAL"), T0).announcement?.ruleId, "ann-1");
  });

  test("window edges: start inclusive, end exclusive (server time)", () => {
    const d = withAnn({ startsAt: iso(T0 + MIN), endsAt: iso(T0 + 2 * MIN) });
    // nextTransitionAt null here: the cache stays valid, the window alone decides
    assert.equal(view(d, T0 + MIN - 1).announcement, null);
    assert.equal(view(d, T0 + MIN).announcement?.ruleId, "ann-1");
    assert.equal(view(d, T0 + 2 * MIN - 1).announcement?.ruleId, "ann-1");
    assert.equal(view(d, T0 + 2 * MIN).announcement, null);
  });

  test("dismissal by ruleId only for dismissible announcements", () => {
    assert.equal(announcementDismissalId(announcement()), "ann-1");
    assert.equal(view(withAnn(), T0, { dismissed: ["ann-1"] }).announcement, null);
    assert.equal(view(withAnn(), T0, { dismissed: ["other"] }).announcement?.ruleId, "ann-1");
    assert.equal(view(withAnn({ dismissible: false }), T0, { dismissed: ["ann-1"] }).announcement?.ruleId, "ann-1");
    // A new rule (new id) shows again after an older one was dismissed
    assert.equal(view(withAnn({ ruleId: "ann-2" }), T0, { dismissed: ["ann-1"] }).announcement?.ruleId, "ann-2");
  });

  test("isAnnouncementVisible accepts a Set", () => {
    assert.equal(isAnnouncementVisible(announcement() as any, { blocking: false, deviceNow: T0, skewMs: 0, dismissed: new Set(["ann-1"]) }), false);
  });
});

// ---------------------------------------------------------------------------
describe("scheduling", () => {
  test("failure backoff doubles, caps at 5 min; Retry-After wins when longer", () => {
    assert.equal(failureBackoffMs(1), 15 * SEC);
    assert.equal(failureBackoffMs(2), 30 * SEC);
    assert.equal(failureBackoffMs(3), 60 * SEC);
    assert.equal(failureBackoffMs(10), 5 * MIN);
    assert.equal(failureBackoffMs(1, 30), 30 * SEC);
    assert.equal(failureBackoffMs(5, 30), 4 * MIN);
    assert.equal(failureBackoffMs(1, 999_999), 60 * MIN);
  });

  test("next refresh: interval after success (with jitter), transition fetched after it happens", () => {
    const r = rec(data({ refreshIntervalSeconds: 300 }));
    assert.equal(nextRefreshAt({ cache: r, lastAttemptAt: T0, failures: 0, random: 0.5 }), T0 + 300 * SEC);
    assert.equal(nextRefreshAt({ cache: r, lastAttemptAt: T0, failures: 0, random: 0 }), T0 + 270 * SEC);
    assert.equal(nextRefreshAt({ cache: r, lastAttemptAt: T0, failures: 0, random: 0.999999 }) <= T0 + 330 * SEC, true);
    const t = rec(data({ nextTransitionAt: T0 + 2 * MIN }));
    assert.equal(transitionFetchAt(t), T0 + 2 * MIN + SEC);
    assert.equal(nextRefreshAt({ cache: t, lastAttemptAt: T0, failures: 0, random: 0.5 }), T0 + 2 * MIN + SEC);
    // Already asked after the transition: back to the interval
    assert.equal(nextRefreshAt({ cache: t, lastAttemptAt: T0 + 3 * MIN, failures: 0, random: 0.5 }), T0 + 8 * MIN);
    assert.equal(nextRefreshAt({ cache: null, lastAttemptAt: null, failures: 0 }), -Infinity);
  });

  test("next wake: never later than 60 s, never earlier than 250 ms, includes expiry", () => {
    const r = rec(data({ mode: "MAINTENANCE", endsAt: T0 + 10 * SEC }));
    assert.equal(nextWakeAt({ cache: r, lastAttemptAt: T0, failures: 0, deviceNow: T0 }), T0 + 10 * SEC);
    assert.equal(nextWakeAt({ cache: rec(data()), lastAttemptAt: T0, failures: 0, deviceNow: T0 }), T0 + 60 * SEC);
    assert.equal(nextWakeAt({ cache: null, lastAttemptAt: null, failures: 0, deviceNow: T0 }), T0 + 250);
  });

  test("next wake includes announcement window edges", () => {
    const r = rec(data({ announcement: announcement({ startsAt: iso(T0 + 20 * SEC), endsAt: iso(T0 + 40 * SEC) }) }));
    assert.equal(nextWakeAt({ cache: r, lastAttemptAt: T0, failures: 0, deviceNow: T0 }), T0 + 20 * SEC);
    assert.equal(nextWakeAt({ cache: r, lastAttemptAt: T0, failures: 0, deviceNow: T0 + 25 * SEC }), T0 + 40 * SEC);
  });
});

// ---------------------------------------------------------------------------
describe("requests", () => {
  test("config path: platform and version; web never sends a version", () => {
    assert.equal(buildAppConfigPath(C, { platform: ClientPlatform.ANDROID, version: "1.4.0" }), "/marketing/public/app-config/CUSTOMER?platform=android&version=1.4.0");
    assert.equal(buildAppConfigPath(C, { platform: ClientPlatform.WEB, version: "1.4.0" }), "/marketing/public/app-config/CUSTOMER?platform=web");
    assert.equal(buildAppConfigPath(AppExperienceKey.FREE_COURIER, { platform: ClientPlatform.IOS, version: "2.0 beta" }), "/marketing/public/app-config/FREE_COURIER?platform=ios");
  });

  test("version param: values the server would refuse are dropped", () => {
    assert.equal(sanitizeVersionParam(" 1.2.3 "), "1.2.3");
    assert.equal(sanitizeVersionParam("x".repeat(65)), null);
    assert.equal(sanitizeVersionParam("1.0\u0000"), null);
    assert.equal(sanitizeVersionParam(""), null);
    assert.equal(sanitizeVersionParam(3), null);
  });

  test("headers: X-App-Key, X-Platform, X-App-Version (when valid)", () => {
    assert.deepEqual(buildAppExperienceHeaders({ appKey: C, platform: ClientPlatform.ANDROID, version: "1.0" }), { "X-App-Key": "CUSTOMER", "X-Platform": "android", "X-App-Version": "1.0" });
    assert.deepEqual(buildAppExperienceHeaders({ appKey: AppExperienceKey.MERCHANT, platform: ClientPlatform.WEB }), { "X-App-Key": "MERCHANT", "X-Platform": "web" });
  });

  test("Retry-After: seconds or HTTP date; garbage → null", () => {
    assert.equal(parseRetryAfter("30", T0), 30);
    assert.equal(parseRetryAfter(45, T0), 45);
    assert.equal(parseRetryAfter(new Date(T0 + 90 * SEC).toUTCString(), T0), 90);
    assert.equal(parseRetryAfter("soon", T0), null);
    assert.equal(parseRetryAfter(null, T0), null);
  });

  test("app_unavailable: only 503 with that exact code", () => {
    assert.equal(isAppUnavailableResponse(503, { success: false, message: "app_unavailable" }), true);
    assert.equal(isAppUnavailableResponse(503, { success: false, message: "app_config_unavailable" }), false);
    assert.equal(isAppUnavailableResponse(503, { success: false, message: "service_unavailable" }), false);
    assert.equal(isAppUnavailableResponse(503, "<html>"), false);
    assert.equal(isAppUnavailableResponse(500, { message: "app_unavailable" }), false);
    assert.equal(isAppUnavailableResponse(429, { message: "app_unavailable" }), false);
  });
});

describe("APP_CONFIG_CHANGED payload", () => {
  test("valid payloads (with and without trigger)", () => {
    assert.deepEqual(parseAppConfigChangedEvent({ appKey: "COURIER", configVersion: 4, eventId: "ev-1" }), { appKey: "COURIER", configVersion: 4, eventId: "ev-1" });
    assert.equal(parseAppConfigChangedEvent({ appKey: "COURIER", configVersion: 4, eventId: "ev-1", trigger: "SCHEDULE" })?.trigger, "SCHEDULE");
    assert.equal(parseAppConfigChangedEvent({ appKey: "COURIER", configVersion: 4, eventId: "ev-1", trigger: "X" })?.trigger, undefined);
  });
  test("malformed payloads are ignored", () => {
    for (const p of [null, "x", {}, { appKey: "ADMIN", configVersion: 1, eventId: "e" }, { appKey: "COURIER", configVersion: 0, eventId: "e" }, { appKey: "COURIER", configVersion: 1.5, eventId: "e" }, { appKey: "COURIER", configVersion: 1, eventId: "bad id!" }, { appKey: "COURIER", configVersion: 1 }]) {
      assert.equal(parseAppConfigChangedEvent(p), null, JSON.stringify(p));
    }
  });
});

// ---------------------------------------------------------------------------
describe("route allowlists and gate decision", () => {
  test("route names match exactly", () => {
    assert.ok(matchesRoute("OrderDetails", "OrderDetails"));
    assert.ok(!matchesRoute("OrderDetails", "OrderDetailsX"));
    assert.ok(!matchesRoute("OrderDetails", null));
  });
  test("path patterns: literals, :params, trailing *", () => {
    assert.ok(matchesRoute("/orders", "/orders"));
    assert.ok(matchesRoute("/orders", "/orders/"));
    assert.ok(matchesRoute("/orders", "/orders?page=2"));
    assert.ok(!matchesRoute("/orders", "/orders/5"));
    assert.ok(matchesRoute("/orders/:orderId", "/orders/5"));
    assert.ok(matchesRoute("/orders/:orderId/proposals", "/orders/5/proposals"));
    assert.ok(!matchesRoute("/orders/:orderId", "/orders"));
    assert.ok(matchesRoute("/deliveries/*", "/deliveries"));
    assert.ok(matchesRoute("/deliveries/*", "/deliveries/a/b"));
    assert.ok(!matchesRoute("/orders", "/"));
  });
  test("decideGate", () => {
    const list = ["Orders", "OrderDetails"];
    assert.deepEqual(decideGate({ blocking: false, allowActiveWork: true }, "Home", list), { blocked: false, limited: false, canOpenActiveWork: false });
    assert.deepEqual(decideGate({ blocking: true, allowActiveWork: true }, "Home", list), { blocked: true, limited: false, canOpenActiveWork: true });
    assert.deepEqual(decideGate({ blocking: true, allowActiveWork: true }, "OrderDetails", list), { blocked: false, limited: true, canOpenActiveWork: true });
    assert.deepEqual(decideGate({ blocking: true, allowActiveWork: false }, "OrderDetails", list), { blocked: true, limited: false, canOpenActiveWork: false });
    assert.deepEqual(decideGate({ blocking: true, allowActiveWork: true }, "Login", []), { blocked: true, limited: false, canOpenActiveWork: false });
  });
});

describe("localized text", () => {
  test("language normalisation (Arabic default)", () => {
    assert.equal(normalizeAppExperienceLanguage("ar-EG"), "ar");
    assert.equal(normalizeAppExperienceLanguage("en-US"), "en");
    assert.equal(normalizeAppExperienceLanguage(null), "ar");
  });
  test("rule content in the requested language, falling back to the other, then built-in", () => {
    const v = { gate: "MAINTENANCE" as const, emergency: false, content: content() as any };
    assert.equal(localizeGateContent(v, "ar").title, "صيانة");
    assert.equal(localizeGateContent(v, "en").title, "Maintenance");
    const onlyAr = { ...v, content: content({ titleEn: null, bodyEn: "" }) };
    assert.equal(localizeGateContent(onlyAr, "en").title, "صيانة");
    assert.equal(localizeGateContent(onlyAr, "en").body, "نعود قريباً");
    const none = { ...v, content: content({ titleAr: null, titleEn: null, bodyAr: null, bodyEn: null }) };
    assert.equal(localizeGateContent(none, "en").title, "We'll be right back");
  });
  test("emergency and force update always use built-in text in both languages", () => {
    assert.equal(localizeGateContent({ gate: "MAINTENANCE", emergency: true, content: null }, "ar").title, "غير متاح مؤقتاً");
    assert.equal(localizeGateContent({ gate: "MAINTENANCE", emergency: true, content: null }, "en").title, "Temporarily unavailable");
    assert.equal(localizeGateContent({ gate: "FORCE_UPDATE", emergency: false, content: content() as any }, "en").title, "Update required");
    assert.equal(localizeGateContent({ gate: "COMING_SOON", emergency: false, content: null }, "ar").title, "قريباً");
  });
  test("CTA label defaults when only a URL is given", () => {
    const l = localizeGateContent({ gate: "MAINTENANCE", emergency: false, content: content({ ctaUrl: "https://x" }) as any }, "en");
    assert.equal(l.ctaUrl, "https://x");
    assert.equal(l.ctaLabel, "Learn more");
  });
  test("announcement text; empty → null", () => {
    assert.equal(localizeAnnouncement(content() as any, "en")?.title, "Maintenance");
    assert.equal(localizeAnnouncement(content({ titleAr: null, titleEn: null, bodyAr: null, bodyEn: null }) as any, "en"), null);
  });
  test("countdown", () => {
    assert.deepEqual(countdownParts(T0 + 90_061 * SEC, T0), { days: 1, hours: 1, minutes: 1, seconds: 1 });
    assert.equal(countdownParts(T0, T0), null);
    assert.equal(formatCountdown({ days: 1, hours: 2, minutes: 3, seconds: 4 }, "en"), "1d 2h 3m");
    assert.equal(formatCountdown({ days: 0, hours: 0, minutes: 0, seconds: 9 }, "en"), "9s");
    assert.equal(formatCountdown({ days: 0, hours: 0, minutes: 5, seconds: 9 }, "ar"), "5د");
  });
});

describe("time zones and DST: everything is absolute time", () => {
  test("instants with offsets across a DST change compare as UTC", () => {
    // 2030-03-31 is the EU DST switch; +01:00 / +02:00 offsets denote the same UTC instants
    const end = Date.parse("2030-03-31T01:00:00.000Z");
    const d = data({ mode: "MAINTENANCE", serverTime: end - HOUR });
    d.effective.endsAt = "2030-03-31T03:00:00+02:00"; // = 01:00Z
    const r = createCacheRecord(parsePublicAppConfig(d)!, { deviceNow: end - HOUR, etag: null });
    assert.equal(cacheExpiresAt(r), end);
    assert.equal(evaluateAppExperience({ appKey: C, cache: r, deviceNow: end - 1 }).blocking, true);
    assert.equal(evaluateAppExperience({ appKey: C, cache: r, deviceNow: end }).blocking, false);
  });
  test("local Date methods are never used (same answer whatever process.env.TZ is)", () => {
    const end = Date.parse("2030-10-27T01:30:00Z");
    const r = rec(data({ mode: "MAINTENANCE", serverTime: end - HOUR, endsAt: end }), { deviceNow: end - HOUR });
    assert.equal(cacheExpiresAt(r), end);
  });
});
