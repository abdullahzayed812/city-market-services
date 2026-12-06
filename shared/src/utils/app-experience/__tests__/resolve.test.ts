import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  AppExperienceEmergencyMode as Emergency,
  AppExperienceKey,
  AppExperienceMode as Mode,
  AppExperienceModeSource as Source,
  AppExperienceRuleMode as RuleMode,
  AppExperienceRuleStatus as Status,
  ClientPlatform,
} from "../../../enums/app-experience.enum.js";
import {
  AppExperienceConfigInput,
  AppExperienceRuleInput,
  nextTransitionAt,
  parseAppExperienceKey,
  parseClientPlatform,
  resolveAppExperience,
  toEpochMillis,
} from "../resolve.js";
import { APP_EXPERIENCE_HEADERS } from "../headers.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0); // 2026-06-01T12:00:00Z

const cfg = (o: Partial<AppExperienceConfigInput> = {}): AppExperienceConfigInput => ({
  appKey: AppExperienceKey.CUSTOMER,
  minVersionAndroid: "1.0.0",
  minVersionIos: "1.0.0",
  latestVersionAndroid: "2.0.0",
  latestVersionIos: "2.1.0",
  storeUrlAndroid: "https://play.example/app",
  storeUrlIos: "https://apps.example/app",
  emergencyMode: Emergency.NONE,
  ...o,
});

let seq = 0;
const rule = (o: Partial<AppExperienceRuleInput> = {}): AppExperienceRuleInput => ({
  id: `rule-${++seq}`,
  mode: RuleMode.MAINTENANCE,
  status: Status.SCHEDULED,
  startsAt: T0 - H,
  endsAt: T0 + H,
  priority: 0,
  titleEn: "Title",
  titleAr: "عنوان",
  ...o,
});

const at = (now: number, o: { platform?: string | null; version?: string | null } = {}) => ({
  now,
  platform: "platform" in o ? o.platform : ClientPlatform.ANDROID,
  version: "version" in o ? o.version : "1.5.0",
});

// ---------------------------------------------------------------------------

describe("precedence of blocking modes", () => {
  // Every combination of the four blocking conditions. The winner must always be the highest
  // present, which covers every pair: EMERGENCY > FORCE_UPDATE > MAINTENANCE > COMING_SOON > NORMAL.
  const ORDER = ["EMERGENCY", "FORCE_UPDATE", "MAINTENANCE", "COMING_SOON"] as const;
  for (let mask = 0; mask < 16; mask++) {
    const present = ORDER.filter((_, i) => mask & (1 << i));
    for (const withAnnouncement of [false, true]) {
      const label = `${present.join(" + ") || "nothing"}${withAnnouncement ? " + ANNOUNCEMENT" : ""}`;
      test(label, () => {
        const rules: AppExperienceRuleInput[] = [];
        if (present.includes("MAINTENANCE")) rules.push(rule({ id: "m", mode: RuleMode.MAINTENANCE }));
        if (present.includes("COMING_SOON")) rules.push(rule({ id: "c", mode: RuleMode.COMING_SOON, priority: 100 }));
        if (withAnnouncement) rules.push(rule({ id: "a", mode: RuleMode.ANNOUNCEMENT, priority: 1000 }));
        const config = cfg({
          emergencyMode: present.includes("EMERGENCY") ? Emergency.MAINTENANCE : Emergency.NONE,
          minVersionAndroid: present.includes("FORCE_UPDATE") ? "3.0.0" : "1.0.0",
        });
        const r = resolveAppExperience(config, rules, at(T0));
        const top = present[0];
        const expected =
          top === "EMERGENCY" ? { mode: Mode.MAINTENANCE, source: Source.EMERGENCY }
          : top === "FORCE_UPDATE" ? { mode: Mode.FORCE_UPDATE, source: Source.FORCE_UPDATE }
          : top === "MAINTENANCE" ? { mode: Mode.MAINTENANCE, source: Source.RULE, ruleId: "m" }
          : top === "COMING_SOON" ? { mode: Mode.COMING_SOON, source: Source.RULE, ruleId: "c" }
          : { mode: Mode.NORMAL, source: Source.DEFAULT };
        assert.equal(r.effective.mode, expected.mode);
        assert.equal(r.effective.source, expected.source);
        assert.equal(r.effective.blocking, expected.mode !== Mode.NORMAL);
        if ("ruleId" in expected) assert.equal(r.effective.ruleId, expected.ruleId);
        // Announcement never changes the blocking mode and is always reported independently
        assert.equal(r.announcement?.ruleId ?? null, withAnnouncement ? "a" : null);
        assert.notEqual(r.effective.mode, Mode.ANNOUNCEMENT);
      });
    }
  }

  test("emergency COMING_SOON also beats force update and rules", () => {
    const r = resolveAppExperience(
      cfg({ emergencyMode: Emergency.COMING_SOON, minVersionAndroid: "9.0.0" }),
      [rule({ mode: RuleMode.MAINTENANCE })],
      at(T0)
    );
    assert.equal(r.effective.mode, Mode.COMING_SOON);
    assert.equal(r.effective.source, Source.EMERGENCY);
  });

  test("MAINTENANCE beats COMING_SOON regardless of priority", () => {
    const r = resolveAppExperience(
      cfg(),
      [rule({ id: "c", mode: RuleMode.COMING_SOON, priority: 999 }), rule({ id: "m", mode: RuleMode.MAINTENANCE, priority: -5 })],
      at(T0)
    );
    assert.equal(r.effective.ruleId, "m");
  });
});

describe("effective flags", () => {
  test("NORMAL: not blocking, no new-work block, active work allowed", () => {
    const e = resolveAppExperience(cfg(), [], at(T0)).effective;
    assert.deepEqual(
      { mode: e.mode, source: e.source, blocking: e.blocking, blockNewWork: e.blockNewWork, allowActiveWork: e.allowActiveWork, content: e.content, forceUpdate: e.forceUpdate },
      { mode: Mode.NORMAL, source: Source.DEFAULT, blocking: false, blockNewWork: false, allowActiveWork: true, content: null, forceUpdate: null }
    );
  });

  test("rule flags default to blockNewWork=true, allowActiveWork=true (D-18)", () => {
    const e = resolveAppExperience(cfg(), [rule({ blockNewWork: undefined, allowActiveWork: undefined })], at(T0)).effective;
    assert.equal(e.blockNewWork, true);
    assert.equal(e.allowActiveWork, true);
  });

  test("rule flags are taken from the winning rule", () => {
    const e = resolveAppExperience(cfg(), [rule({ blockNewWork: false, allowActiveWork: false })], at(T0)).effective;
    assert.equal(e.blockNewWork, false);
    assert.equal(e.allowActiveWork, false);
  });

  test("emergency uses emergencyBlockNewWork (default true) and always allows active work", () => {
    assert.equal(resolveAppExperience(cfg({ emergencyMode: Emergency.MAINTENANCE }), [], at(T0)).effective.blockNewWork, true);
    const e = resolveAppExperience(cfg({ emergencyMode: Emergency.MAINTENANCE, emergencyBlockNewWork: false }), [], at(T0)).effective;
    assert.equal(e.blockNewWork, false);
    assert.equal(e.allowActiveWork, true);
    assert.equal(e.content, null);
  });

  test("emergency ignores rule flags", () => {
    const e = resolveAppExperience(
      cfg({ emergencyMode: Emergency.MAINTENANCE, emergencyBlockNewWork: true }),
      [rule({ blockNewWork: false })],
      at(T0)
    ).effective;
    assert.equal(e.blockNewWork, true);
    assert.equal(e.ruleId, null);
  });

  test("unknown emergency value fails open", () => {
    const r = resolveAppExperience(cfg({ emergencyMode: "PANIC" }), [], at(T0));
    assert.equal(r.effective.mode, Mode.NORMAL);
  });

  test("rule content and end are returned; countdown normalized to UTC ISO", () => {
    const e = resolveAppExperience(
      cfg(),
      [rule({ id: "cs", mode: RuleMode.COMING_SOON, bodyEn: "Soon", countdownTo: "2026-06-01T15:00:00+03:00", ctaUrl: "https://x.example" })],
      at(T0)
    ).effective;
    assert.equal(e.ruleId, "cs");
    assert.equal(e.endsAt, new Date(T0 + H).toISOString());
    assert.equal(e.content?.bodyEn, "Soon");
    assert.equal(e.content?.titleAr, "عنوان");
    assert.equal(e.content?.countdownTo, "2026-06-01T12:00:00.000Z");
    assert.equal(e.content?.ctaUrl, "https://x.example");
    assert.equal(e.content?.imageUrl, null);
  });
});

describe("announcement", () => {
  test("coexists with NORMAL", () => {
    const r = resolveAppExperience(cfg(), [rule({ id: "a", mode: RuleMode.ANNOUNCEMENT, bodyEn: "Hello" })], at(T0));
    assert.equal(r.effective.mode, Mode.NORMAL);
    assert.equal(r.effective.blocking, false);
    assert.equal(r.effective.blockNewWork, false);
    assert.equal(r.announcement?.ruleId, "a");
    assert.equal(r.announcement?.content.bodyEn, "Hello");
    assert.equal(r.announcement?.dismissible, true);
  });

  test("announcement's blockNewWork flag never affects the effective mode", () => {
    const r = resolveAppExperience(cfg(), [rule({ mode: RuleMode.ANNOUNCEMENT, blockNewWork: true })], at(T0));
    assert.equal(r.effective.blockNewWork, false);
  });

  test("dismissible flag is passed through", () => {
    const r = resolveAppExperience(cfg(), [rule({ mode: RuleMode.ANNOUNCEMENT, dismissible: false })], at(T0));
    assert.equal(r.announcement?.dismissible, false);
  });

  test("still reported while a blocking mode is active", () => {
    const r = resolveAppExperience(
      cfg(),
      [rule({ id: "m", mode: RuleMode.MAINTENANCE }), rule({ id: "a", mode: RuleMode.ANNOUNCEMENT })],
      at(T0)
    );
    assert.equal(r.effective.mode, Mode.MAINTENANCE);
    assert.equal(r.announcement?.ruleId, "a");
  });

  test("announcements tie-break among themselves, independent of other modes", () => {
    const r = resolveAppExperience(
      cfg(),
      [
        rule({ id: "a-low", mode: RuleMode.ANNOUNCEMENT, priority: 1 }),
        rule({ id: "a-high", mode: RuleMode.ANNOUNCEMENT, priority: 5 }),
        rule({ id: "m", mode: RuleMode.MAINTENANCE, priority: 10 }),
      ],
      at(T0)
    );
    assert.equal(r.announcement?.ruleId, "a-high");
  });

  test("none when outside its window", () => {
    const r = resolveAppExperience(cfg(), [rule({ mode: RuleMode.ANNOUNCEMENT, startsAt: T0 + 1, endsAt: T0 + H })], at(T0));
    assert.equal(r.announcement, null);
  });
});

describe("rule windows: inclusive start, exclusive end", () => {
  const r0 = () => rule({ id: "w", startsAt: T0, endsAt: T0 + H });
  test("1 ms before start → inactive", () => assert.equal(resolveAppExperience(cfg(), [r0()], at(T0 - 1)).effective.mode, Mode.NORMAL));
  test("exactly at start → active", () => assert.equal(resolveAppExperience(cfg(), [r0()], at(T0)).effective.ruleId, "w"));
  test("1 ms before end → active", () => assert.equal(resolveAppExperience(cfg(), [r0()], at(T0 + H - 1)).effective.ruleId, "w"));
  test("exactly at end → inactive", () => assert.equal(resolveAppExperience(cfg(), [r0()], at(T0 + H)).effective.mode, Mode.NORMAL));

  test("open-ended rule (endsAt null) stays active", () => {
    const r = resolveAppExperience(cfg(), [rule({ id: "open", startsAt: T0, endsAt: null })], at(T0 + 1000 * H));
    assert.equal(r.effective.ruleId, "open");
    assert.equal(r.effective.endsAt, null);
  });

  test("back-to-back rules hand over at the boundary with no gap or overlap", () => {
    const rules = [
      rule({ id: "first", mode: RuleMode.COMING_SOON, startsAt: T0 - H, endsAt: T0 }),
      rule({ id: "second", mode: RuleMode.COMING_SOON, startsAt: T0, endsAt: T0 + H }),
    ];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0 - 1)).effective.ruleId, "first");
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.ruleId, "second");
  });

  test("empty or inverted window never activates", () => {
    const rules = [rule({ startsAt: T0, endsAt: T0 }), rule({ startsAt: T0, endsAt: T0 - H })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.mode, Mode.NORMAL);
  });
});

describe("rule eligibility", () => {
  test("only SCHEDULED rules count", () => {
    const rules = [rule({ status: Status.DRAFT }), rule({ status: Status.CANCELLED }), rule({ status: "ARCHIVED" })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.mode, Mode.NORMAL);
  });

  test("rules for another app are ignored", () => {
    const r = resolveAppExperience(cfg(), [rule({ appKey: AppExperienceKey.MERCHANT })], at(T0));
    assert.equal(r.effective.mode, Mode.NORMAL);
    const own = resolveAppExperience(cfg(), [rule({ id: "own", appKey: AppExperienceKey.CUSTOMER })], at(T0));
    assert.equal(own.effective.ruleId, "own");
  });

  test("a FORCE_UPDATE rule (not supported in v1) or unknown mode is ignored", () => {
    const rules = [rule({ mode: "FORCE_UPDATE" }), rule({ mode: "NORMAL" }), rule({ mode: "WHATEVER" })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.mode, Mode.NORMAL);
  });

  test("malformed rules are dropped (fail open) without throwing", () => {
    const rules = [
      rule({ startsAt: "not a date" }),
      rule({ startsAt: "2026-06-01T11:00:00" }), // zone-less string
      rule({ endsAt: "garbage" }),
      rule({ startsAt: NaN }),
      rule({ startsAt: new Date("invalid") }),
      rule({ id: "" }),
      null as unknown as AppExperienceRuleInput,
    ];
    const r = resolveAppExperience(cfg(), rules, at(T0));
    assert.equal(r.effective.mode, Mode.NORMAL);
    assert.equal(r.nextTransitionAt, null);
  });

  test("null / undefined rule list is treated as empty", () => {
    assert.equal(resolveAppExperience(cfg(), null, at(T0)).effective.mode, Mode.NORMAL);
    assert.equal(resolveAppExperience(cfg(), undefined, at(T0)).effective.mode, Mode.NORMAL);
  });

  test("non-finite priority is treated as 0", () => {
    const r = resolveAppExperience(
      cfg(),
      [rule({ id: "b", priority: NaN, startsAt: T0 - H }), rule({ id: "a", priority: 0, startsAt: T0 - H })],
      at(T0)
    );
    assert.equal(r.effective.ruleId, "a"); // equal priority and start → smaller id
  });
});

describe("deterministic tie-breaking", () => {
  test("higher priority wins", () => {
    const r = resolveAppExperience(cfg(), [rule({ id: "lo", priority: 1 }), rule({ id: "hi", priority: 2 })], at(T0));
    assert.equal(r.effective.ruleId, "hi");
  });

  test("equal priority → later startsAt wins", () => {
    const r = resolveAppExperience(
      cfg(),
      [rule({ id: "older", startsAt: T0 - 2 * H }), rule({ id: "newer", startsAt: T0 - H })],
      at(T0)
    );
    assert.equal(r.effective.ruleId, "newer");
  });

  test("equal priority and startsAt → smaller id wins", () => {
    const r = resolveAppExperience(cfg(), [rule({ id: "b" }), rule({ id: "a" }), rule({ id: "c" })], at(T0));
    assert.equal(r.effective.ruleId, "a");
  });

  test("id order is code-unit order, not locale order", () => {
    // In code-unit order "B" (0x42) < "a" (0x61); a locale compare would put "a" first
    const r = resolveAppExperience(cfg(), [rule({ id: "a" }), rule({ id: "B" })], at(T0));
    assert.equal(r.effective.ruleId, "B");
  });

  test("result does not depend on input order (all permutations)", () => {
    const base = [
      rule({ id: "x", priority: 3, startsAt: T0 - 3 * H }),
      rule({ id: "y", priority: 3, startsAt: T0 - H }),
      rule({ id: "z", priority: 3, startsAt: T0 - H }),
      rule({ id: "w", priority: 1, startsAt: T0 - 10 }),
    ];
    const perms = (xs: AppExperienceRuleInput[]): AppExperienceRuleInput[][] =>
      xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    const expected = JSON.stringify(resolveAppExperience(cfg(), base, at(T0)));
    for (const p of perms(base)) assert.equal(JSON.stringify(resolveAppExperience(cfg(), p, at(T0))), expected);
    assert.equal(resolveAppExperience(cfg(), base, at(T0)).effective.ruleId, "y");
  });

  test("Date, epoch and ISO forms of the same start tie exactly", () => {
    const r = resolveAppExperience(
      cfg(),
      [
        rule({ id: "c", startsAt: new Date(T0 - H) }),
        rule({ id: "b", startsAt: T0 - H }),
        rule({ id: "a", startsAt: "2026-06-01T13:00:00+02:00" }), // = T0 - H
      ],
      at(T0)
    );
    assert.equal(r.effective.ruleId, "a");
  });
});

describe("force update (version gating)", () => {
  const gated = cfg({ minVersionAndroid: "1.10.0", minVersionIos: "2.0.0" });

  test("android below minimum → FORCE_UPDATE with android store link", () => {
    const r = resolveAppExperience(gated, [], at(T0, { platform: "android", version: "1.9.9" }));
    assert.equal(r.effective.mode, Mode.FORCE_UPDATE);
    assert.equal(r.effective.source, Source.FORCE_UPDATE);
    assert.equal(r.effective.blocking, true);
    assert.equal(r.effective.blockNewWork, false);
    assert.equal(r.effective.allowActiveWork, true);
    assert.deepEqual(r.effective.forceUpdate, {
      platform: ClientPlatform.ANDROID,
      minVersion: "1.10.0",
      latestVersion: "2.0.0",
      storeUrl: "https://play.example/app",
    });
  });

  test("FORCE_UPDATE keeps active work and never blocks new work, on both platforms", () => {
    for (const [platform, version] of [["android", "1.0.0"], ["ios", "1.10.0"]]) {
      const e = resolveAppExperience(gated, [], at(T0, { platform, version })).effective;
      assert.equal(e.mode, Mode.FORCE_UPDATE);
      assert.equal(e.blocking, true);
      assert.equal(e.allowActiveWork, true);
      assert.equal(e.blockNewWork, false);
    }
  });

  test("FORCE_UPDATE ignores the flags of a lower-precedence rule", () => {
    const e = resolveAppExperience(
      gated,
      [rule({ mode: RuleMode.MAINTENANCE, blockNewWork: true, allowActiveWork: false })],
      at(T0, { platform: "android", version: "1.0.0" })
    ).effective;
    assert.equal(e.mode, Mode.FORCE_UPDATE);
    assert.equal(e.allowActiveWork, true);
    assert.equal(e.blockNewWork, false);
    assert.equal(e.ruleId, null);
  });

  test("android at or above minimum → not gated (1.10.0 > 1.9.9)", () => {
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "android", version: "1.10.0" })).effective.mode, Mode.NORMAL);
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "android", version: "1.10.1" })).effective.mode, Mode.NORMAL);
  });

  test("iOS uses its own minimum and store link", () => {
    const r = resolveAppExperience(gated, [], at(T0, { platform: "ios", version: "1.10.0" }));
    assert.equal(r.effective.mode, Mode.FORCE_UPDATE);
    assert.equal(r.effective.forceUpdate?.platform, ClientPlatform.IOS);
    assert.equal(r.effective.forceUpdate?.minVersion, "2.0.0");
    assert.equal(r.effective.forceUpdate?.latestVersion, "2.1.0");
    assert.equal(r.effective.forceUpdate?.storeUrl, "https://apps.example/app");
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "ios", version: "2.0" })).effective.mode, Mode.NORMAL);
  });

  test("the same version can be gated on one platform and not the other", () => {
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "android", version: "1.12.0" })).effective.mode, Mode.NORMAL);
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "ios", version: "1.12.0" })).effective.mode, Mode.FORCE_UPDATE);
  });

  test("pre-release of the minimum is below it", () => {
    const r = resolveAppExperience(gated, [], at(T0, { platform: "android", version: "1.10.0-rc.1" }));
    assert.equal(r.effective.mode, Mode.FORCE_UPDATE);
  });

  test("platform is case-insensitive", () => {
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: "ANDROID", version: "1.0.0" })).effective.mode, Mode.FORCE_UPDATE);
    assert.equal(resolveAppExperience(gated, [], at(T0, { platform: " iOS ", version: "1.0.0" })).effective.mode, Mode.FORCE_UPDATE);
  });

  for (const version of [undefined, null, "", "garbage", "1.2.3.4", "latest"]) {
    test(`missing/invalid client version ${JSON.stringify(version)} fails open`, () => {
      const r = resolveAppExperience(gated, [], at(T0, { platform: "android", version }));
      assert.equal(r.effective.mode, Mode.NORMAL);
      assert.equal(r.client.version, null);
    });
  }

  for (const platform of [undefined, null, "", "windows", "web"]) {
    test(`platform ${JSON.stringify(platform)} is never version-gated`, () => {
      const r = resolveAppExperience(gated, [], at(T0, { platform, version: "0.0.1" }));
      assert.equal(r.effective.mode, Mode.NORMAL);
    });
  }

  for (const min of [undefined, null, "", "not-a-version"]) {
    test(`missing/invalid minimum ${JSON.stringify(min)} fails open`, () => {
      const r = resolveAppExperience(cfg({ minVersionAndroid: min }), [], at(T0, { platform: "android", version: "0.0.1" }));
      assert.equal(r.effective.mode, Mode.NORMAL);
    });
  }

  test("invalid latest version / missing store URL → null fields, still gated", () => {
    const r = resolveAppExperience(
      cfg({ minVersionAndroid: "2.0.0", latestVersionAndroid: "??", storeUrlAndroid: null }),
      [],
      at(T0, { platform: "android", version: "1.0.0" })
    );
    assert.equal(r.effective.mode, Mode.FORCE_UPDATE);
    assert.equal(r.effective.forceUpdate?.latestVersion, null);
    assert.equal(r.effective.forceUpdate?.storeUrl, null);
  });

  test("client block echoes the parsed platform and normalized version", () => {
    const r = resolveAppExperience(cfg(), [], at(T0, { platform: "Android", version: " v1.4 " }));
    assert.deepEqual(r.client, { platform: ClientPlatform.ANDROID, version: "1.4.0" });
  });
});

describe("next transition and upcoming rules", () => {
  test("no rules → null", () => {
    assert.equal(resolveAppExperience(cfg(), [], at(T0)).nextTransitionAt, null);
    assert.equal(nextTransitionAt([], T0), null);
  });

  test("future start of a rule", () => {
    const rules = [rule({ startsAt: T0 + 2 * H, endsAt: T0 + 3 * H })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, new Date(T0 + 2 * H).toISOString());
  });

  test("end of the active rule", () => {
    const rules = [rule({ startsAt: T0 - H, endsAt: T0 + 30 * 60_000 })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, new Date(T0 + 30 * 60_000).toISOString());
  });

  test("earliest edge wins across rules and modes, including announcements", () => {
    const rules = [
      rule({ mode: RuleMode.MAINTENANCE, startsAt: T0 - H, endsAt: T0 + 5 * H }),
      rule({ mode: RuleMode.COMING_SOON, startsAt: T0 + 4 * H, endsAt: null }),
      rule({ mode: RuleMode.ANNOUNCEMENT, startsAt: T0 - H, endsAt: T0 + 2 * H }),
    ];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, new Date(T0 + 2 * H).toISOString());
  });

  test("edge exactly at now is not 'next'; the following edge is", () => {
    const rules = [rule({ startsAt: T0, endsAt: T0 + H })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, new Date(T0 + H).toISOString());
  });

  test("open-ended active rule and past rules → null", () => {
    const rules = [rule({ startsAt: T0 - H, endsAt: null }), rule({ startsAt: T0 - 3 * H, endsAt: T0 - 2 * H })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, null);
  });

  test("still reported during emergency (rules keep their schedule)", () => {
    const rules = [rule({ startsAt: T0 + H, endsAt: T0 + 2 * H })];
    const r = resolveAppExperience(cfg({ emergencyMode: Emergency.MAINTENANCE }), rules, at(T0));
    assert.equal(r.nextTransitionAt, new Date(T0 + H).toISOString());
  });

  test("draft, cancelled and other-app rules are ignored", () => {
    const rules = [
      rule({ status: Status.DRAFT, startsAt: T0 + H }),
      rule({ status: Status.CANCELLED, startsAt: T0 + H }),
      rule({ appKey: AppExperienceKey.COURIER, startsAt: T0 + H }),
    ];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt, null);
  });

  test("standalone nextTransitionAt matches the resolver and filters by appKey when given", () => {
    const rules = [
      rule({ appKey: AppExperienceKey.COURIER, startsAt: T0 + H, endsAt: T0 + 2 * H }),
      rule({ appKey: AppExperienceKey.CUSTOMER, startsAt: T0 + 3 * H, endsAt: T0 + 4 * H }),
    ];
    assert.equal(nextTransitionAt(rules, T0, AppExperienceKey.CUSTOMER), new Date(T0 + 3 * H).toISOString());
    assert.equal(nextTransitionAt(rules, T0, AppExperienceKey.COURIER), new Date(T0 + H).toISOString());
    assert.equal(nextTransitionAt(rules, T0), new Date(T0 + H).toISOString());
    assert.equal(nextTransitionAt(rules, T0, AppExperienceKey.CUSTOMER), resolveAppExperience(cfg(), rules, at(T0)).nextTransitionAt);
  });

  test("resolving at nextTransitionAt shows the change", () => {
    const rules = [rule({ id: "later", startsAt: T0 + H, endsAt: T0 + 2 * H })];
    const first = resolveAppExperience(cfg(), rules, at(T0));
    assert.equal(first.effective.mode, Mode.NORMAL);
    const second = resolveAppExperience(cfg(), rules, at(Date.parse(first.nextTransitionAt!)));
    assert.equal(second.effective.ruleId, "later");
    const third = resolveAppExperience(cfg(), rules, at(Date.parse(second.nextTransitionAt!)));
    assert.equal(third.effective.mode, Mode.NORMAL);
    assert.equal(third.nextTransitionAt, null);
  });

  test("upcoming lists future rules earliest first, tie-broken deterministically", () => {
    const rules = [
      rule({ id: "active", startsAt: T0 - H }),
      rule({ id: "u3", mode: RuleMode.ANNOUNCEMENT, startsAt: T0 + 3 * H, endsAt: null }),
      rule({ id: "u1b", startsAt: T0 + H, priority: 1, endsAt: null }),
      rule({ id: "u1a", startsAt: T0 + H, priority: 5, endsAt: T0 + 2 * H }),
      rule({ id: "draft", status: Status.DRAFT, startsAt: T0 + H }),
    ];
    const r = resolveAppExperience(cfg(), rules, at(T0));
    assert.deepEqual(r.upcoming.map((u) => u.ruleId), ["u1a", "u1b", "u3"]);
    assert.deepEqual(r.upcoming[0], {
      ruleId: "u1a",
      mode: RuleMode.MAINTENANCE,
      startsAt: new Date(T0 + H).toISOString(),
      endsAt: new Date(T0 + 2 * H).toISOString(),
      priority: 5,
    });
    assert.equal(r.upcoming[2].endsAt, null);
  });
});

describe("UTC instants and time-zone independence", () => {
  test("the same instant in any accepted form gives an identical result", () => {
    const rules = [rule({ id: "w", startsAt: "2026-06-01T12:00:00Z", endsAt: "2026-06-01T14:00:00.000+00:00" })];
    const forms = [T0, new Date(T0), "2026-06-01T12:00:00Z", "2026-06-01T12:00:00.000z", "2026-06-01T17:45:00+05:45", "2026-06-01T08:30:00-03:30", "2026-06-02T02:00:00+14:00"];
    const results = forms.map((now) => JSON.stringify(resolveAppExperience(cfg(), rules, at(now as number))));
    for (const r of results) assert.equal(r, results[0]);
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.ruleId, "w");
  });

  test("offset strings in rules are compared as instants, not wall-clock text", () => {
    // Starts 12:00Z written in +03:00 and ends 13:00Z written in -05:00
    const rules = [rule({ id: "w", startsAt: "2026-06-01T15:00:00+03:00", endsAt: "2026-06-01T08:00:00-05:00" })];
    assert.equal(resolveAppExperience(cfg(), rules, at(T0 - 1)).effective.mode, Mode.NORMAL);
    assert.equal(resolveAppExperience(cfg(), rules, at(T0)).effective.ruleId, "w");
    assert.equal(resolveAppExperience(cfg(), rules, at(T0 + H)).effective.mode, Mode.NORMAL);
  });

  test("all returned instants are UTC ISO strings", () => {
    const rules = [rule({ startsAt: "2026-06-01T14:00:00+03:00", endsAt: "2026-06-01T20:00:00+03:00", mode: RuleMode.ANNOUNCEMENT })];
    const r = resolveAppExperience(cfg(), rules, at("2026-06-01T15:30:00+03:00" as unknown as number));
    assert.equal(r.evaluatedAt, "2026-06-01T12:30:00.000Z");
    assert.equal(r.announcement?.startsAt, "2026-06-01T11:00:00.000Z");
    assert.equal(r.announcement?.endsAt, "2026-06-01T17:00:00.000Z");
    assert.equal(r.nextTransitionAt, "2026-06-01T17:00:00.000Z");
  });

  test("zone-less date-time strings are rejected (they would be read in local time)", () => {
    assert.equal(toEpochMillis("2026-06-01T12:00:00"), null);
    assert.equal(toEpochMillis("2026-06-01 12:00:00"), null);
    assert.equal(toEpochMillis("2026-06-01"), null);
    assert.equal(toEpochMillis("June 1, 2026 12:00"), null);
    assert.equal(toEpochMillis("2026-06-01T12:00:00Z"), T0);
  });

  test("result is the same whatever the process time zone (see npm run test:tz)", () => {
    // Every computation goes through epoch milliseconds and toISOString, which ignore TZ.
    // test:tz runs this whole suite under several TZ values (incl. +05:45, -03:30, +14:00).
    const r = resolveAppExperience(cfg(), [rule({ id: "w", startsAt: T0, endsAt: T0 + H })], at(T0));
    assert.equal(r.evaluatedAt, "2026-06-01T12:00:00.000Z");
    assert.equal(r.nextTransitionAt, "2026-06-01T13:00:00.000Z");
  });
});

describe("purity", () => {
  test("never reads the clock: works with Date.now disabled", () => {
    const realNow = Date.now;
    Date.now = () => {
      throw new Error("Date.now must not be called");
    };
    try {
      const r = resolveAppExperience(cfg(), [rule({ startsAt: T0 + H, endsAt: T0 + 2 * H })], at(T0));
      assert.equal(r.evaluatedAt, new Date(T0).toISOString());
      nextTransitionAt([rule()], T0);
    } finally {
      Date.now = realNow;
    }
  });

  test("does not mutate its inputs and is repeatable", () => {
    const config = cfg({ emergencyMode: Emergency.NONE });
    const rules = [rule({ id: "b" }), rule({ id: "a", mode: RuleMode.ANNOUNCEMENT })];
    const snapshot = JSON.stringify({ config, rules });
    const a = resolveAppExperience(config, rules, at(T0));
    const b = resolveAppExperience(config, rules, at(T0));
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify({ config, rules }), snapshot);
  });

  test("invalid `now` throws RangeError (caller bug), not a silent default", () => {
    for (const now of [NaN, "2026-06-01T12:00:00", "nope", new Date("x"), undefined]) {
      assert.throws(() => resolveAppExperience(cfg(), [], { now: now as number }), RangeError);
      assert.throws(() => nextTransitionAt([], now as number), RangeError);
    }
  });
});

describe("parsers and constants", () => {
  test("parseClientPlatform", () => {
    assert.equal(parseClientPlatform("android"), ClientPlatform.ANDROID);
    assert.equal(parseClientPlatform("IOS"), ClientPlatform.IOS);
    assert.equal(parseClientPlatform(" Web "), ClientPlatform.WEB);
    assert.equal(parseClientPlatform("ipados"), null);
    assert.equal(parseClientPlatform(undefined), null);
    assert.equal(parseClientPlatform(1), null);
  });

  test("parseAppExperienceKey is exact and excludes admin", () => {
    for (const k of ["CUSTOMER", "MERCHANT", "DELIVERY_OFFICE", "COURIER", "FREE_COURIER"]) assert.equal(parseAppExperienceKey(k), k);
    assert.equal(parseAppExperienceKey("ADMIN"), null);
    assert.equal(parseAppExperienceKey("customer"), null);
    assert.equal(parseAppExperienceKey("VENDOR"), null);
    assert.equal(parseAppExperienceKey(null), null);
  });

  test("header names", () => {
    assert.deepEqual(APP_EXPERIENCE_HEADERS, { APP_KEY: "X-App-Key", APP_VERSION: "X-App-Version", PLATFORM: "X-Platform" });
  });
});
