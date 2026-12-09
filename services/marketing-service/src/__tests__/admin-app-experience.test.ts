import "./helpers/env";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import {
  AdminPermission,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleStatus,
  EventType,
  resolveAppExperience,
} from "@city-market/shared";
import { appConfigSnapshotKey, MAX_STALE_SECONDS, SNAPSHOT_TTL_SECONDS } from "../application/services/public-app-config.service";
import { AuditAction, AuditEntityType } from "../core/entities/app-experience-admin.entity";
import { NoCache } from "../infrastructure/cache/redis-cache";
import { MAX_LIVE_RULES } from "../infrastructure/repositories/app-experience-rule.repository";
import { requireAnyPermission } from "../presentation/middlewares/access.middleware";
import { Admin, ALL_KEYS, HOUR, Harness, makeAdmin, MIN, serviceToken, startHarness, T0 } from "./helpers/admin-world";

// MEM P1-06: the App Experience admin API, end to end through the real Express app, the real
// auth-service permission verifier (auth-service itself faked behind fetch), and in-memory
// repositories with real transaction semantics (undo log, per-app row locks).

const { APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE, MARKETING_MANAGE, COUPONS_MANAGE, ADS_PAYMENTS, ADMIN_PERMISSIONS_MANAGE } = AdminPermission;
const ALL_PERMS = Object.values(AdminPermission);
const iso = (ms: number) => new Date(ms).toISOString();
const REASON = "Payment provider outage, incident OPS-4711";

let h: Harness;
let control: Admin; // APP_CONTROL only
let emergency: Admin; // APP_EMERGENCY only

const setup = (opts?: Parameters<typeof startHarness>[0]) => {
  beforeEach(async () => {
    h = await startHarness(opts);
    control = makeAdmin(h.auth, [APP_CONTROL]);
    emergency = makeAdmin(h.auth, [APP_EMERGENCY]);
  });
  afterEach(() => h.close());
};

const announcement = (over: Record<string, unknown> = {}) => ({
  mode: "ANNOUNCEMENT",
  titleAr: "إعلان",
  titleEn: "Notice",
  bodyAr: "نص الإعلان",
  bodyEn: "Notice body",
  startsAt: iso(T0 - HOUR),
  endsAt: iso(T0 + HOUR),
  ...over,
});
const maintenance = (over: Record<string, unknown> = {}) => announcement({ mode: "MAINTENANCE", titleEn: "Maintenance", ...over });
const comingSoon = (over: Record<string, unknown> = {}) => announcement({ mode: "COMING_SOON", titleEn: "Coming soon", ...over });

const createRule = async (appKey: AppExperienceKey, body: Record<string, unknown>, who = control) => {
  const r = await h.call("POST", `/admin/app-experience/${appKey}/rules`, { token: who.token, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data.rule;
};
const publicCfg = (appKey: AppExperienceKey, q = "") => h.call("GET", `/public/app-config/${appKey}${q}`);

// Every endpoint, with a body that is valid for it, and the permission it needs ("read" = either)
const RULE_ID = "00000000-0000-4000-8000-000000000001";
const endpoints = (appKey = AppExperienceKey.CUSTOMER) =>
  [
    { method: "GET", path: `/admin/app-experience`, need: "read" },
    { method: "GET", path: `/admin/app-experience/${appKey}`, need: "read" },
    { method: "PUT", path: `/admin/app-experience/${appKey}`, need: APP_CONTROL, body: { latestVersionAndroid: "1.0.0" } },
    { method: "POST", path: `/admin/app-experience/${appKey}/emergency`, need: APP_EMERGENCY, body: { mode: "MAINTENANCE", reason: REASON } },
    { method: "DELETE", path: `/admin/app-experience/${appKey}/emergency`, need: APP_EMERGENCY, body: { reason: REASON } },
    { method: "GET", path: `/admin/app-experience/${appKey}/audit`, need: "read" },
    { method: "GET", path: `/admin/app-experience/${appKey}/history`, need: "read" },
    { method: "GET", path: `/admin/app-experience/${appKey}/preview`, need: "read" },
    { method: "GET", path: `/admin/app-experience/${appKey}/rules`, need: "read" },
    { method: "POST", path: `/admin/app-experience/${appKey}/rules`, need: APP_CONTROL, body: announcement() },
    { method: "GET", path: `/admin/app-experience/${appKey}/rules/${RULE_ID}`, need: "read" },
    { method: "PUT", path: `/admin/app-experience/${appKey}/rules/${RULE_ID}`, need: APP_CONTROL, body: { priority: 1 } },
    { method: "DELETE", path: `/admin/app-experience/${appKey}/rules/${RULE_ID}`, need: APP_CONTROL },
    { method: "POST", path: `/admin/app-experience/${appKey}/rules/${RULE_ID}/schedule`, need: APP_CONTROL },
    { method: "GET", path: `/admin/app-experience/${appKey}/rules/${RULE_ID}/audit`, need: "read" },
  ] as { method: string; path: string; need: AdminPermission | "read"; body?: unknown }[];

const allows = (need: AdminPermission | "read", perms: AdminPermission[]) =>
  need === "read" ? perms.includes(APP_CONTROL) || perms.includes(APP_EMERGENCY) : perms.includes(need);

// ===========================================================================

describe("authorization", () => {
  setup();

  test("no token → 401 on every endpoint; nothing written", async () => {
    for (const e of endpoints()) {
      const r = await h.call(e.method, e.path, { body: e.body });
      assert.equal(r.status, 401, `${e.method} ${e.path}`);
    }
    assert.equal(h.store.audit.length, 0);
    assert.equal(h.auth.calls.length, 0);
  });

  test("service tokens (any scope, marketing and admin included) → 403 on every endpoint", async () => {
    for (const scope of ["marketing", "admin", "order", "delivery", "catalog"]) {
      for (const e of endpoints()) {
        const r = await h.call(e.method, e.path, { token: serviceToken(scope), body: e.body });
        assert.equal(r.status, 403, `${scope} ${e.method} ${e.path}`);
        assert.equal(r.body.message, "insufficient_permissions");
      }
    }
    assert.equal(h.auth.calls.length, 0, "auth-service is never asked about a service token");
  });

  test("non-ADMIN users → 403 even with a forged perms claim", async () => {
    for (const role of ["CUSTOMER", "VENDOR", "DELIVERY", "DELIVERY_OFFICE"]) {
      const u = makeAdmin(h.auth, ALL_PERMS, ALL_PERMS, role);
      for (const e of endpoints()) {
        const r = await h.call(e.method, e.path, { token: u.token, body: e.body });
        assert.equal(r.status, 403, `${role} ${e.method} ${e.path}`);
      }
    }
    assert.equal(h.store.audit.length, 0);
  });

  test("ADMIN without a perms claim → 401 invalid_permission_claim", async () => {
    const legacy = makeAdmin(h.auth, []);
    const { default: jwt } = await import("jsonwebtoken");
    const noClaim = jwt.sign({ userId: legacy.userId, role: "ADMIN", sessionId: legacy.sessionId }, process.env.JWT_ACCESS_SECRET!, { expiresIn: 60 });
    for (const e of endpoints()) {
      const r = await h.call(e.method, e.path, { token: noClaim, body: e.body });
      assert.equal(r.status, 401, `${e.method} ${e.path}`);
      assert.equal(r.body.message, "invalid_permission_claim");
    }
  });

  test("full matrix: each permission set against each endpoint (403 = refused before auth-service)", async () => {
    const sets: AdminPermission[][] = [
      [],
      [APP_CONTROL],
      [APP_EMERGENCY],
      [MARKETING_APPROVE],
      [MARKETING_APPROVE, MARKETING_MANAGE, COUPONS_MANAGE, ADS_PAYMENTS, ADMIN_PERMISSIONS_MANAGE],
      [APP_CONTROL, MARKETING_APPROVE],
      [APP_EMERGENCY, MARKETING_APPROVE],
    ];
    for (const perms of sets) {
      const who = makeAdmin(h.auth, perms);
      for (const e of endpoints()) {
        const r = await h.call(e.method, e.path, { token: who.token, body: e.body });
        const label = `[${perms.join(",")}] ${e.method} ${e.path} → ${r.status} ${r.body?.message}`;
        if (allows(e.need, perms)) {
          assert.ok(![401, 403, 503].includes(r.status), label);
        } else {
          assert.equal(r.status, 403, label);
          assert.equal(r.body.message, "insufficient_permissions", label);
        }
      }
    }
  });

  test("APP_CONTROL alone never changes an emergency; APP_EMERGENCY alone never changes baseline or rules", async () => {
    for (const key of ALL_KEYS) {
      assert.equal((await h.call("POST", `/admin/app-experience/${key}/emergency`, { token: control.token, body: { mode: "MAINTENANCE", reason: REASON } })).status, 403);
      assert.equal((await h.call("PUT", `/admin/app-experience/${key}`, { token: emergency.token, body: { latestVersionIos: "2.0.0" } })).status, 403);
      assert.equal((await h.call("POST", `/admin/app-experience/${key}/rules`, { token: emergency.token, body: maintenance() })).status, 403);
    }
    for (const c of h.store.configs.values()) assert.equal(c.emergencyMode, "NONE");
    assert.equal(h.store.rules.size, 0);
    assert.equal(h.store.audit.length, 0);
  });

  test("MARKETING_APPROVE is never checked as a substitute: auth-service is asked only for APP_CONTROL / APP_EMERGENCY", async () => {
    const approver = makeAdmin(h.auth, [MARKETING_APPROVE, APP_CONTROL], [MARKETING_APPROVE]); // APP_CONTROL revoked in auth_db
    const r = await h.call("PUT", `/admin/app-experience/CUSTOMER`, { token: approver.token, body: { latestVersionAndroid: "1.0.0" } });
    assert.equal(r.status, 401);
    assert.equal(r.body.message, "stale_permission_claim");
    assert.deepEqual(h.auth.calls.map((c) => c.permission), [APP_CONTROL]);
    const e = await h.call("POST", `/admin/app-experience/CUSTOMER/emergency`, { token: approver.token, body: { mode: "MAINTENANCE", reason: REASON } });
    assert.equal(e.status, 403);
    assert.ok(h.auth.calls.every((c) => c.permission !== MARKETING_APPROVE));
  });

  test("each endpoint asks auth-service for exactly the permission it needs", async () => {
    const both = makeAdmin(h.auth, [APP_CONTROL, APP_EMERGENCY]);
    const cases: [string, string, unknown, AdminPermission][] = [
      ["PUT", "/admin/app-experience/MERCHANT", { latestVersionAndroid: "1.0.0" }, APP_CONTROL],
      ["POST", "/admin/app-experience/MERCHANT/emergency", { mode: "MAINTENANCE", reason: REASON }, APP_EMERGENCY],
      ["DELETE", "/admin/app-experience/MERCHANT/emergency", { reason: REASON }, APP_EMERGENCY],
      ["POST", "/admin/app-experience/MERCHANT/rules", announcement(), APP_CONTROL],
      ["GET", "/admin/app-experience", undefined, APP_CONTROL],
    ];
    for (const [method, path, body, perm] of cases) {
      h.auth.calls.length = 0;
      const r = await h.call(method, path, { token: both.token, body });
      assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.body?.message}`);
      assert.deepEqual(h.auth.calls.map((c) => c.permission), [perm], `${method} ${path}`);
    }
  });

  test("reads: APP_EMERGENCY-only is checked as APP_EMERGENCY; a revoked APP_CONTROL falls back to a held APP_EMERGENCY", async () => {
    h.auth.calls.length = 0;
    assert.equal((await h.call("GET", "/admin/app-experience", { token: emergency.token })).status, 200);
    assert.deepEqual(h.auth.calls.map((c) => c.permission), [APP_EMERGENCY]);
    const partly = makeAdmin(h.auth, [APP_CONTROL, APP_EMERGENCY], [APP_EMERGENCY]);
    h.auth.calls.length = 0;
    assert.equal((await h.call("GET", "/admin/app-experience", { token: partly.token })).status, 200);
    assert.deepEqual(h.auth.calls.map((c) => c.permission), [APP_CONTROL, APP_EMERGENCY]);
    const neither = makeAdmin(h.auth, [APP_CONTROL, APP_EMERGENCY], []);
    const r = await h.call("GET", "/admin/app-experience", { token: neither.token });
    assert.equal(r.status, 401);
    assert.equal(r.body.message, "stale_permission_claim");
  });

  test("revoked session or revoked permission is refused on the next request (no decision cache)", async () => {
    const path = "/admin/app-experience/COURIER";
    assert.equal((await h.call("PUT", path, { token: control.token, body: { latestVersionAndroid: "1.0.0" } })).status, 200);
    h.auth.held.set(control.userId, new Set());
    const r1 = await h.call("PUT", path, { token: control.token, body: { latestVersionAndroid: "1.1.0" } });
    assert.equal(r1.status, 401);
    assert.equal(r1.body.message, "stale_permission_claim");
    h.auth.held.set(control.userId, new Set([APP_CONTROL]));
    h.auth.revokedSessions.add(control.sessionId);
    const r2 = await h.call("PUT", path, { token: control.token, body: { latestVersionAndroid: "1.1.0" } });
    assert.equal(r2.status, 401);
    assert.equal(r2.body.message, "session_revoked");
    assert.equal(h.store.audit.length, 1, "only the first write happened");
    assert.equal(h.auth.calls.length, 3, "auth-service was asked every time");
  });

  test("client-supplied roles, permissions or actor ids are ignored", async () => {
    const r = await h.call("PUT", "/admin/app-experience/CUSTOMER", {
      token: emergency.token,
      body: { latestVersionAndroid: "1.0.0" },
      headers: { "x-user-role": "ADMIN", "x-permissions": "APP_CONTROL", "x-user-id": control.userId },
    });
    assert.equal(r.status, 403);
    // Fields naming an actor or permissions in the body are not accepted either
    const b = await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.0", perms: ["APP_EMERGENCY"] } });
    assert.equal(b.status, 400);
    assert.equal(b.body.message, "unknown_field");
    const ok = await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.0" }, headers: { "x-user-id": emergency.userId } });
    assert.equal(ok.status, 200);
    assert.equal(h.store.audit[0].actorUserId, control.userId);
    assert.equal(h.store.audit[0].actorRole, "ADMIN");
  });

  test("requireAnyPermission refuses an empty or unknown permission list at startup", () => {
    const v = async () => "ok" as const;
    assert.throws(() => requireAnyPermission([], v));
    assert.throws(() => requireAnyPermission(["NOPE" as AdminPermission], v));
  });
});

describe("auth-service unavailable (fail closed)", () => {
  setup({ permissionTimeoutMs: 150 });

  for (const mode of ["down", "500", "403", "hang"] as const) {
    test(`auth-service ${mode} → 503 permission_check_unavailable on every endpoint; nothing written`, async () => {
      h.auth.mode = mode;
      const before = JSON.stringify([...h.store.configs.values()]);
      for (const e of endpoints()) {
        const who = e.need === APP_EMERGENCY ? emergency : control;
        const started = Date.now();
        const r = await h.call(e.method, e.path, { token: who.token, body: e.body });
        assert.equal(r.status, 503, `${e.method} ${e.path}`);
        assert.equal(r.body.message, "permission_check_unavailable");
        if (mode === "hang") assert.ok(Date.now() - started < 1500, "bounded by the check deadline");
      }
      assert.equal(JSON.stringify([...h.store.configs.values()]), before);
      assert.equal(h.store.audit.length, 0);
      assert.equal(h.store.rules.size, 0);
      assert.equal(h.events.length, 0);
      assert.equal(h.cache.dels.length, 0);
    });
  }

  test("recovers on the next request once auth-service is back (no cached failure or decision)", async () => {
    h.auth.mode = "down";
    assert.equal((await h.call("GET", "/admin/app-experience", { token: control.token })).status, 503);
    h.auth.mode = "ok";
    assert.equal((await h.call("GET", "/admin/app-experience", { token: control.token })).status, 200);
  });
});

// ===========================================================================

describe("app configuration", () => {
  setup();

  test("list: the five supported apps, admin view", async () => {
    const r = await h.call("GET", "/admin/app-experience", { token: control.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.apps.map((a: any) => a.appKey).sort(), [...ALL_KEYS].sort());
    for (const a of r.body.data.apps) {
      assert.deepEqual(a.emergency, { active: false, mode: "NONE", reason: null, blockNewWork: true, setBy: null, setAt: null });
      assert.equal(a.configVersion, 1);
    }
    assert.equal(r.headers.get("cache-control"), "no-store");
  });

  test("view each key; unknown or wrong-case keys → 404 unknown_app_key", async () => {
    for (const key of ALL_KEYS) {
      const r = await h.call("GET", `/admin/app-experience/${key}`, { token: emergency.token });
      assert.equal(r.status, 200, key);
      assert.equal(r.body.data.config.appKey, key);
    }
    for (const key of ["ADMIN", "customer", "Customer", "NOPE", "__proto__"]) {
      const r = await h.call("GET", `/admin/app-experience/${key}`, { token: control.token });
      assert.equal(r.status, 404, key);
      assert.equal(r.body.message, "unknown_app_key");
      const w = await h.call("PUT", `/admin/app-experience/${key}`, { token: control.token, body: { latestVersionAndroid: "1.0.0" } });
      assert.equal(w.status, 404, key);
    }
    assert.equal(h.store.audit.length, 0);
  });

  test("update every supported key: versions normalized, store URLs kept, config_version bumped", async () => {
    for (const key of ALL_KEYS) {
      const r = await h.call("PUT", `/admin/app-experience/${key}`, {
        token: control.token,
        body: {
          minVersionAndroid: "v2.0",
          latestVersionAndroid: "2.3.1",
          storeUrlAndroid: "https://play.google.com/store/apps/details?id=tech.citymarket",
          minVersionIos: "2.1.0-beta.2",
          latestVersionIos: "2.1.0",
          storeUrlIos: "https://apps.apple.com/app/id123",
        },
      });
      assert.equal(r.status, 200, `${key}: ${r.body?.message}`);
      const c = r.body.data.config;
      assert.equal(c.minVersionAndroid, "2.0.0");
      assert.equal(c.minVersionIos, "2.1.0-beta.2");
      assert.equal(c.storeUrlIos, "https://apps.apple.com/app/id123");
      assert.equal(c.configVersion, 2);
      assert.equal(r.body.data.configVersion, 2);
      assert.equal(r.body.data.cacheInvalidated, true);
      assert.equal(h.store.configs.get(key)!.minVersionAndroid, "2.0.0");
    }
  });

  test("omitted fields keep their value; null clears", async () => {
    const path = "/admin/app-experience/MERCHANT";
    await h.call("PUT", path, { token: control.token, body: { latestVersionAndroid: "3.0.0", latestVersionIos: "3.0.0" } });
    const r = await h.call("PUT", path, { token: control.token, body: { latestVersionIos: null } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.config.latestVersionAndroid, "3.0.0");
    assert.equal(r.body.data.config.latestVersionIos, null);
  });

  test("validation", async () => {
    const path = "/admin/app-experience/CUSTOMER";
    const cases: [unknown, string][] = [
      [{}, "no_fields"],
      [[], "invalid_body"],
      [{ minVersionAndroid: "1.2.3.4" }, "invalid_min_version_android"],
      [{ minVersionAndroid: "banana" }, "invalid_min_version_android"],
      [{ latestVersionIos: 2 }, "invalid_latest_version_ios"],
      [{ latestVersionIos: "" }, "invalid_latest_version_ios"],
      [{ storeUrlAndroid: "http://play.google.com/x" }, "invalid_store_url_android"],
      [{ storeUrlAndroid: "javascript:alert(1)" }, "invalid_store_url_android"],
      [{ storeUrlIos: "https://user:pw@apps.apple.com/x" }, "invalid_store_url_ios"],
      [{ storeUrlIos: "https://apps.apple.com/a b" }, "invalid_store_url_ios"],
      [{ storeUrlIos: `https://apps.apple.com/${"x".repeat(600)}` }, "invalid_store_url_ios"],
      [{ minVersionAndroid: "2.0.0" }, "store_url_required_android"],
      [{ minVersionIos: "2.0.0", storeUrlIos: "https://apps.apple.com/x", latestVersionIos: "1.9.9" }, "latest_below_minimum_ios"],
      [{ minVersionAndroid: "2.0.0", storeUrlAndroid: "https://p.example/x", latestVersionAndroid: "2.0.0-rc.1" }, "latest_below_minimum_android"],
      [{ emergencyMode: "MAINTENANCE" }, "unknown_field"],
      [{ configVersion: 9 }, "unknown_field"],
      [{ latestVersionIos: "1.0.0", expectedConfigVersion: 0 }, "invalid_expected_config_version"],
      [{ latestVersionIos: "1.0.0", expectedConfigVersion: "1" }, "invalid_expected_config_version"],
    ];
    for (const [body, code] of cases) {
      const r = await h.call("PUT", path, { token: control.token, body });
      assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 80)} → ${r.status} ${r.body?.message}`);
      assert.equal(r.body.message, code, JSON.stringify(body).slice(0, 80));
    }
    const bad = await h.call("PUT", path, { token: control.token, body: "{not json" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.message, "invalid_json");
    const big = await h.call("PUT", path, { token: control.token, body: { latestVersionIos: "1.0.0", reason: "x".repeat(200_000) } });
    assert.equal(big.status, 413);
    // Clearing a store link while a minimum still needs it is refused on the merged result
    await h.call("PUT", path, { token: control.token, body: { minVersionAndroid: "2.0.0", storeUrlAndroid: "https://p.example/x" } });
    const r = await h.call("PUT", path, { token: control.token, body: { storeUrlAndroid: null } });
    assert.equal(r.body.message, "store_url_required_android");
    // Setting the same values again changes nothing → 400, no audit, no version bump
    const same = await h.call("PUT", path, { token: control.token, body: { minVersionAndroid: "2.0" } });
    assert.equal(same.status, 400);
    assert.equal(same.body.message, "no_changes");
    assert.equal(h.store.audit.length, 1);
    assert.equal(h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion, 2);
  });

  test("public P1-05 contract is preserved: force update comes from the minimum version", async () => {
    const before = await publicCfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0.0");
    await h.call("PUT", "/admin/app-experience/CUSTOMER", {
      token: control.token,
      body: { minVersionAndroid: "2.0.0", latestVersionAndroid: "2.3.1", storeUrlAndroid: "https://play.google.com/store/apps/details?id=x" },
    });
    const after = await publicCfg(AppExperienceKey.CUSTOMER, "?platform=android&version=1.0.0");
    assert.equal(after.status, 200);
    assert.deepEqual(Object.keys(after.body.data).sort(), Object.keys(before.body.data).sort());
    assert.deepEqual(Object.keys(after.body.data.effective).sort(), Object.keys(before.body.data.effective).sort());
    assert.equal(after.body.data.effective.mode, "FORCE_UPDATE");
    assert.deepEqual(after.body.data.effective.forceUpdate, {
      platform: "android",
      minVersion: "2.0.0",
      latestVersion: "2.3.1",
      storeUrl: "https://play.google.com/store/apps/details?id=x",
    });
    assert.equal(after.body.data.configVersion, 2);
    // iOS and web are not gated by the android minimum
    assert.equal((await publicCfg(AppExperienceKey.CUSTOMER, "?platform=ios&version=1.0.0")).body.data.effective.mode, "NORMAL");
    assert.equal((await publicCfg(AppExperienceKey.CUSTOMER, "?platform=web")).body.data.effective.mode, "NORMAL");
  });
});

// ===========================================================================

describe("emergency", () => {
  setup();

  test("activate and deactivate for every app; audit records actor, app, reason, action, time and correlation id", async () => {
    for (const key of ALL_KEYS) {
      const on = await h.call("POST", `/admin/app-experience/${key}/emergency`, {
        token: emergency.token,
        body: { mode: "MAINTENANCE", reason: `  ${REASON}  ` },
        headers: { "x-correlation-id": `corr-${key}` },
      });
      assert.equal(on.status, 200, `${key}: ${on.body?.message}`);
      assert.equal(on.body.message, "emergency_activated");
      assert.deepEqual(on.body.data.config.emergency, {
        active: true,
        mode: "MAINTENANCE",
        reason: REASON,
        blockNewWork: true,
        setBy: emergency.userId,
        setAt: iso(T0),
      });
      const a = h.store.audit.at(-1)!;
      assert.equal(a.action, AuditAction.EMERGENCY_ACTIVATE);
      assert.equal(a.entityType, AuditEntityType.APP_CONFIG);
      assert.equal(a.entityId, key);
      assert.equal(a.actorUserId, emergency.userId);
      assert.equal(a.actorRole, "ADMIN");
      assert.equal(a.reason, REASON);
      assert.equal(a.correlationId, `corr-${key}`);
      assert.equal(typeof a.createdAt, "number");
      assert.deepEqual(a.before, { emergencyMode: "NONE", emergencyBlockNewWork: true, emergencySetBy: null, emergencySetAt: null, configVersion: 1 });
      assert.deepEqual(a.after, { emergencyMode: "MAINTENANCE", emergencyBlockNewWork: true, emergencySetBy: emergency.userId, emergencySetAt: iso(T0), configVersion: 2 });

      const off = await h.call("DELETE", `/admin/app-experience/${key}/emergency`, { token: emergency.token, body: { reason: "Provider recovered, verified by ops" } });
      assert.equal(off.status, 200, key);
      assert.equal(off.body.data.config.emergency.active, false);
      const d = h.store.audit.at(-1)!;
      assert.equal(d.action, AuditAction.EMERGENCY_DEACTIVATE);
      assert.equal(d.reason, "Provider recovered, verified by ops");
      assert.equal((d.before as any).emergencyReason, REASON, "the activation reason stays on record");
      assert.equal((d.after as any).emergencyMode, "NONE");
    }
    assert.equal(h.store.audit.length, ALL_KEYS.length * 2);
  });

  test("a meaningful reason is required to activate and to deactivate", async () => {
    const path = "/admin/app-experience/COURIER/emergency";
    const bad: [unknown, string][] = [
      [{ mode: "MAINTENANCE" }, "reason_required"],
      [{ mode: "MAINTENANCE", reason: "" }, "reason_required"],
      [{ mode: "MAINTENANCE", reason: "     " }, "reason_required"],
      [{ mode: "MAINTENANCE", reason: null }, "reason_required"],
      [{ mode: "MAINTENANCE", reason: "short" }, "reason_too_short"],
      [{ mode: "MAINTENANCE", reason: "----------!!" }, "reason_too_short"],
      [{ mode: "MAINTENANCE", reason: 1234567890123 }, "invalid_reason"],
      [{ mode: "MAINTENANCE", reason: "x".repeat(1001) }, "reason_too_long"],
      [{ mode: "MAINTENANCE", reason: "bad\u0000reason text" }, "invalid_reason"],
    ];
    for (const [body, code] of bad) {
      const r = await h.call("POST", path, { token: emergency.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.message, code, JSON.stringify(body));
    }
    // Arabic reasons count letters correctly
    assert.equal((await h.call("POST", path, { token: emergency.token, body: { mode: "MAINTENANCE", reason: "عطل في مزود الدفع" } })).status, 200);
    for (const [body, code] of [[{}, "reason_required"], [{ reason: "ok" }, "reason_too_short"]] as const) {
      const r = await h.call("DELETE", path, { token: emergency.token, body });
      assert.equal(r.body.message, code);
    }
    assert.equal(h.store.configs.get(AppExperienceKey.COURIER)!.emergencyMode, "MAINTENANCE");
    assert.equal(h.store.audit.length, 1);
  });

  test("mode and state checks", async () => {
    const path = "/admin/app-experience/FREE_COURIER/emergency";
    for (const mode of ["NONE", "FORCE_UPDATE", "NORMAL", "ANNOUNCEMENT", "maintenance", undefined]) {
      const r = await h.call("POST", path, { token: emergency.token, body: { mode, reason: REASON } });
      assert.equal(r.body.message, "invalid_emergency_mode", String(mode));
    }
    assert.equal((await h.call("POST", path, { token: emergency.token, body: { mode: "COMING_SOON", reason: REASON, blockNewWork: "no" } })).body.message, "invalid_block_new_work");
    assert.equal((await h.call("POST", path, { token: emergency.token, body: { mode: "COMING_SOON", reason: REASON, platform: "android" } })).body.message, "unknown_field");
    const off = await h.call("DELETE", path, { token: emergency.token, body: { reason: REASON } });
    assert.equal(off.status, 409);
    assert.equal(off.body.message, "emergency_not_active");
    assert.equal((await h.call("POST", path, { token: emergency.token, body: { mode: "COMING_SOON", reason: REASON, blockNewWork: false } })).status, 200);
    const again = await h.call("POST", path, { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    assert.equal(again.status, 409);
    assert.equal(again.body.message, "emergency_already_active");
    assert.equal(h.store.audit.length, 1);
  });

  test("public response: approved emergency contract (no reason, no actor, 24 h max stale, COURIER only)", async () => {
    await h.call("POST", "/admin/app-experience/COURIER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON, blockNewWork: false } });
    const r = await publicCfg(AppExperienceKey.COURIER, "?platform=android&version=1.0.0");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.effective, {
      mode: "MAINTENANCE",
      source: "EMERGENCY",
      blocking: true,
      blockNewWork: false,
      allowActiveWork: true,
      ruleId: null,
      endsAt: null,
      content: null,
      forceUpdate: null,
    });
    assert.equal(r.body.data.maxStaleSeconds, MAX_STALE_SECONDS);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes("OPS-4711") && !text.includes(emergency.userId), "admin-only data never reaches the public answer");
    assert.equal((await publicCfg(AppExperienceKey.FREE_COURIER)).body.data.effective.mode, "NORMAL");
    // Deactivation is visible at once
    await h.call("DELETE", "/admin/app-experience/COURIER/emergency", { token: emergency.token, body: { reason: REASON } });
    assert.equal((await publicCfg(AppExperienceKey.COURIER)).body.data.effective.mode, "NORMAL");
  });
});

// ===========================================================================

describe("rules", () => {
  setup();

  test("create each supported mode for every app; defaults; DRAFT by default", async () => {
    for (const key of ALL_KEYS) {
      for (const body of [announcement(), maintenance(), comingSoon({ countdownTo: iso(T0 + 2 * HOUR) })]) {
        const rule = await createRule(key, body);
        assert.equal(rule.appKey, key);
        assert.equal(rule.status, "DRAFT");
        assert.equal(rule.mode, body.mode);
        assert.equal(rule.priority, 0);
        assert.equal(rule.allowActiveWork, true);
        assert.equal(rule.blockNewWork, true);
        assert.equal(rule.dismissible, true);
        assert.equal(rule.createdBy, control.userId);
        assert.match(rule.id, /^[0-9a-f-]{36}$/);
      }
    }
    assert.equal(h.store.rules.size, ALL_KEYS.length * 3);
    assert.equal(h.store.audit.filter((a) => a.action === AuditAction.RULE_CREATE).length, ALL_KEYS.length * 3);
  });

  test("only MAINTENANCE, COMING_SOON and ANNOUNCEMENT; no platform or version targeting", async () => {
    for (const mode of ["NORMAL", "EMERGENCY", "FORCE_UPDATE", "maintenance", "", 3, null]) {
      const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: announcement({ mode }) });
      assert.equal(r.status, 400, String(mode));
      assert.equal(r.body.message, "invalid_mode", String(mode));
    }
    for (const field of ["platform", "platforms", "version", "minVersion", "appVersion", "targetPlatform", "audience", "segment"]) {
      const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: announcement({ [field]: "android" }) });
      assert.equal(r.body.message, "targeting_not_supported", field);
    }
    const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: announcement({ appKey: "MERCHANT" }) });
    assert.equal(r.body.message, "unknown_field");
    assert.equal(h.store.rules.size, 0);
  });

  test("dates: zone required, offsets converted to UTC, whole seconds, valid range, start < end", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ startsAt: "2030-03-01T12:00:00" }, "invalid_starts_at"],
      [{ startsAt: "2030-03-01 12:00:00Z" }, "invalid_starts_at"],
      [{ startsAt: "tomorrow" }, "invalid_starts_at"],
      [{ startsAt: T0 }, "invalid_starts_at"],
      [{ startsAt: undefined }, "starts_at_required"],
      [{ endsAt: "2030-03-01T13:00:00" }, "invalid_ends_at"],
      [{ startsAt: "2040-01-01T00:00:00Z", endsAt: null }, "starts_at_out_of_range"],
      [{ startsAt: "1999-12-31T23:59:59Z" }, "starts_at_out_of_range"],
      [{ endsAt: iso(T0 - HOUR) }, "invalid_window"],
      [{ endsAt: iso(T0 - 2 * HOUR) }, "invalid_window"],
      [{ startsAt: "2030-02-30T10:00:00Z" }, "invalid_starts_at"],
      [{ startsAt: "2030-03-01T24:00:00Z" }, "invalid_starts_at"],
      [{ endsAt: "2031-02-29T10:00:00Z" }, "invalid_ends_at"],
    ];
    for (const [over, code] of cases) {
      const body: Record<string, unknown> = announcement(over);
      if ("startsAt" in over && over.startsAt === undefined) delete body.startsAt;
      const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body });
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.equal(r.body.message, code, JSON.stringify(over));
    }
    const rule = await createRule(AppExperienceKey.CUSTOMER, announcement({ startsAt: "2030-03-01T15:00:00.900+03:00", endsAt: "2030-03-01T13:30:00Z" }));
    assert.equal(rule.startsAt, "2030-03-01T12:00:00.000Z");
    assert.equal(rule.endsAt, "2030-03-01T13:30:00.000Z");
    const open = await createRule(AppExperienceKey.CUSTOMER, maintenance({ endsAt: null }));
    assert.equal(open.endsAt, null);
  });

  test("required and mode-specific fields, text and URL rules", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ titleAr: undefined }, "title_ar_required"],
      [{ titleEn: "   " }, "title_en_required"],
      [{ bodyAr: null }, "body_ar_required"],
      [{ bodyEn: 5 }, "invalid_body_en"],
      [{ titleEn: "x".repeat(201) }, "title_en_too_long"],
      [{ bodyEn: "x".repeat(2001) }, "body_en_too_long"],
      [{ titleEn: "a\nb" }, "invalid_title_en"],
      [{ imageUrl: "http://cdn.example/x.png" }, "invalid_image_url"],
      [{ ctaUrl: "https://citymarket.tech/x" }, "cta_incomplete"],
      [{ ctaLabelAr: "اذهب", ctaLabelEn: "Go" }, "cta_incomplete"],
      [{ ctaLabelAr: "اذهب", ctaLabelEn: "Go", ctaUrl: "ftp://x" }, "invalid_cta_url"],
      [{ countdownTo: iso(T0) }, "field_not_allowed_for_mode"],
      [{ blockNewWork: false }, "field_not_allowed_for_mode"],
      [{ allowActiveWork: false }, "field_not_allowed_for_mode"],
      [{ priority: 1.5 }, "invalid_priority"],
      [{ priority: 5000 }, "invalid_priority"],
      [{ status: "CANCELLED" }, "invalid_status"],
      [{ dismissible: "yes" }, "invalid_dismissible"],
    ];
    for (const [over, code] of cases) {
      const body: Record<string, unknown> = announcement(over);
      for (const k of Object.keys(over)) if (over[k] === undefined) delete body[k];
      const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body });
      assert.equal(r.status, 400, JSON.stringify(over).slice(0, 60));
      assert.equal(r.body.message, code, JSON.stringify(over).slice(0, 60));
    }
    for (const [body, code] of [
      [maintenance({ dismissible: false }), "field_not_allowed_for_mode"],
      [maintenance({ countdownTo: iso(T0) }), "field_not_allowed_for_mode"],
    ] as const) {
      assert.equal((await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body })).body.message, code);
    }
    const ok = await createRule(
      AppExperienceKey.CUSTOMER,
      maintenance({ blockNewWork: false, allowActiveWork: false, priority: -5, imageUrl: "https://cdn.example/m.png", ctaLabelAr: "اذهب", ctaLabelEn: "Go", ctaUrl: "https://citymarket.tech/status", bodyEn: "Line 1\nLine 2" }),
    );
    assert.equal(ok.blockNewWork, false);
    assert.equal(ok.allowActiveWork, false);
    assert.equal(ok.bodyEn, "Line 1\nLine 2");
    assert.equal(h.store.rules.size, 1);
  });

  test("status model: DRAFT → SCHEDULED → CANCELLED; CANCELLED is final; history is never deleted", async () => {
    const key = AppExperienceKey.MERCHANT;
    const base = `/admin/app-experience/${key}/rules`;
    const rule = await createRule(key, maintenance());
    const sch = await h.call("POST", `${base}/${rule.id}/schedule`, { token: control.token, body: { reason: "approved by ops" } });
    assert.equal(sch.status, 200);
    assert.equal(sch.body.data.rule.status, "SCHEDULED");
    assert.equal((await publicCfg(key)).body.data.effective.ruleId, rule.id);
    const twice = await h.call("POST", `${base}/${rule.id}/schedule`, { token: control.token });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.message, "invalid_status_transition");

    const cancel = await h.call("DELETE", `${base}/${rule.id}`, { token: control.token, body: { reason: "work finished early" } });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.data.rule.status, "CANCELLED");
    assert.equal((await publicCfg(key)).body.data.effective.mode, "NORMAL");
    for (const [method, path, body] of [
      ["POST", `${base}/${rule.id}/schedule`, undefined],
      ["DELETE", `${base}/${rule.id}`, undefined],
      ["PUT", `${base}/${rule.id}`, { priority: 3 }],
    ] as const) {
      const r = await h.call(method, path, { token: control.token, body });
      assert.equal(r.status, 409, `${method} ${path}`);
      assert.equal(r.body.message, "rule_cancelled");
    }
    // Still there, with its full trail
    const got = await h.call("GET", `${base}/${rule.id}`, { token: control.token });
    assert.equal(got.body.data.rule.status, "CANCELLED");
    const trail = await h.call("GET", `${base}/${rule.id}/audit`, { token: emergency.token });
    assert.deepEqual(trail.body.data.entries.map((e: any) => e.action), ["RULE_CANCEL", "RULE_SCHEDULE", "RULE_CREATE"]);
    assert.equal(trail.body.data.entries[0].reason, "work finished early");

    // A draft can be cancelled too
    const draft = await createRule(key, announcement());
    assert.equal((await h.call("DELETE", `${base}/${draft.id}`, { token: control.token })).status, 200);
    assert.equal(h.store.rules.size, 2);
  });

  test("ended scheduled rules are history: no edit, no cancel; a window that has ended can't be scheduled", async () => {
    const key = AppExperienceKey.DELIVERY_OFFICE;
    const base = `/admin/app-experience/${key}/rules`;
    const rule = await createRule(key, maintenance({ status: "SCHEDULED", endsAt: iso(T0 + 10 * MIN) }));
    h.store.now = T0 + 10 * MIN; // exclusive end: ended exactly now
    for (const [method, path, body] of [
      ["PUT", `${base}/${rule.id}`, { endsAt: iso(T0 + HOUR) }],
      ["DELETE", `${base}/${rule.id}`, undefined],
    ] as const) {
      const r = await h.call(method, path, { token: control.token, body });
      assert.equal(r.status, 409, `${method}`);
      assert.equal(r.body.message, "rule_ended");
    }
    const late = await h.call("POST", base, { token: control.token, body: maintenance({ status: "SCHEDULED", endsAt: iso(T0 + 5 * MIN) }) });
    assert.equal(late.status, 400);
    assert.equal(late.body.message, "rule_window_ended");
    const draft = await createRule(key, maintenance({ endsAt: iso(T0 + 5 * MIN) }));
    const sch = await h.call("POST", `${base}/${draft.id}/schedule`, { token: control.token });
    assert.equal(sch.body.message, "rule_window_ended");
    // Moving the end of a live scheduled rule into the past is refused too
    const live = await createRule(key, maintenance({ status: "SCHEDULED", endsAt: iso(T0 + 2 * HOUR) }));
    const shorten = await h.call("PUT", `${base}/${live.id}`, { token: control.token, body: { endsAt: iso(T0 + 5 * MIN) } });
    assert.equal(shorten.body.message, "rule_window_ended");
  });

  test("update: partial, merged validation, mode immutable, status not editable, audit before/after", async () => {
    const key = AppExperienceKey.CUSTOMER;
    const base = `/admin/app-experience/${key}/rules`;
    const rule = await createRule(key, comingSoon());
    const r = await h.call("PUT", `${base}/${rule.id}`, { token: control.token, body: { titleEn: "Launching soon", countdownTo: iso(T0 + 3 * HOUR), priority: 7 } });
    assert.equal(r.status, 200, r.body?.message);
    assert.equal(r.body.data.rule.titleEn, "Launching soon");
    assert.equal(r.body.data.rule.titleAr, "إعلان");
    assert.equal(r.body.data.rule.priority, 7);
    const a = h.store.audit.at(-1)!;
    assert.equal(a.action, AuditAction.RULE_UPDATE);
    assert.equal(a.entityId, rule.id);
    assert.equal((a.before as any).titleEn, "Coming soon");
    assert.equal((a.after as any).titleEn, "Launching soon");
    assert.equal((a.after as any).countdownTo, iso(T0 + 3 * HOUR));
    assert.equal((a.after as any).appKey, key);

    const cases: [unknown, string][] = [
      [{ mode: "MAINTENANCE" }, "mode_immutable"],
      [{ status: "SCHEDULED" }, "status_not_editable"],
      [{}, "no_fields"],
      [{ startsAt: null }, "starts_at_required"],
      [{ endsAt: iso(T0 - 2 * HOUR) }, "invalid_window"],
      [{ dismissible: false }, "field_not_allowed_for_mode"],
      [{ platform: "ios" }, "targeting_not_supported"],
      [{ titleAr: null }, "title_ar_required"],
      [{ priority: 7 }, "no_changes"],
    ];
    for (const [body, code] of cases) {
      const res = await h.call("PUT", `${base}/${rule.id}`, { token: control.token, body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.message, code, JSON.stringify(body));
    }
    assert.equal(h.store.audit.length, 2);
  });

  test("rules are addressed within their app; bad ids → 404", async () => {
    const rule = await createRule(AppExperienceKey.CUSTOMER, announcement());
    for (const [method, path] of [
      ["GET", `/admin/app-experience/MERCHANT/rules/${rule.id}`],
      ["PUT", `/admin/app-experience/MERCHANT/rules/${rule.id}`],
      ["DELETE", `/admin/app-experience/MERCHANT/rules/${rule.id}`],
      ["POST", `/admin/app-experience/MERCHANT/rules/${rule.id}/schedule`],
      ["GET", `/admin/app-experience/CUSTOMER/rules/not-a-uuid`],
      ["GET", `/admin/app-experience/CUSTOMER/rules/${randomUUID()}`],
    ]) {
      const r = await h.call(method, path, { token: control.token, body: method === "PUT" ? { priority: 2 } : undefined });
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.equal(r.body.message, "rule_not_found");
    }
    assert.equal(h.store.rules.get(rule.id)!.status, "DRAFT");
  });

  test("list: every status, newest start first, filter and paging", async () => {
    const key = AppExperienceKey.COURIER;
    const a = await createRule(key, announcement({ startsAt: iso(T0 + HOUR), endsAt: iso(T0 + 2 * HOUR) }));
    const b = await createRule(key, maintenance({ status: "SCHEDULED", startsAt: iso(T0 + 3 * HOUR), endsAt: iso(T0 + 4 * HOUR) }));
    const c = await createRule(key, announcement());
    await h.call("DELETE", `/admin/app-experience/${key}/rules/${c.id}`, { token: control.token });
    await createRule(AppExperienceKey.CUSTOMER, announcement());
    const all = await h.call("GET", `/admin/app-experience/${key}/rules`, { token: emergency.token });
    assert.deepEqual(all.body.data.rules.map((r: any) => r.id), [b.id, a.id, c.id]);
    assert.equal(all.body.data.total, 3);
    const sch = await h.call("GET", `/admin/app-experience/${key}/rules?status=SCHEDULED`, { token: control.token });
    assert.deepEqual(sch.body.data.rules.map((r: any) => r.id), [b.id]);
    const page = await h.call("GET", `/admin/app-experience/${key}/rules?limit=1&offset=1`, { token: control.token });
    assert.deepEqual(page.body.data.rules.map((r: any) => r.id), [a.id]);
    for (const q of ["status=ACTIVE", "status=scheduled", "limit=0", "limit=201", "limit=x", "offset=-1", "limit=1&limit=2"]) {
      const r = await h.call("GET", `/admin/app-experience/${key}/rules?${q}`, { token: control.token });
      assert.equal(r.status, 400, q);
    }
  });

  test("the read path's live-rule cap is enforced when scheduling", async () => {
    h.store.liveCountOverride = MAX_LIVE_RULES;
    const r = await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: maintenance({ status: "SCHEDULED" }) });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "too_many_scheduled_rules");
    // Drafts are not limited
    assert.equal((await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: maintenance() })).status, 201);
  });

  test("scheduled rules drive the public answer through the shared resolver (precedence, windows)", async () => {
    const key = AppExperienceKey.FREE_COURIER;
    await createRule(key, announcement({ status: "SCHEDULED" }));
    const cs = await createRule(key, comingSoon({ status: "SCHEDULED" }));
    let r = await publicCfg(key);
    assert.equal(r.body.data.effective.mode, "COMING_SOON");
    assert.equal(r.body.data.effective.ruleId, cs.id);
    assert.ok(r.body.data.announcement);
    const m = await createRule(key, maintenance({ status: "SCHEDULED", startsAt: iso(T0 + 30 * MIN), endsAt: iso(T0 + HOUR) }));
    r = await publicCfg(key);
    assert.equal(r.body.data.effective.mode, "COMING_SOON");
    assert.equal(r.body.data.upcoming[0].ruleId, m.id);
    h.store.now = T0 + 30 * MIN;
    r = await publicCfg(key);
    assert.equal(r.body.data.effective.mode, "MAINTENANCE", "a scheduled rule applies at its start without another write");
    assert.equal(r.body.data.effective.ruleId, m.id);
  });
});

// ===========================================================================

describe("preview", () => {
  setup();

  test("identical to the public answer for the same instant, platform and version", async () => {
    const key = AppExperienceKey.CUSTOMER;
    await h.call("PUT", `/admin/app-experience/${key}`, { token: control.token, body: { minVersionIos: "3.0.0", storeUrlIos: "https://apps.apple.com/x" } });
    await createRule(key, maintenance({ status: "SCHEDULED", startsAt: iso(T0 + HOUR), endsAt: iso(T0 + 2 * HOUR) }));
    await createRule(key, announcement({ status: "SCHEDULED" }));
    for (const q of ["", "?platform=android&version=1.0.0", "?platform=ios&version=2.9.9", "?platform=ios&version=3.0.0", "?platform=web", "?platform=ios&version=banana"]) {
      const pub = await publicCfg(key, q);
      const prev = await h.call("GET", `/admin/app-experience/${key}/preview${q}`, { token: emergency.token });
      assert.equal(prev.status, 200, q);
      assert.deepEqual(prev.body.data.response, pub.body.data, q);
      assert.equal(prev.body.data.at, iso(T0));
    }
  });

  test("at a future instant; with a draft included; equals the shared resolver's output; writes nothing", async () => {
    const key = AppExperienceKey.MERCHANT;
    const m = await createRule(key, maintenance({ status: "SCHEDULED", startsAt: iso(T0 + HOUR), endsAt: iso(T0 + 2 * HOUR) }));
    const draft = await createRule(key, comingSoon({ startsAt: iso(T0 - HOUR), endsAt: null, priority: 4 }));
    const auditBefore = h.store.audit.length;
    const versionBefore = h.store.configs.get(key)!.configVersion;

    const later = await h.call("GET", `/admin/app-experience/${key}/preview?at=${encodeURIComponent("2030-03-01T16:30:00+03:00")}`, { token: control.token });
    assert.equal(later.status, 200);
    assert.equal(later.body.data.at, "2030-03-01T13:30:00.000Z");
    assert.equal(later.body.data.response.effective.mode, "MAINTENANCE");
    assert.equal(later.body.data.response.effective.ruleId, m.id);

    const withDraft = await h.call("GET", `/admin/app-experience/${key}/preview?includeRuleId=${draft.id}`, { token: control.token });
    assert.equal(withDraft.body.data.response.effective.mode, "COMING_SOON");
    assert.deepEqual(withDraft.body.data.includedRuleIds, [draft.id]);
    const stored = h.store.rules.get(draft.id)!;
    const expected = resolveAppExperience(h.store.configs.get(key)!, [{ ...stored, status: AppExperienceRuleStatus.SCHEDULED }, { ...h.store.rules.get(m.id)! }], { now: T0 });
    assert.deepEqual(withDraft.body.data.response.effective, expected.effective);
    assert.deepEqual(withDraft.body.data.response.upcoming.map((u: any) => u.ruleId), expected.upcoming.map((u) => u.ruleId));

    assert.equal(h.store.rules.get(draft.id)!.status, "DRAFT", "the draft stays a draft");
    assert.equal((await publicCfg(key)).body.data.effective.mode, "NORMAL");
    assert.equal(h.store.audit.length, auditBefore);
    assert.equal(h.store.configs.get(key)!.configVersion, versionBefore);
  });

  test("preview validation", async () => {
    const key = AppExperienceKey.MERCHANT;
    const cancelled = await createRule(key, announcement());
    await h.call("DELETE", `/admin/app-experience/${key}/rules/${cancelled.id}`, { token: control.token });
    const cases: [string, number, string][] = [
      ["?platform=windows", 400, "invalid_platform"],
      ["?version=1%200", 400, "invalid_version"],
      ["?at=2030-03-01T12:00:00", 400, "invalid_at"],
      ["?at=now", 400, "invalid_at"],
      ["?includeRuleId=nope", 400, "invalid_rule_id"],
      [`?includeRuleId=${randomUUID()}`, 404, "rule_not_found"],
      [`?includeRuleId=${cancelled.id}`, 400, "rule_not_previewable"],
      [`?${Array.from({ length: 11 }, () => `includeRuleId=${randomUUID()}`).join("&")}`, 400, "too_many_rule_ids"],
    ];
    for (const [q, status, code] of cases) {
      const r = await h.call("GET", `/admin/app-experience/${key}/preview${q}`, { token: control.token });
      assert.equal(r.status, status, q);
      assert.equal(r.body.message, code, q);
    }
  });
});

// ===========================================================================

describe("audit and transactions", () => {
  setup();

  const mutations = (ruleId: () => string) =>
    [
      ["PUT", "/admin/app-experience/CUSTOMER", { latestVersionAndroid: "9.0.0" }, control],
      ["POST", "/admin/app-experience/CUSTOMER/emergency", { mode: "MAINTENANCE", reason: REASON }, emergency],
      ["DELETE", "/admin/app-experience/CUSTOMER/emergency", { reason: REASON }, emergency],
      ["POST", "/admin/app-experience/CUSTOMER/rules", maintenance(), control],
      ["PUT", () => `/admin/app-experience/CUSTOMER/rules/${ruleId()}`, { priority: 9 }, control],
      ["POST", () => `/admin/app-experience/CUSTOMER/rules/${ruleId()}/schedule`, undefined, control],
      ["DELETE", () => `/admin/app-experience/CUSTOMER/rules/${ruleId()}`, undefined, control],
    ] as [string, string | (() => string), unknown, Admin][];

  test("every successful mutation writes exactly one audit row, no token or secret", async () => {
    let ruleId = "";
    for (const [method, p, body, who] of mutations(() => ruleId)) {
      const path = typeof p === "function" ? p() : p;
      const before = h.store.audit.length;
      const r = await h.call(method, path, { token: who.token, body, headers: { "x-correlation-id": "corr-audit-1", "user-agent": "admin-web/1.0", cookie: "sid=SECRET" } });
      assert.ok(r.status < 300, `${method} ${path}: ${r.body?.message}`);
      if (method === "POST" && path.endsWith("/rules")) ruleId = r.body.data.rule.id;
      assert.equal(h.store.audit.length, before + 1, `${method} ${path}`);
      const a = h.store.audit.at(-1)!;
      assert.equal(a.actorUserId, who.userId);
      assert.equal(a.correlationId, "corr-audit-1");
      assert.equal(a.userAgent, "admin-web/1.0");
      assert.ok(a.after);
      const text = JSON.stringify(a);
      assert.ok(!text.includes(who.token) && !text.includes(who.token.split(".")[1]) && !text.includes("SECRET") && !/authorization|bearer/i.test(text), "no credentials in the audit row");
    }
    assert.deepEqual(
      h.store.audit.map((a) => a.action),
      ["APP_CONFIG_UPDATE", "EMERGENCY_ACTIVATE", "EMERGENCY_DEACTIVATE", "RULE_CREATE", "RULE_UPDATE", "RULE_SCHEDULE", "RULE_CANCEL"],
    );
    assert.equal(h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion, 8);
  });

  test("an unsafe correlation id is not recorded", async () => {
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.0" }, headers: { "x-correlation-id": "x".repeat(65) } });
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.1" }, headers: { "x-correlation-id": "a b<script>" } });
    assert.equal(h.store.audit[0].correlationId, null);
    assert.equal(h.store.audit[1].correlationId, null);
    // Generated ids are recorded
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.2" } });
    assert.match(h.store.audit[2].correlationId ?? "", /^[0-9a-f-]{36}$/);
  });

  test("audit insert fails → the whole change rolls back and the request fails (500); no cache or event side effects", async () => {
    let ruleId = "";
    const draft = await createRule(AppExperienceKey.CUSTOMER, maintenance());
    ruleId = draft.id;
    await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    const snapshot = () => JSON.stringify({ c: [...h.store.configs.entries()], r: [...h.store.rules.entries()], a: h.store.audit });
    const before = snapshot();
    const eventsBefore = h.events.length;
    const delsBefore = h.cache.dels.length;
    h.store.failAudit = true;
    for (const [method, p, body, who] of mutations(() => ruleId)) {
      const path = typeof p === "function" ? p() : p;
      const r = await h.call(method, path, { token: who.token, body });
      if (method === "POST" && path.endsWith("/emergency")) {
        assert.equal(r.status, 409); // already active: refused before the audit insert
        continue;
      }
      assert.equal(r.status, 500, `${method} ${path}`);
      assert.equal(r.body.success, false);
      assert.equal(r.body.message, "Internal server error", "no internal detail leaks");
    }
    assert.equal(snapshot(), before, "nothing changed");
    assert.equal(h.events.length, eventsBefore);
    assert.equal(h.cache.dels.length, delsBefore);
  });

  test("a failure after the update rolls the update back too", async () => {
    h.store.failAfterUpdate = true;
    const r = await h.call("PUT", "/admin/app-experience/COURIER", { token: control.token, body: { latestVersionAndroid: "5.0.0" } });
    assert.equal(r.status, 500);
    const c = h.store.configs.get(AppExperienceKey.COURIER)!;
    assert.equal(c.latestVersionAndroid, null);
    assert.equal(c.configVersion, 1);
    assert.equal(h.store.audit.length, 0);
    assert.ok(h.store.rollbacks >= 1);
  });

  test("audit read endpoints: config trail and rule trail, newest first, limit", async () => {
    for (let i = 0; i < 3; i++) await h.call("PUT", "/admin/app-experience/MERCHANT", { token: control.token, body: { latestVersionIos: `1.0.${i}` } });
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionIos: "1.0.0" } });
    const r = await h.call("GET", "/admin/app-experience/MERCHANT/audit?limit=2", { token: emergency.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.entries.length, 2);
    assert.equal(r.body.data.entries[0].after.latestVersionIos, "1.0.2");
    assert.equal(r.body.data.entries[0].entityId, "MERCHANT");
    assert.equal(typeof r.body.data.entries[0].createdAt, "string");
    assert.equal((await h.call("GET", "/admin/app-experience/MERCHANT/audit?limit=500", { token: control.token })).status, 400);
  });
});

// ===========================================================================

describe("cache invalidation", () => {
  setup();

  const warmAll = async () => {
    for (const k of ALL_KEYS) await publicCfg(k, "?platform=android&version=1.0.0");
    for (const k of ALL_KEYS) assert.ok(h.cache.store.has(appConfigSnapshotKey(k)), k);
  };

  test("only the affected app's snapshot is deleted, for every kind of mutation", async () => {
    let ruleId = "";
    const ops: [string, () => string, unknown, Admin][] = [
      ["PUT", () => "/admin/app-experience/DELIVERY_OFFICE", { latestVersionIos: "1.0.0" }, control],
      ["POST", () => "/admin/app-experience/DELIVERY_OFFICE/emergency", { mode: "COMING_SOON", reason: REASON }, emergency],
      ["DELETE", () => "/admin/app-experience/DELIVERY_OFFICE/emergency", { reason: REASON }, emergency],
      ["POST", () => "/admin/app-experience/DELIVERY_OFFICE/rules", maintenance(), control],
      ["PUT", () => `/admin/app-experience/DELIVERY_OFFICE/rules/${ruleId}`, { priority: 2 }, control],
      ["POST", () => `/admin/app-experience/DELIVERY_OFFICE/rules/${ruleId}/schedule`, undefined, control],
      ["DELETE", () => `/admin/app-experience/DELIVERY_OFFICE/rules/${ruleId}`, undefined, control],
    ];
    for (const [method, path, body, who] of ops) {
      await warmAll();
      h.cache.dels.length = 0;
      const r = await h.call(method, path(), { token: who.token, body });
      assert.ok(r.status < 300, `${method} ${path()}: ${r.body?.message}`);
      if (r.body.data.rule && !ruleId) ruleId = r.body.data.rule.id;
      assert.equal(r.body.data.cacheInvalidated, true);
      assert.deepEqual(h.cache.dels, [appConfigSnapshotKey(AppExperienceKey.DELIVERY_OFFICE)], `${method} ${path()}`);
      assert.ok(!h.cache.store.has(appConfigSnapshotKey(AppExperienceKey.DELIVERY_OFFICE)));
      for (const k of ALL_KEYS.filter((k) => k !== AppExperienceKey.DELIVERY_OFFICE)) assert.ok(h.cache.store.has(appConfigSnapshotKey(k)), `${k} untouched`);
    }
  });

  test("every platform/version variant sees the change at once (one raw snapshot per app)", async () => {
    const variants = ["", "?platform=android&version=1.0.0", "?platform=ios&version=1.0.0", "?platform=web", "?platform=android&version=banana"];
    for (const q of variants) assert.equal((await publicCfg(AppExperienceKey.MERCHANT, q)).body.data.effective.mode, "NORMAL");
    await h.call("POST", "/admin/app-experience/MERCHANT/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    for (const q of variants) {
      const r = await publicCfg(AppExperienceKey.MERCHANT, q);
      assert.equal(r.body.data.effective.source, "EMERGENCY", q);
      assert.equal(r.body.data.configVersion, 2, q);
    }
  });

  test("failed or refused mutations invalidate nothing", async () => {
    await warmAll();
    h.cache.dels.length = 0;
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { minVersionAndroid: "x" } }); // 400
    await h.call("DELETE", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { reason: REASON } }); // 409
    await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: control.token, body: { mode: "MAINTENANCE", reason: REASON } }); // 403
    assert.deepEqual(h.cache.dels, []);
  });

  test("Redis delete fails: the change is committed and audited, one retry, reported as cacheInvalidated=false", async () => {
    await warmAll();
    h.cache.delFails = true;
    h.cache.dels.length = 0;
    const r = await h.call("PUT", "/admin/app-experience/COURIER", { token: control.token, body: { latestVersionAndroid: "4.0.0" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cacheInvalidated, false);
    assert.equal(h.store.configs.get(AppExperienceKey.COURIER)!.latestVersionAndroid, "4.0.0");
    assert.equal(h.store.audit.length, 1);
    assert.deepEqual(h.cache.dels, [appConfigSnapshotKey(AppExperienceKey.COURIER), appConfigSnapshotKey(AppExperienceKey.COURIER)]);
    assert.ok(SNAPSHOT_TTL_SECONDS <= 30, "a snapshot that survives expires within the approved 30 s");
  });

  test("Redis entirely down: writes succeed, the public path reads MySQL and sees the change", async () => {
    h.cache.down = true;
    const r = await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cacheInvalidated, false);
    assert.equal((await publicCfg(AppExperienceKey.CUSTOMER)).body.data.effective.source, "EMERGENCY");
  });

  test("events: APP_CONFIG_CHANGED and ADMIN_DATA_CHANGED after commit, without admin-only data; a broker failure never fails the write", async () => {
    await h.call("POST", "/admin/app-experience/COURIER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.events.map((e) => e.type), [EventType.APP_CONFIG_CHANGED, EventType.ADMIN_DATA_CHANGED]);
    assert.deepEqual(h.events[0].payload, { appKey: "COURIER", configVersion: 2, trigger: "ADMIN" });
    assert.equal((h.events[1].payload as any).resource, "app-experience");
    assert.ok(!JSON.stringify(h.events).includes("OPS-4711"));
    h.bus.fail = true;
    const r = await h.call("DELETE", "/admin/app-experience/COURIER/emergency", { token: emergency.token, body: { reason: REASON } });
    assert.equal(r.status, 200);
    assert.equal(h.store.configs.get(AppExperienceKey.COURIER)!.emergencyMode, "NONE");
  });
});

describe("cache disabled (REDIS_ENABLED=false)", () => {
  setup({ cache: new NoCache() });

  test("nothing to invalidate: reported as invalidated", async () => {
    const r = await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "1.0.0" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.cacheInvalidated, true);
  });
});

// ===========================================================================

describe("concurrent modifications", () => {
  setup();

  test("same expectedConfigVersion from 10 admins at once: exactly one wins, the rest get 409, one audit row", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: `1.0.${i}`, expectedConfigVersion: 1 } }),
      ),
    );
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1);
    for (const r of results.filter((r) => r.status !== 200)) {
      assert.equal(r.status, 409);
      assert.equal(r.body.message, "config_version_conflict");
    }
    assert.equal(h.store.audit.length, 1);
    assert.equal(h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion, 2);
    assert.equal(h.store.configs.get(AppExperienceKey.CUSTOMER)!.latestVersionAndroid, ok[0].body.data.config.latestVersionAndroid);
  });

  test("a client that re-reads before each write never conflicts: versions consecutive, one audit row per write", async () => {
    const versions: number[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await h.call("PUT", "/admin/app-experience/MERCHANT", { token: control.token, body: { latestVersionAndroid: `2.0.${i}` } });
      assert.equal(r.status, 200);
      versions.push(r.body.data.configVersion);
    }
    assert.deepEqual(versions, [2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(h.store.audit.length, 8);
  });

  test("concurrent emergency activations from the same version: one succeeds, the rest 409 config_version_conflict", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        h.call("POST", "/admin/app-experience/COURIER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON, expectedConfigVersion: 1 } }),
      ),
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 409 && r.body.message === "config_version_conflict").length, 4);
    assert.equal(h.store.audit.length, 1);
  });

  test("concurrent schedule and cancel of one rule from the same version: exactly one transition happens", async () => {
    const rule = await createRule(AppExperienceKey.CUSTOMER, maintenance());
    const base = `/admin/app-experience/CUSTOMER/rules/${rule.id}`;
    const v = h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion;
    const results = await Promise.all([
      h.call("POST", `${base}/schedule`, { token: control.token, body: { expectedConfigVersion: v } }),
      h.call("POST", `${base}/schedule`, { token: control.token, body: { expectedConfigVersion: v } }),
      h.call("DELETE", base, { token: control.token, body: { expectedConfigVersion: v } }),
      h.call("DELETE", base, { token: control.token, body: { expectedConfigVersion: v } }),
    ]);
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.message === "config_version_conflict"));
    assert.ok(["SCHEDULED", "CANCELLED"].includes(h.store.rules.get(rule.id)!.status));
    assert.equal(h.store.audit.length, 2, "create + exactly one transition");
    assert.equal(h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion, v + 1);
  });

  test("different apps don't block each other", async () => {
    const results = await Promise.all(ALL_KEYS.map((k) => h.call("PUT", `/admin/app-experience/${k}`, { token: control.token, body: { latestVersionIos: "1.2.3", expectedConfigVersion: 1 } })));
    assert.ok(results.every((r) => r.status === 200));
  });
});

describe("emergency stays APP_EMERGENCY-only with every other permission held", () => {
  setup();
  test("an admin with every permission except APP_EMERGENCY can't touch emergencies", async () => {
    const allButEmergency = makeAdmin(
      h.auth,
      ALL_PERMS.filter((p) => p !== APP_EMERGENCY),
    );
    for (const key of ALL_KEYS) {
      for (const method of ["POST", "DELETE"]) {
        const r = await h.call(method, `/admin/app-experience/${key}/emergency`, { token: allButEmergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
        assert.equal(r.status, 403);
      }
    }
    assert.ok(h.auth.calls.every((c) => c.permission !== APP_EMERGENCY));
    assert.equal(h.store.audit.length, 0);
    assert.ok([...h.store.configs.values()].every((c) => c.emergencyMode === AppExperienceEmergencyMode.NONE));
  });
});

// ===========================================================================
// Final review: retry protection (expectedConfigVersion required on every write)

describe("write retry protection: expectedConfigVersion is required", () => {
  setup();

  /** Every write endpoint with an otherwise valid body. Rule ids come from a fresh DRAFT rule. */
  const writes = async () => {
    const draft = await createRule(AppExperienceKey.CUSTOMER, maintenance());
    const r = `/admin/app-experience/CUSTOMER/rules/${draft.id}`;
    return [
      { name: "PUT baseline", method: "PUT", path: "/admin/app-experience/CUSTOMER", body: { latestVersionIos: "4.0.0" }, who: control },
      { name: "POST emergency", method: "POST", path: "/admin/app-experience/CUSTOMER/emergency", body: { mode: "MAINTENANCE", reason: REASON }, who: emergency },
      { name: "DELETE emergency", method: "DELETE", path: "/admin/app-experience/CUSTOMER/emergency", body: { reason: REASON }, who: emergency },
      { name: "POST rule", method: "POST", path: "/admin/app-experience/CUSTOMER/rules", body: announcement(), who: control },
      { name: "PUT rule", method: "PUT", path: r, body: { priority: 5 }, who: control },
      { name: "schedule rule", method: "POST", path: `${r}/schedule`, body: {}, who: control },
      { name: "cancel rule", method: "DELETE", path: r, body: {}, who: control },
    ];
  };

  const sideEffects = () => ({
    audit: h.store.audit.length,
    events: h.events.length,
    dels: h.cache.dels.length,
    version: h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion,
    rules: JSON.stringify([...h.store.rules.values()]),
    config: JSON.stringify(h.store.configs.get(AppExperienceKey.CUSTOMER)),
  });

  test("missing or invalid on every write endpoint → 400; nothing written, audited, published or invalidated", async () => {
    const list = await writes();
    // Activate first so that DELETE emergency would otherwise be valid
    await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    const before = sideEffects();
    for (const w of list) {
      const missing = await h.call(w.method, w.path, { token: w.who.token, body: w.body, noVersion: true });
      assert.equal(missing.status, 400, `${w.name}: ${missing.body?.message}`);
      assert.equal(missing.body.message, "expected_config_version_required", w.name);
      const noBody = await h.call(w.method, w.path, { token: w.who.token, noVersion: true });
      assert.equal(noBody.status, 400, w.name);
      for (const bad of [null, 0, -1, 1.5, "3", true, [3], 2 ** 32]) {
        const r = await h.call(w.method, w.path, { token: w.who.token, body: { ...w.body, expectedConfigVersion: bad }, noVersion: true });
        assert.equal(r.status, 400, `${w.name} ${JSON.stringify(bad)}`);
        assert.equal(r.body.message, bad === null ? "expected_config_version_required" : "invalid_expected_config_version", `${w.name} ${JSON.stringify(bad)}`);
      }
    }
    assert.deepEqual(sideEffects(), before);
  });

  test("stale version on every write endpoint → 409 config_version_conflict; nothing written, audited, published or invalidated", async () => {
    const list = await writes();
    await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    const current = h.store.configs.get(AppExperienceKey.CUSTOMER)!.configVersion;
    const before = sideEffects();
    for (const w of list) {
      for (const stale of [current - 1, 1, current + 1]) {
        const r = await h.call(w.method, w.path, { token: w.who.token, body: { ...w.body, expectedConfigVersion: stale } });
        assert.equal(r.status, 409, `${w.name} v${stale}: ${r.body?.message}`);
        assert.equal(r.body.message, "config_version_conflict");
      }
    }
    assert.deepEqual(sideEffects(), before);
  });

  test("the version is checked before state checks: a retried emergency activation/deactivation is a version conflict", async () => {
    const path = "/admin/app-experience/COURIER/emergency";
    const on = { mode: "MAINTENANCE", reason: REASON, expectedConfigVersion: 1 };
    assert.equal((await h.call("POST", path, { token: emergency.token, body: on })).status, 200);
    const retryOn = await h.call("POST", path, { token: emergency.token, body: on });
    assert.equal(retryOn.status, 409);
    assert.equal(retryOn.body.message, "config_version_conflict");
    const off = { reason: REASON, expectedConfigVersion: 2 };
    assert.equal((await h.call("DELETE", path, { token: emergency.token, body: off })).status, 200);
    const retryOff = await h.call("DELETE", path, { token: emergency.token, body: off });
    assert.equal(retryOff.status, 409);
    assert.equal(retryOff.body.message, "config_version_conflict");
    assert.deepEqual(h.store.audit.map((a) => a.action), ["EMERGENCY_ACTIVATE", "EMERGENCY_DEACTIVATE"]);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.events.length, 4, "two writes × (APP_CONFIG_CHANGED + ADMIN_DATA_CHANGED); none for the retries");
    assert.equal(h.store.configs.get(AppExperienceKey.COURIER)!.configVersion, 3);
  });

  test("a retried create-rule request creates one rule, one audit row, one set of events", async () => {
    const body = { ...maintenance(), expectedConfigVersion: 1 };
    const first = await h.call("POST", "/admin/app-experience/MERCHANT/rules", { token: control.token, body, headers: { "x-correlation-id": "create-1" } });
    assert.equal(first.status, 201);
    for (let i = 0; i < 3; i++) {
      const retry = await h.call("POST", "/admin/app-experience/MERCHANT/rules", { token: control.token, body, headers: { "x-correlation-id": "create-1" } });
      assert.equal(retry.status, 409);
      assert.equal(retry.body.message, "config_version_conflict");
    }
    assert.equal(h.store.rules.size, 1);
    assert.equal(h.store.audit.length, 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.events.length, 2);
    assert.equal(h.store.configs.get(AppExperienceKey.MERCHANT)!.configVersion, 2);
    // The client learns the outcome by reading, e.g. the audit trail by correlation id
    const trail = await h.call("GET", `/admin/app-experience/MERCHANT/rules/${first.body.data.rule.id}/audit`, { token: control.token });
    assert.equal(trail.body.data.entries[0].correlationId, "create-1");
  });

  test("retries of every other write after it committed: one change, one audit row, version +1", async () => {
    const draft = await createRule(AppExperienceKey.DELIVERY_OFFICE, maintenance());
    const r = `/admin/app-experience/DELIVERY_OFFICE/rules/${draft.id}`;
    const steps: [string, string, Record<string, unknown>][] = [
      ["PUT", "/admin/app-experience/DELIVERY_OFFICE", { latestVersionAndroid: "3.0.0" }],
      ["PUT", r, { priority: 9 }],
      ["POST", `${r}/schedule`, {}],
      ["DELETE", r, {}],
    ];
    for (const [method, path, body] of steps) {
      const v = h.store.configs.get(AppExperienceKey.DELIVERY_OFFICE)!.configVersion;
      const audit = h.store.audit.length;
      const payload = { ...body, expectedConfigVersion: v };
      assert.equal((await h.call(method, path, { token: control.token, body: payload })).status, 200, `${method} ${path}`);
      const retry = await h.call(method, path, { token: control.token, body: payload });
      assert.equal(retry.status, 409, `${method} ${path} retry`);
      assert.equal(retry.body.message, "config_version_conflict");
      assert.equal(h.store.audit.length, audit + 1);
      assert.equal(h.store.configs.get(AppExperienceKey.DELIVERY_OFFICE)!.configVersion, v + 1);
    }
  });

  test("lost response with the original still in flight: original and retry race, exactly one applies", async () => {
    const body = { ...announcement(), expectedConfigVersion: 1 };
    const [a, b] = await Promise.all([
      h.call("POST", "/admin/app-experience/COURIER/rules", { token: control.token, body }),
      h.call("POST", "/admin/app-experience/COURIER/rules", { token: control.token, body }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(h.store.rules.size, 1);
    assert.equal(h.store.audit.length, 1);
  });

  test("rejected writes publish no events", async () => {
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionIos: "1.0.0" }, noVersion: true });
    await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionIos: "1.0.0", expectedConfigVersion: 7 } });
    await h.call("POST", "/admin/app-experience/CUSTOMER/rules", { token: control.token, body: { ...maintenance(), expectedConfigVersion: 9 } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.events.length, 0);
  });
});

// ===========================================================================
// Final review: the public read / admin write race and the version fence

describe("snapshot race: version fence", () => {
  setup({ secondInvalidationDelayMs: 0 });

  const KEY = AppExperienceKey.CUSTOMER;
  const snapKey = appConfigSnapshotKey(KEY);
  const cachedVersion = () => {
    const raw = h.cache.store.get(snapKey);
    return raw ? JSON.parse(raw).config.configVersion : null;
  };
  /** Starts a public read that stops at the gate; returns [response promise, release]. */
  const pausedRead = async (gate: "gateAfterConfigRead" | "gateAfterRulesRead") => {
    let release!: () => void;
    h.store[gate] = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (h.store.onGate = r));
    const pending = publicCfg(KEY);
    await reached;
    h.store[gate] = null;
    h.store.onGate = null;
    return [pending, release] as const;
  };

  test("old rows read before the commit, stored after both invalidation attempts → refused; never served afterwards", async () => {
    const [pending, release] = await pausedRead("gateAfterRulesRead");
    // Admin commits while the reader holds pre-commit rows (config v1, no emergency)
    const w = await h.call("POST", `/admin/app-experience/${KEY}/emergency`, { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON } });
    assert.equal(w.status, 200);
    assert.equal(h.cache.dels.length, 1, "the invalidation already ran");
    release();
    const old = await pending;
    // That request started before the commit: its own answer is the old one…
    assert.equal(old.body.data.effective.mode, "NORMAL");
    // …but it could not put the old snapshot into Redis
    assert.deepEqual(h.cache.refused, [{ key: snapKey, version: 1 }]);
    assert.equal(cachedVersion(), null);
    const fresh = await publicCfg(KEY);
    assert.equal(fresh.body.data.effective.source, "EMERGENCY");
    assert.equal(cachedVersion(), 2);
  });

  test("config read before the commit, rules after it (mixed rows) → labelled with the OLD version, refused", async () => {
    const [pending, release] = await pausedRead("gateAfterConfigRead");
    const w = await h.call("POST", `/admin/app-experience/${KEY}/rules`, { token: control.token, body: maintenance({ status: "SCHEDULED" }) });
    assert.equal(w.status, 201);
    release();
    await pending;
    assert.deepEqual(h.cache.refused, [{ key: snapKey, version: 1 }]);
    assert.equal(cachedVersion(), null);
    const fresh = await publicCfg(KEY);
    assert.equal(fresh.body.data.configVersion, 2);
    assert.equal(fresh.body.data.effective.ruleId, w.body.data.rule.id);
    assert.equal(cachedVersion(), 2);
  });

  test("a stale snapshot can never replace a newer one, whatever the order of arrival", async () => {
    await h.call("PUT", `/admin/app-experience/${KEY}`, { token: control.token, body: { latestVersionIos: "1.0.0" } });
    await h.call("PUT", `/admin/app-experience/${KEY}`, { token: control.token, body: { latestVersionIos: "1.0.1" } });
    await publicCfg(KEY);
    assert.equal(cachedVersion(), 3);
    for (const v of [1, 2]) assert.equal(await h.cache.setVersioned(snapKey, { v: 1, config: { configVersion: v } }, 30, v), false);
    assert.equal(cachedVersion(), 3);
    // The fence only moves up: a late fence-and-delete of an older version doesn't lower it
    await h.cache.fenceAndDelete(snapKey, 2, 3600);
    assert.equal(h.cache.fences.get(snapKey), 3);
  });

  test("concurrent public reads and admin updates: afterwards Redis never holds an older version than MySQL", async () => {
    for (let round = 0; round < 5; round++) {
      const reads = Array.from({ length: 10 }, () => publicCfg(KEY, "?platform=android&version=1.0.0"));
      const write = h.call("PUT", `/admin/app-experience/${KEY}`, { token: control.token, body: { latestVersionIos: `5.0.${round}` } });
      const settled = await Promise.all([...reads, write]);
      assert.ok(settled.every((r) => r.status === 200));
      const cached = cachedVersion();
      assert.ok(cached === null || cached === h.store.configs.get(KEY)!.configVersion, `round ${round}: cached v${cached}`);
      const after = await publicCfg(KEY);
      assert.equal(after.body.data.configVersion, h.store.configs.get(KEY)!.configVersion);
    }
  });

  test("other apps' snapshots and fences are untouched", async () => {
    for (const k of ALL_KEYS) await publicCfg(k);
    await h.call("PUT", `/admin/app-experience/${KEY}`, { token: control.token, body: { latestVersionIos: "1.0.0" } });
    assert.deepEqual([...h.cache.fences.keys()], [snapKey]);
    for (const k of ALL_KEYS.filter((k) => k !== KEY)) assert.ok(h.cache.store.has(appConfigSnapshotKey(k)), k);
  });

  test("Redis unavailable: writes succeed (cacheInvalidated=false), every read goes to the database and is current", async () => {
    h.cache.down = true;
    const w = await h.call("PUT", `/admin/app-experience/${KEY}`, { token: control.token, body: { minVersionAndroid: "9.0.0", storeUrlAndroid: "https://p.example/x" } });
    assert.equal(w.status, 200);
    assert.equal(w.body.data.cacheInvalidated, false);
    assert.equal(h.cache.dels.length, 2, "one retry");
    const r = await publicCfg(KEY, "?platform=android&version=1.0.0");
    assert.equal(r.body.data.effective.mode, "FORCE_UPDATE");
    assert.equal(r.body.data.configVersion, 2);
  });
});

// ===========================================================================
// MEM admin integration: app-wide history (read-only view over the existing audit rows)

describe("app history", () => {
  setup();

  const history = (appKey: AppExperienceKey, who: Admin, q = "") =>
    h.call("GET", `/admin/app-experience/${appKey}/history${q}`, { token: who.token });

  test("one app's config and rule entries, newest first; other apps never included", async () => {
    const r1 = await createRule(AppExperienceKey.CUSTOMER, maintenance());
    let v = (await h.call("GET", "/admin/app-experience/CUSTOMER", { token: control.token })).body.data.config.configVersion;
    let r = await h.call("PUT", "/admin/app-experience/CUSTOMER", { token: control.token, body: { latestVersionAndroid: "3.0.0", expectedConfigVersion: v } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    v = r.body.data.configVersion;
    r = await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON, expectedConfigVersion: v } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await createRule(AppExperienceKey.MERCHANT, announcement());

    for (const who of [control, emergency]) {
      const res = await history(AppExperienceKey.CUSTOMER, who);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const entries = res.body.data.entries;
      assert.deepEqual(
        entries.map((e: any) => e.action),
        ["EMERGENCY_ACTIVATE", "APP_CONFIG_UPDATE", "RULE_CREATE"],
      );
      assert.equal(entries[2].entityType, "APP_EXPERIENCE_RULE");
      assert.equal(entries[2].entityId, r1.id);
      assert.equal(entries[0].reason, REASON);
      assert.equal(entries[1].before.latestVersionAndroid, null);
      assert.equal(entries[1].after.latestVersionAndroid, "3.0.0");
      for (const e of entries) {
        assert.ok(e.after.configVersion >= 1, "configVersion recorded");
        assert.ok(!JSON.stringify(e).toLowerCase().includes("bearer"), "no token");
      }
    }
    const merchant = (await history(AppExperienceKey.MERCHANT, control)).body.data.entries;
    assert.deepEqual(merchant.map((e: any) => e.action), ["RULE_CREATE"]);
    assert.equal((await history(AppExperienceKey.COURIER, control)).body.data.entries.length, 0);
  });

  test("limit 1–200 (default 50); unknown app → 404; nothing written or published", async () => {
    for (let i = 0; i < 3; i++) await createRule(AppExperienceKey.CUSTOMER, announcement({ titleEn: `n${i}` }));
    const auditBefore = h.store.audit.length;
    const outboxBefore = h.store.outbox.length;
    assert.equal((await history(AppExperienceKey.CUSTOMER, control, "?limit=2")).body.data.entries.length, 2);
    assert.equal((await history(AppExperienceKey.CUSTOMER, control)).body.data.entries.length, 3);
    for (const bad of ["0", "201", "x", "-1"]) {
      assert.equal((await history(AppExperienceKey.CUSTOMER, control, `?limit=${bad}`)).status, 400, bad);
    }
    const unknown = await h.call("GET", "/admin/app-experience/ADMIN/history", { token: control.token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, "unknown_app_key");
    assert.equal(h.store.audit.length, auditBefore);
    assert.equal(h.store.outbox.length, outboxBefore);
  });

  test("only GET: the history can't be written, edited or deleted through the API", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await h.call(method, "/admin/app-experience/CUSTOMER/history", { token: control.token, body: { expectedConfigVersion: 1 } });
      assert.ok(r.status === 404 || r.status === 405, `${method} → ${r.status}`);
    }
  });
});
