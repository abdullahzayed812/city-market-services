import "./helpers/env";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import {
  AdminPermission,
  AdminQueryKeys,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  ClientPlatform,
  MEM_ADMIN_APPS,
  MemAdminQueryKeys,
  adminInvalidationsFor,
  createMemAdminApi,
  emptyMemRuleForm,
  isMemConfigConflict,
  isMemPermissionProblem,
  memAdminError,
  memAppSummary,
  memBaselineChanges,
  memBaselineFormFrom,
  memErrorKey,
  memRuleCreateBody,
  memRuleFormFrom,
  memRuleUpdateBody,
  type MemAdminHttp,
} from "@city-market/shared";
import {
  HOUR,
  T0,
  makeAdmin,
  startHarness,
  type Harness,
} from "./helpers/admin-world";

// Cross-application contract (MEM admin integration): the shared admin client that BOTH the
// admin web dashboard and the admin mobile app use, run against the real marketing-service app.
// Paths, bodies, version handling, response parsing and error codes must line up end to end;
// the error codes the backend returns must all have a text in the admin apps' locale.

const iso = (ms: number) => new Date(ms).toISOString();
const REASON = "Payment provider outage, incident OPS-4711";

// The admin apps' locale (web/admin-dashboard is byte-identical to mobile/Admin's web.json)
const repo = path.resolve(__dirname, "../../../..");
const locale = (p: string) =>
  JSON.parse(fs.readFileSync(path.join(repo, p), "utf8"));
const LOCALES = {
  webEn: locale("web/admin-dashboard/src/locales/en/translation.json"),
  webAr: locale("web/admin-dashboard/src/locales/ar/translation.json"),
};
const mobilePath = path.join(repo, "mobile/Admin/src/locales/en/web.json");
const hasKey = (tree: any, key: string) =>
  key
    .split(".")
    .reduce((n, k) => (n && typeof n === "object" ? n[k] : undefined), tree) !==
  undefined;

/** An axios-like adapter over the harness: the admin apps' base URL is /api/v1, marketing is /marketing. */
const adapter = (h: Harness, token: string): MemAdminHttp => {
  const send = async (
    method: string,
    url: string,
    params?: Record<string, unknown>,
    body?: unknown,
  ) => {
    assert.ok(
      url.startsWith("/marketing/admin/app-experience"),
      `admin client must only call the admin API: ${url}`,
    );
    const qs = params
      ? `${url.includes("?") ? "&" : "?"}${new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString()}`
      : "";
    const r = await h.call(method, url.replace(/^\/marketing/, "") + qs, {
      token,
      body,
      noVersion: true,
    });
    if (r.status >= 400)
      throw Object.assign(new Error(`HTTP ${r.status}`), {
        response: { status: r.status, data: r.body },
      });
    return { data: r.body };
  };
  return {
    get: (url, cfg) => send("GET", url, cfg?.params),
    post: (url, data) => send("POST", url, undefined, data),
    put: (url, data) => send("PUT", url, undefined, data),
    delete: (url, cfg) => send("DELETE", url, undefined, cfg?.data),
  };
};

let h: Harness;
let control: ReturnType<typeof createMemAdminApi>;
let emergency: ReturnType<typeof createMemAdminApi>;
const codesSeen = new Set<string>();
const expectCode = async (
  p: Promise<unknown>,
  status: number,
  code: string,
) => {
  try {
    await p;
  } catch (e) {
    const err = memAdminError(e);
    assert.equal(err.status, status, JSON.stringify(err));
    assert.equal(err.code, code);
    codesSeen.add(code);
    return e;
  }
  assert.fail(`expected ${status} ${code}`);
};

describe("shared admin client ↔ marketing-service admin API", () => {
  beforeEach(async () => {
    h = await startHarness();
    control = createMemAdminApi(
      adapter(h, makeAdmin(h.auth, [AdminPermission.APP_CONTROL]).token),
    );
    emergency = createMemAdminApi(
      adapter(h, makeAdmin(h.auth, [AdminPermission.APP_EMERGENCY]).token),
    );
  });
  afterEach(() => h.close());

  test("overview: every app the client lists exists on the server; summaries come from the server's preview", async () => {
    const apps = await control.listApps();
    assert.deepEqual(
      apps.map((a) => a.appKey).sort(),
      MEM_ADMIN_APPS.map((a) => a.key).sort(),
    );
    for (const a of apps) {
      const p = await emergency.preview(a.appKey);
      const s = memAppSummary(a, p);
      assert.equal(s.mode, "NORMAL");
      assert.equal(s.source, "DEFAULT");
      assert.equal(s.configVersion, a.configVersion);
    }
  });

  test("full workflow: force update, rule lifecycle, emergency, preview, history", async () => {
    const K = AppExperienceKey.MERCHANT;
    let cfg = await control.getApp(K);

    // Force update: only changed fields, version from the read
    const base = memBaselineFormFrom(cfg);
    const up = await control.updateBaseline(
      K,
      memBaselineChanges(cfg, {
        ...base,
        minVersionAndroid: "1.0",
        storeUrlAndroid: "https://play.google.com/store/apps/details?id=m",
      }),
      cfg.configVersion,
      "release 1.0 floor",
    );
    assert.equal(up.configVersion, cfg.configVersion + 1);
    assert.equal(up.data.minVersionAndroid, "1.0.0");
    cfg = up.data;
    await expectCode(
      control.updateBaseline(
        K,
        memBaselineChanges(cfg, memBaselineFormFrom(cfg)),
        cfg.configVersion,
      ),
      400,
      "no_fields",
    );

    // Rule: create as draft (form body), edit (changed fields only), schedule, preview, cancel
    const form = {
      ...emptyMemRuleForm(AppExperienceRuleMode.MAINTENANCE, iso(T0 + HOUR)),
      titleAr: "صيانة",
      titleEn: "Maintenance",
      bodyAr: "نعود قريبا",
      bodyEn: "Back soon",
      endsAt: iso(T0 + 2 * HOUR),
    };
    const created = await control.createRule(
      K,
      memRuleCreateBody(form, false),
      cfg.configVersion,
    );
    assert.equal(created.data.status, AppExperienceRuleStatus.DRAFT);
    const rule = created.data;
    const edited = await control.updateRule(
      K,
      rule.id,
      memRuleUpdateBody(rule, { ...memRuleFormFrom(rule), priority: "7" }),
      created.configVersion,
    );
    assert.equal(edited.data.priority, 7);
    await expectCode(
      control.updateRule(
        K,
        rule.id,
        memRuleUpdateBody(edited.data, memRuleFormFrom(edited.data)),
        edited.configVersion,
      ),
      400,
      "no_fields",
    );

    // Impact of the draft before scheduling it: the server includes it on request
    const impact = await control.preview(K, {
      at: iso(T0 + HOUR + 1000),
      includeRuleIds: [rule.id],
      platform: ClientPlatform.ANDROID,
      version: "1.0",
    });
    assert.deepEqual(impact.includedRuleIds, [rule.id]);
    assert.equal(impact.response.effective.mode, "MAINTENANCE");
    assert.equal(impact.response.effective.ruleId, rule.id);
    assert.equal(
      (await control.preview(K, { at: iso(T0 + HOUR + 1000) })).response
        .effective.mode,
      "NORMAL",
      "draft alone changes nothing",
    );

    const scheduled = await control.scheduleRule(
      K,
      rule.id,
      edited.configVersion,
    );
    assert.equal(scheduled.data.status, AppExperienceRuleStatus.SCHEDULED);
    const later = await emergency.preview(K, { at: iso(T0 + HOUR + 1000) });
    assert.equal(later.response.effective.mode, "MAINTENANCE");
    assert.equal(
      (await emergency.preview(K)).response.nextTransitionAt,
      iso(T0 + HOUR),
      "next transition from the server",
    );
    const listed = await emergency.listRules(K, {
      status: AppExperienceRuleStatus.SCHEDULED,
    });
    assert.deepEqual(
      listed.rules.map((r) => r.id),
      [rule.id],
    );

    // Emergency: APP_EMERGENCY only; reason enforced by the server
    let version = scheduled.configVersion;
    await expectCode(
      control.activateEmergency(
        K,
        {
          mode: AppExperienceEmergencyMode.MAINTENANCE,
          reason: REASON,
          blockNewWork: true,
        },
        version,
      ),
      403,
      "insufficient_permissions",
    );
    await expectCode(
      emergency.activateEmergency(
        K,
        {
          mode: AppExperienceEmergencyMode.COMING_SOON,
          reason: "short",
          blockNewWork: false,
        },
        version,
      ),
      400,
      "reason_too_short",
    );
    const on = await emergency.activateEmergency(
      K,
      {
        mode: AppExperienceEmergencyMode.COMING_SOON,
        reason: REASON,
        blockNewWork: false,
      },
      version,
    );
    assert.equal(on.data.emergency.active, true);
    const now = memAppSummary(on.data, await emergency.preview(K));
    assert.equal(now.source, "EMERGENCY");
    assert.equal(now.mode, "COMING_SOON");
    await expectCode(
      emergency.activateEmergency(
        K,
        {
          mode: AppExperienceEmergencyMode.MAINTENANCE,
          reason: REASON,
          blockNewWork: true,
        },
        on.configVersion,
      ),
      409,
      "emergency_already_active",
    );
    const off = await emergency.deactivateEmergency(
      K,
      "Provider recovered, OPS-4711 closed",
      on.configVersion,
    );
    assert.equal(off.data.emergency.active, false);
    version = off.configVersion;

    // Stale version: a conflict the UI re-reads on
    const stale = await expectCode(
      control.cancelRule(K, rule.id, version - 1),
      409,
      "config_version_conflict",
    );
    assert.equal(isMemConfigConflict(stale), true);
    const cancelled = await control.cancelRule(
      K,
      rule.id,
      version,
      "not needed",
    );
    assert.equal(cancelled.data.status, AppExperienceRuleStatus.CANCELLED);
    await expectCode(
      control.scheduleRule(K, rule.id, cancelled.configVersion),
      409,
      "rule_cancelled",
    );

    // History: the app's config and rule entries, newest first; the rule's own trail
    const history = await emergency.history(K);
    assert.deepEqual(
      history.map((e) => e.action),
      [
        "RULE_CANCEL",
        "EMERGENCY_DEACTIVATE",
        "EMERGENCY_ACTIVATE",
        "RULE_SCHEDULE",
        "RULE_UPDATE",
        "RULE_CREATE",
        "APP_CONFIG_UPDATE",
      ],
    );
    assert.equal(history[0].reason, "not needed");
    const ruleTrail = await control.ruleAudit(K, rule.id);
    assert.deepEqual(
      ruleTrail.map((e) => e.action),
      ["RULE_CANCEL", "RULE_SCHEDULE", "RULE_UPDATE", "RULE_CREATE"],
    );
    assert.deepEqual(
      (await control.configAudit(K)).map((e) => e.action),
      ["EMERGENCY_DEACTIVATE", "EMERGENCY_ACTIVATE", "APP_CONFIG_UPDATE"],
    );

    // Every mutation produced the ADMIN_DATA_CHANGED event the admin apps refresh on
    const adminEvents = h.store.outbox.filter(
      (o) => o.type === "ADMIN_DATA_CHANGED",
    );
    assert.equal(adminEvents.length, 7, "one per successful write");
    for (const e of adminEvents) {
      assert.equal(e.payload.appKey, K);
      assert.deepEqual(
        adminInvalidationsFor(
          "ADMIN_DATA_CHANGED",
          e.payload as { resource?: string },
        ),
        [MemAdminQueryKeys.root],
      );
    }
    assert.equal(AdminQueryKeys.appExperience, MemAdminQueryKeys.root);
  });

  test("permission and validation failures are classified and translated", async () => {
    const K = AppExperienceKey.COURIER;
    const cfg = await control.getApp(K);
    const denied = await expectCode(
      emergency.updateBaseline(
        K,
        { latestVersionIos: "2.0.0" },
        cfg.configVersion,
      ),
      403,
      "insufficient_permissions",
    );
    assert.equal(isMemPermissionProblem(denied), true);
    await expectCode(
      control.updateBaseline(K, { minVersionIos: "2.0.0" }, cfg.configVersion),
      400,
      "store_url_required_ios",
    );
    await expectCode(
      control.updateBaseline(
        K,
        { minVersionAndroid: "x.y" },
        cfg.configVersion,
      ),
      400,
      "invalid_min_version_android",
    );
    await expectCode(
      control.createRule(
        K,
        {
          ...memRuleCreateBody(
            emptyMemRuleForm(AppExperienceRuleMode.ANNOUNCEMENT, iso(T0)),
            false,
          ),
        },
        cfg.configVersion,
      ),
      400,
      "title_ar_required",
    );
    await expectCode(
      control.createRule(
        K,
        memRuleCreateBody(
          {
            ...emptyMemRuleForm(AppExperienceRuleMode.ANNOUNCEMENT, iso(T0)),
            titleAr: "a",
            titleEn: "a",
            bodyAr: "b",
            bodyEn: "b",
            ctaUrl: "https://x.test",
          },
          false,
        ),
        cfg.configVersion,
      ),
      400,
      "cta_incomplete",
    );
    await expectCode(
      control.preview(K, { platform: "tv" as ClientPlatform }),
      400,
      "invalid_platform",
    );
  });

  test("every error code seen above has a text in both admin locales (en, ar), by key or field pattern", () => {
    assert.ok(codesSeen.size >= 10, `codes: ${[...codesSeen]}`);
    for (const [name, tree] of Object.entries(LOCALES)) {
      for (const code of codesSeen) {
        const { key, field } = memErrorKey(code, (k) => hasKey(tree, k));
        assert.ok(key, `${name}: no text for ${code}`);
        if (field) assert.ok(hasKey(tree, field), `${name}: ${field}`);
      }
    }
    // The mobile admin app ships the same web.json (identical file)
    if (fs.existsSync(mobilePath))
      assert.equal(
        fs.readFileSync(mobilePath, "utf8"),
        fs.readFileSync(
          path.join(
            repo,
            "web/admin-dashboard/src/locales/en/translation.json",
          ),
          "utf8",
        ),
      );
  });
});
