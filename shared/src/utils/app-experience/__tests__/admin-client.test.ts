import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AdminPermission } from "../../../enums/admin-permission.enum.js";
import { AppExperienceEmergencyMode, AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus, ClientPlatform } from "../../../enums/app-experience.enum.js";
import { ADMIN_RESOURCE_INVALIDATIONS, AdminQueryKeys, adminInvalidationsFor } from "../../admin-realtime.js";
import {
  MEM_ADMIN_APPS,
  MemAdminContractError,
  MemAdminQueryKeys,
  createMemAdminApi,
  emptyMemRuleForm,
  isMemConfigConflict,
  isMemPermissionProblem,
  memAdminCapabilities,
  memAdminError,
  memAppSummary,
  memBaselineChanges,
  memBaselineFormFrom,
  memForceUpdateAffectsAllBuilds,
  memIsoToLocalInput,
  memLocalInputToIso,
  memRuleActions,
  memRuleCreateBody,
  memRuleFormFrom,
  memRuleUpdateBody,
  type MemAdminConfigView,
  type MemAdminHttp,
  type MemAdminRuleView,
} from "../admin-client.js";
import { HOUR, T0, body, data, iso } from "./client-fixtures.js";

// MEM admin integration: the contract both admin apps use (endpoints, bodies, parsing) and the
// display-only helpers. Paths are relative to the admin apps' API base (/api/v1).

const config = (over: Partial<MemAdminConfigView> = {}): MemAdminConfigView => ({
  appKey: AppExperienceKey.CUSTOMER,
  minVersionAndroid: null,
  minVersionIos: null,
  latestVersionAndroid: "2.0.0",
  latestVersionIos: null,
  storeUrlAndroid: "https://play.google.com/store/apps/details?id=x",
  storeUrlIos: null,
  emergency: { active: false, mode: AppExperienceEmergencyMode.NONE, reason: null, blockNewWork: false, setBy: null, setAt: null },
  configVersion: 7,
  updatedBy: "admin-1",
  updatedAt: iso(T0),
  ...over,
});

const rule = (over: Partial<MemAdminRuleView> = {}): MemAdminRuleView => ({
  id: "r-1",
  appKey: AppExperienceKey.CUSTOMER,
  mode: AppExperienceRuleMode.MAINTENANCE,
  status: AppExperienceRuleStatus.DRAFT,
  titleAr: "صيانة",
  titleEn: "Maintenance",
  bodyAr: "نص",
  bodyEn: "Body",
  imageUrl: null,
  countdownTo: null,
  ctaLabelAr: null,
  ctaLabelEn: null,
  ctaUrl: null,
  startsAt: iso(T0 + HOUR),
  endsAt: iso(T0 + 2 * HOUR),
  priority: 0,
  allowActiveWork: true,
  blockNewWork: true,
  dismissible: true,
  createdBy: "a",
  updatedBy: "a",
  createdAt: iso(T0),
  updatedAt: iso(T0),
  ...over,
});

type Call = { method: string; url: string; params?: unknown; data?: unknown };
const recorder = (reply: (c: Call) => unknown) => {
  const calls: Call[] = [];
  const http: MemAdminHttp = {
    get: async (url, cfg) => {
      const c = { method: "GET", url, params: cfg?.params };
      calls.push(c);
      return { data: reply(c) };
    },
    post: async (url, d) => {
      const c = { method: "POST", url, data: d };
      calls.push(c);
      return { data: reply(c) };
    },
    put: async (url, d) => {
      const c = { method: "PUT", url, data: d };
      calls.push(c);
      return { data: reply(c) };
    },
    delete: async (url, cfg) => {
      const c = { method: "DELETE", url, data: cfg?.data };
      calls.push(c);
      return { data: reply(c) };
    },
  };
  return { calls, api: createMemAdminApi(http) };
};

describe("admin API client: endpoints and bodies", () => {
  test("every call targets the documented admin route; never the public or internal availability endpoints", async () => {
    const { calls, api } = recorder((c) =>
      c.url.includes("/preview")
        ? body({ at: iso(T0), includedRuleIds: [], response: data() })
        : body({ apps: [], config: config(), rule: rule(), rules: [], total: 0, limit: 50, offset: 0, entries: [], permissions: [], userId: "u", configVersion: 8, cacheInvalidated: true }),
    );
    const K = AppExperienceKey.CUSTOMER;
    await api.myPermissions();
    await api.listApps();
    await api.getApp(K);
    await api.updateBaseline(K, { minVersionAndroid: "1.0.0" }, 7, "  release  ");
    await api.activateEmergency(K, { mode: AppExperienceEmergencyMode.MAINTENANCE, reason: "Payment outage OPS-1", blockNewWork: true }, 7);
    await api.deactivateEmergency(K, "Resolved incident OPS-1", 8);
    await api.configAudit(K, 20);
    await api.history(K, 30);
    await api.preview(K, { platform: ClientPlatform.ANDROID, version: "1.0", at: iso(T0), includeRuleIds: ["a", "b"] });
    await api.listRules(K, { status: AppExperienceRuleStatus.SCHEDULED, limit: 10, offset: 20 });
    await api.getRule(K, "r 1");
    await api.createRule(K, { mode: AppExperienceRuleMode.ANNOUNCEMENT }, 7);
    await api.updateRule(K, "r-1", { priority: 3 }, 7, "");
    await api.scheduleRule(K, "r-1", 7);
    await api.cancelRule(K, "r-1", 7, "no longer needed");
    await api.ruleAudit(K, "r-1");

    const B = "/marketing/admin/app-experience";
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        "GET /auth/admin/permissions/me",
        `GET ${B}`,
        `GET ${B}/CUSTOMER`,
        `PUT ${B}/CUSTOMER`,
        `POST ${B}/CUSTOMER/emergency`,
        `DELETE ${B}/CUSTOMER/emergency`,
        `GET ${B}/CUSTOMER/audit`,
        `GET ${B}/CUSTOMER/history`,
        `GET ${B}/CUSTOMER/preview?platform=android&version=1.0&at=${encodeURIComponent(iso(T0))}&includeRuleId=a&includeRuleId=b`,
        `GET ${B}/CUSTOMER/rules`,
        `GET ${B}/CUSTOMER/rules/r%201`,
        `POST ${B}/CUSTOMER/rules`,
        `PUT ${B}/CUSTOMER/rules/r-1`,
        `POST ${B}/CUSTOMER/rules/r-1/schedule`,
        `DELETE ${B}/CUSTOMER/rules/r-1`,
        `GET ${B}/CUSTOMER/rules/r-1/audit`,
      ],
    );
    for (const c of calls) {
      assert.ok(!c.url.includes("/internal/"), c.url);
      assert.ok(!c.url.includes("/public/"), c.url);
      assert.ok(!c.url.includes("ADMIN"), c.url);
    }
    // Writes always carry expectedConfigVersion; reason trimmed, omitted when blank
    assert.deepEqual(calls[3].data, { minVersionAndroid: "1.0.0", expectedConfigVersion: 7, reason: "release" });
    assert.deepEqual(calls[4].data, { mode: "MAINTENANCE", reason: "Payment outage OPS-1", blockNewWork: true, expectedConfigVersion: 7 });
    assert.deepEqual(calls[5].data, { reason: "Resolved incident OPS-1", expectedConfigVersion: 8 });
    assert.deepEqual(calls[12].data, { priority: 3, expectedConfigVersion: 7 });
    assert.deepEqual(calls[13].data, { expectedConfigVersion: 7 });
    assert.deepEqual(calls[14].data, { expectedConfigVersion: 7, reason: "no longer needed" });
    assert.deepEqual(calls[6].params, { limit: 20 });
    assert.deepEqual(calls[7].params, { limit: 30 });
    assert.deepEqual(calls[9].params, { limit: 10, offset: 20, status: "SCHEDULED" });
  });

  test("mutation results: config/rule, configVersion, cacheInvalidated", async () => {
    const { api } = recorder(() => body({ config: config({ configVersion: 9 }), configVersion: 9, cacheInvalidated: false }));
    const r = await api.updateBaseline(AppExperienceKey.MERCHANT, { latestVersionIos: "3.0.0" }, 8);
    assert.equal(r.configVersion, 9);
    assert.equal(r.cacheInvalidated, false);
    assert.equal(r.data.configVersion, 9);
  });

  test("a 2xx without the documented shape is never treated as success", async () => {
    for (const bad of [null, {}, { success: false, data: {} }, { success: true }, { success: true, data: { configVersion: "x" } }]) {
      const { api } = recorder(() => bad);
      await assert.rejects(() => api.updateBaseline(AppExperienceKey.CUSTOMER, {}, 1), MemAdminContractError);
    }
    const { api } = recorder(() => body({ at: iso(T0), includedRuleIds: [], response: { nope: true } }));
    await assert.rejects(() => api.preview(AppExperienceKey.CUSTOMER), MemAdminContractError);
    const wrongApp = recorder(() => body({ at: iso(T0), includedRuleIds: [], response: data({ appKey: "MERCHANT" }) }));
    await assert.rejects(() => wrongApp.api.preview(AppExperienceKey.CUSTOMER), MemAdminContractError);
  });

  test("preview response is parsed by the public client parser", async () => {
    const { api } = recorder(() => body({ at: iso(T0), includedRuleIds: ["r-1"], response: data({ mode: "MAINTENANCE", nextTransitionAt: T0 + HOUR }) }));
    const p = await api.preview(AppExperienceKey.CUSTOMER, { includeRuleIds: ["r-1"] });
    assert.equal(p.response.effective.mode, "MAINTENANCE");
    assert.deepEqual(p.includedRuleIds, ["r-1"]);
    const s = memAppSummary(config(), p);
    assert.equal(s.mode, "MAINTENANCE");
    assert.equal(s.ruleId, "rule-1");
    assert.equal(s.nextTransitionAt, iso(T0 + HOUR));
    assert.equal(s.affected, true);
  });
});

describe("apps, permissions, errors", () => {
  test("the five public apps; never ADMIN", () => {
    assert.deepEqual(
      MEM_ADMIN_APPS.map((a) => a.key),
      ["CUSTOMER", "MERCHANT", "DELIVERY_OFFICE", "COURIER", "FREE_COURIER"],
    );
    assert.ok(!MEM_ADMIN_APPS.some((a) => (a.key as string) === "ADMIN"));
  });

  test("capabilities mirror the backend: exact permissions, neither implies the other, nothing else counts", () => {
    assert.deepEqual(memAdminCapabilities([]), { canRead: false, canControl: false, canEmergency: false });
    assert.deepEqual(memAdminCapabilities(null), { canRead: false, canControl: false, canEmergency: false });
    assert.deepEqual(memAdminCapabilities([AdminPermission.APP_CONTROL]), { canRead: true, canControl: true, canEmergency: false });
    assert.deepEqual(memAdminCapabilities([AdminPermission.APP_EMERGENCY]), { canRead: true, canControl: false, canEmergency: true });
    assert.deepEqual(
      memAdminCapabilities([AdminPermission.MARKETING_APPROVE, AdminPermission.MARKETING_MANAGE, AdminPermission.ADMIN_PERMISSIONS_MANAGE]),
      { canRead: false, canControl: false, canEmergency: false },
    );
  });

  test("error classification", () => {
    const http = (status: number, message: string) => ({ response: { status, data: { message } } });
    assert.equal(isMemConfigConflict(http(409, "config_version_conflict")), true);
    assert.equal(isMemConfigConflict(http(409, "concurrent_modification")), true);
    assert.equal(isMemConfigConflict(http(409, "emergency_already_active")), false);
    assert.equal(isMemPermissionProblem(http(403, "insufficient_permissions")), true);
    assert.equal(isMemPermissionProblem(http(401, "stale_permission_claim")), true);
    assert.equal(isMemPermissionProblem(http(503, "permission_check_unavailable")), false);
    assert.deepEqual(memAdminError(new Error("x")), { status: null, code: "network_error", network: true });
    assert.deepEqual(memAdminError(http(400, "Bad <b>")), { status: 400, code: "http_400", network: false });
    assert.equal(memAdminError(new MemAdminContractError("x")).code, "unexpected_response");
  });
});

describe("forms (shape only)", () => {
  test("create body: only the fields of the rule's mode", () => {
    const a = memRuleCreateBody({ ...emptyMemRuleForm(AppExperienceRuleMode.ANNOUNCEMENT, iso(T0)), titleAr: " ع ", countdownTo: iso(T0) }, false);
    assert.equal(a.status, "DRAFT");
    assert.equal(a.titleAr, "ع");
    assert.equal(a.dismissible, true);
    assert.ok(!("blockNewWork" in a) && !("allowActiveWork" in a) && !("countdownTo" in a));
    const m = memRuleCreateBody(emptyMemRuleForm(AppExperienceRuleMode.MAINTENANCE), true);
    assert.equal(m.status, "SCHEDULED");
    assert.ok("blockNewWork" in m && !("dismissible" in m) && !("countdownTo" in m));
    const c = memRuleCreateBody({ ...emptyMemRuleForm(AppExperienceRuleMode.COMING_SOON), countdownTo: iso(T0) }, true);
    assert.equal(c.countdownTo, iso(T0));
    // Not an integer: sent as typed so the backend reports it
    assert.equal(memRuleCreateBody({ ...emptyMemRuleForm(AppExperienceRuleMode.MAINTENANCE), priority: "1.5" }, false).priority as unknown, "1.5");
  });

  test("update body: changed fields only; same instant in another notation is unchanged; mode never sent", () => {
    const r = rule();
    const f = memRuleFormFrom(r);
    assert.deepEqual(memRuleUpdateBody(r, f), {});
    assert.deepEqual(memRuleUpdateBody(r, { ...f, startsAt: r.startsAt.replace("Z", "+00:00") }), {});
    assert.deepEqual(memRuleUpdateBody(r, { ...f, priority: "5", endsAt: "" }), { endsAt: null, priority: 5 });
    assert.ok(!("mode" in memRuleUpdateBody(r, { ...f, mode: AppExperienceRuleMode.ANNOUNCEMENT })));
  });

  test("baseline: changed fields only, emptied → null", () => {
    const c = config();
    const f = memBaselineFormFrom(c);
    assert.deepEqual(memBaselineChanges(c, f), {});
    assert.deepEqual(memBaselineChanges(c, { ...f, latestVersionAndroid: "", minVersionIos: " 1.0.0 " }), { minVersionIos: "1.0.0", latestVersionAndroid: null });
  });

  test("force-update warning: a minimum above 1.0 forces every current build", () => {
    assert.deepEqual(memForceUpdateAffectsAllBuilds({ minVersionAndroid: "1.0.0", minVersionIos: "1.0" }), []);
    assert.deepEqual(memForceUpdateAffectsAllBuilds({ minVersionAndroid: "1.0.1", minVersionIos: "2" }), ["android", "ios"]);
    assert.deepEqual(memForceUpdateAffectsAllBuilds({ minVersionAndroid: "", minVersionIos: "not-a-version" }), []);
  });

  test("datetime-local round trip in the device zone", () => {
    const local = memIsoToLocalInput(iso(T0));
    assert.match(local, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(memLocalInputToIso(local), iso(T0));
    assert.equal(memLocalInputToIso("2030-02-30T10:00"), null);
    assert.equal(memLocalInputToIso("tomorrow"), null);
    assert.equal(memIsoToLocalInput(null), "");
  });

  test("rule actions offered follow the status model and permissions", () => {
    const control = memAdminCapabilities([AdminPermission.APP_CONTROL]);
    const emergencyOnly = memAdminCapabilities([AdminPermission.APP_EMERGENCY]);
    assert.deepEqual(memRuleActions(rule(), T0, control), { edit: true, schedule: true, cancel: true, preview: true });
    assert.deepEqual(memRuleActions(rule(), T0, emergencyOnly), { edit: false, schedule: false, cancel: false, preview: true });
    const scheduled = rule({ status: AppExperienceRuleStatus.SCHEDULED });
    assert.deepEqual(memRuleActions(scheduled, T0, control), { edit: true, schedule: false, cancel: true, preview: true });
    assert.deepEqual(memRuleActions(scheduled, T0 + 3 * HOUR, control), { edit: false, schedule: false, cancel: false, preview: true });
    assert.deepEqual(memRuleActions(rule({ status: AppExperienceRuleStatus.CANCELLED }), T0, control), { edit: false, schedule: false, cancel: false, preview: false });
  });
});

describe("realtime: existing ADMIN_DATA_CHANGED protocol", () => {
  test("resource app-experience invalidates the MEM admin queries", () => {
    assert.equal(AdminQueryKeys.appExperience, MemAdminQueryKeys.root);
    assert.deepEqual(ADMIN_RESOURCE_INVALIDATIONS["app-experience"], [MemAdminQueryKeys.root]);
    assert.deepEqual(adminInvalidationsFor("ADMIN_DATA_CHANGED", { resource: "app-experience", resourceId: "CUSTOMER", action: "RULE_SCHEDULE" } as { resource: string }), [
      MemAdminQueryKeys.root,
    ]);
    // APP_CONFIG_CHANGED goes to app rooms only; admins don't react to it
    assert.deepEqual(adminInvalidationsFor("APP_CONFIG_CHANGED", { appKey: "CUSTOMER" } as { resource?: string }), []);
  });
});

describe("error text keys", () => {
  test("known codes, templated field codes, unknown", async () => {
    const { memErrorKey } = await import("../admin-client.js");
    const known = (k: string) => ["mem.errors.config_version_conflict", "mem.fields.title_ar", "mem.fields.ends_at"].includes(k);
    assert.deepEqual(memErrorKey("config_version_conflict", known), { key: "mem.errors.config_version_conflict" });
    assert.deepEqual(memErrorKey("invalid_title_ar", known), { key: "mem.errors.field_invalid", field: "mem.fields.title_ar" });
    assert.deepEqual(memErrorKey("title_ar_required", known), { key: "mem.errors.field_required", field: "mem.fields.title_ar" });
    assert.deepEqual(memErrorKey("ends_at_out_of_range", known), { key: "mem.errors.field_out_of_range", field: "mem.fields.ends_at" });
    assert.deepEqual(memErrorKey("invalid_something_else", known), { key: "" });
  });
});
