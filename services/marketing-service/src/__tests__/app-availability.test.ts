import "./helpers/env";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { AdminPermission, AppExperienceEmergencyMode, AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus } from "@city-market/shared";
import { Admin, HOUR, Harness, makeAdmin, memoryAdminRepo, MIN, serviceToken, startHarness, T0 } from "./helpers/admin-world";
import { userToken } from "./helpers/http";
import { AppExperienceScheduler } from "../application/services/app-experience-scheduler.service";
import { advanceBlockState, BlockState, nextAvailabilityTransition, UNBLOCKED } from "../application/services/block-period";
import { AVAILABILITY_KEY_BY_SCOPE } from "../presentation/controllers/app-availability.controller";
import { AdminRule } from "../core/entities/app-experience-admin.entity";
import { StateChangedBy } from "../core/entities/app-experience-events.entity";

// MEM P1-08.2: GET /internal/app-availability/:appKey and the block-period tracking behind it,
// end to end through the real Express app, the real admin API, the real P1-07 scheduler and
// in-memory repositories (helpers/admin-world.ts). Time is a fake clock (store.now).

const { CUSTOMER, FREE_COURIER, MERCHANT, COURIER, DELIVERY_OFFICE } = AppExperienceKey;
const iso = (ms: number) => new Date(ms).toISOString();
const REASON = "Payment provider outage, incident OPS-4711";

let h: Harness;
let control: Admin;
let emergency: Admin;
let sched: AppExperienceScheduler;

beforeEach(async () => {
  h = await startHarness();
  control = makeAdmin(h.auth, [AdminPermission.APP_CONTROL]);
  emergency = makeAdmin(h.auth, [AdminPermission.APP_EMERGENCY]);
  sched = new AppExperienceScheduler({ repo: memoryAdminRepo(h.store), dispatcher: { dispatch: async () => {} }, clock: () => h.store.now });
});
afterEach(() => h.close());

const at = (ms: number) => {
  h.store.now = ms;
};
const scopeFor = (key: AppExperienceKey) => (key === CUSTOMER ? "order" : "delivery");
const avail = (key: string, token: string | null = serviceToken(scopeFor(key as AppExperienceKey))) =>
  h.call("GET", `/internal/app-availability/${key}`, token ? { token } : {});
const data = async (key: AppExperienceKey) => {
  const r = await avail(key);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};
const rule = (mode: string, startsAt: number, endsAt: number | null, over: Record<string, unknown> = {}) => ({
  mode,
  status: "SCHEDULED",
  titleAr: "صيانة",
  titleEn: "Maintenance",
  bodyAr: "نص",
  bodyEn: "Body",
  startsAt: iso(startsAt),
  endsAt: endsAt === null ? null : iso(endsAt),
  ...over,
});
const createRule = async (key: AppExperienceKey, body: Record<string, unknown>) => {
  const r = await h.call("POST", `/admin/app-experience/${key}/rules`, { token: control.token, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data.rule.id as string;
};
const editRule = async (key: AppExperienceKey, id: string, body: Record<string, unknown>) => {
  const r = await h.call("PUT", `/admin/app-experience/${key}/rules/${id}`, { token: control.token, body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const cancelRule = async (key: AppExperienceKey, id: string) => {
  const r = await h.call("DELETE", `/admin/app-experience/${key}/rules/${id}`, { token: control.token, body: { reason: "work finished" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const emergencyOn = async (key: AppExperienceKey, body: Record<string, unknown> = {}) => {
  const r = await h.call("POST", `/admin/app-experience/${key}/emergency`, { token: emergency.token, body: { mode: "MAINTENANCE", reason: REASON, ...body } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const emergencyOff = async (key: AppExperienceKey) => {
  const r = await h.call("DELETE", `/admin/app-experience/${key}/emergency`, { token: emergency.token, body: { reason: "Provider recovered" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const reconcile = (key: AppExperienceKey) => sched.reconcileApp(key, h.store.now);
const stored = (key: AppExperienceKey) => h.store.state.get(key)!;

// A rule written straight into the store: a change made outside the admin API (or before tracking)
const rawRule = (key: AppExperienceKey, mode: AppExperienceRuleMode, startsAt: number, endsAt: number | null, blockNewWork = true): AdminRule => {
  const r: AdminRule = {
    id: randomUUID(),
    appKey: key,
    mode,
    status: AppExperienceRuleStatus.SCHEDULED,
    titleAr: "صيانة",
    titleEn: "Maintenance",
    bodyAr: "نص",
    bodyEn: "Body",
    imageUrl: null,
    countdownTo: null,
    ctaLabelAr: null,
    ctaLabelEn: null,
    ctaUrl: null,
    startsAt,
    endsAt,
    priority: 0,
    allowActiveWork: true,
    blockNewWork,
    dismissible: true,
    createdBy: "seed",
    updatedBy: null,
    createdAt: T0 - 100 * HOUR,
    updatedAt: T0 - 100 * HOUR,
  } as AdminRule;
  h.store.rules.set(r.id, r);
  return r;
};

const FIELDS = ["appKey", "blockNewWork", "blockStartedAt", "evaluatedAt", "mode", "nextTransitionAt", "ruleId", "source"];

// ---------------------------------------------------------------------------

describe("availability answer: policy resolution", () => {
  test("1. normal: blockNewWork=false, no start, no transition; exactly the contract fields", async () => {
    const r = await avail(CUSTOMER);
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(r.body.data).sort(), FIELDS);
    assert.deepEqual(r.body.data, {
      appKey: CUSTOMER,
      blockNewWork: false,
      mode: "NORMAL",
      source: "DEFAULT",
      ruleId: null,
      evaluatedAt: iso(T0),
      nextTransitionAt: null,
      blockStartedAt: null,
    });
  });

  test("2. maintenance rule with blocking: blocked from the write that made it effective", async () => {
    const id = await createRule(CUSTOMER, rule("MAINTENANCE", T0 - HOUR, T0 + HOUR));
    at(T0 + 5 * MIN);
    const d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.mode, "MAINTENANCE");
    assert.equal(d.source, "RULE");
    assert.equal(d.ruleId, id);
    // The rule did not exist before T0: the block began at the write, not at the rule's startsAt
    assert.equal(d.blockStartedAt, iso(T0));
    assert.equal(d.nextTransitionAt, iso(T0 + HOUR));
  });

  test("3. maintenance with blockNewWork=false: not blocked, mode still reported", async () => {
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 - HOUR, T0 + HOUR, { blockNewWork: false }));
    const d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, false);
    assert.equal(d.mode, "MAINTENANCE");
    assert.equal(d.blockStartedAt, null);
  });

  test("4. emergency blocking: source EMERGENCY, start = activation, no scheduled end", async () => {
    at(T0 + 7 * MIN);
    await emergencyOn(FREE_COURIER);
    at(T0 + 9 * MIN);
    const d = await data(FREE_COURIER);
    assert.deepEqual(
      { b: d.blockNewWork, m: d.mode, s: d.source, r: d.ruleId, start: d.blockStartedAt, next: d.nextTransitionAt },
      { b: true, m: "MAINTENANCE", s: "EMERGENCY", r: null, start: iso(T0 + 7 * MIN), next: null },
    );
  });

  test("4b. emergency with blockNewWork=false does not block", async () => {
    await emergencyOn(CUSTOMER, { blockNewWork: false });
    const d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, false);
    assert.equal(d.source, "EMERGENCY");
    assert.equal(d.blockStartedAt, null);
  });

  test("5. coming soon (default blockNewWork) blocks", async () => {
    await createRule(CUSTOMER, rule("COMING_SOON", T0 - HOUR, null));
    const d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.mode, "COMING_SOON");
    assert.equal(d.blockStartedAt, iso(T0));
    assert.equal(d.nextTransitionAt, null);
  });

  test("6. a force-update baseline never hides a block, and never blocks on its own", async () => {
    const put = await h.call("PUT", `/admin/app-experience/${CUSTOMER}`, {
      token: control.token,
      body: {
        minVersionAndroid: "99.0.0",
        minVersionIos: "99.0.0",
        latestVersionAndroid: "99.0.0",
        latestVersionIos: "99.0.0",
        storeUrlAndroid: "https://play.example.com/app",
        storeUrlIos: "https://apps.example.com/app",
      },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    let d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, false);
    assert.equal(d.mode, "NORMAL"); // versionless: no force update without a client version

    // platform/version in the query are ignored
    const q = await h.call("GET", `/internal/app-availability/${CUSTOMER}?platform=android&version=1.0.0`, { token: serviceToken("order") });
    assert.equal(q.body.data.mode, "NORMAL");

    await createRule(CUSTOMER, rule("MAINTENANCE", T0 - HOUR, T0 + HOUR));
    d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.mode, "MAINTENANCE");

    at(T0 + MIN);
    await emergencyOn(CUSTOMER);
    d = await data(CUSTOMER);
    assert.equal(d.source, "EMERGENCY");
    assert.equal(d.blockNewWork, true);
  });

  test("7-8. scheduled start and end take effect at their instants, with no scheduler run and no write", async () => {
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + HOUR, T0 + 2 * HOUR));
    let d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, false);
    assert.equal(d.nextTransitionAt, iso(T0 + HOUR));

    at(T0 + HOUR - 1);
    assert.equal((await data(CUSTOMER)).blockNewWork, false);
    at(T0 + HOUR);
    d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.blockStartedAt, iso(T0 + HOUR)); // the edge itself, not the request time
    assert.equal(d.nextTransitionAt, iso(T0 + 2 * HOUR));

    at(T0 + 2 * HOUR - 1);
    assert.equal((await data(CUSTOMER)).blockNewWork, true);
    at(T0 + 2 * HOUR);
    d = await data(CUSTOMER);
    assert.equal(d.blockNewWork, false);
    assert.equal(d.blockStartedAt, null);
    assert.equal(d.nextTransitionAt, null);
  });

  test("9. nextTransitionAt is the next change of the answer: announcement and hidden edges are skipped", async () => {
    await createRule(CUSTOMER, rule("ANNOUNCEMENT", T0 + 10 * MIN, T0 + 20 * MIN));
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 30 * MIN, T0 + 3 * HOUR, { priority: 5 }));
    // Starts and ends under the winner: changes nothing the availability answer shows
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + HOUR, T0 + 2 * HOUR, { priority: 1 }));
    assert.equal((await data(CUSTOMER)).nextTransitionAt, iso(T0 + 30 * MIN));
    at(T0 + 30 * MIN);
    assert.equal((await data(CUSTOMER)).nextTransitionAt, iso(T0 + 3 * HOUR));
  });

  test("10. no upcoming transition → null (also during an emergency over a scheduled rule)", async () => {
    assert.equal((await data(CUSTOMER)).nextTransitionAt, null);
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + HOUR, T0 + 2 * HOUR));
    await emergencyOn(CUSTOMER);
    // The emergency wins throughout the rule's window: nothing scheduled changes the answer
    assert.equal((await data(CUSTOMER)).nextTransitionAt, null);
  });

  test("a failed database read → 503 app_config_unavailable, nothing else leaks", async () => {
    h.store.failAvailability = true;
    const r = await avail(CUSTOMER);
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { success: false, message: "app_config_unavailable" });
  });
});

// ---------------------------------------------------------------------------

describe("block period tracking (blockStartedAt)", () => {
  test("11. continuous block: one start, kept by later reads and scheduler runs", async () => {
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + HOUR, T0 + 3 * HOUR));
    for (const t of [T0 + HOUR, T0 + HOUR + 30 * MIN, T0 + 2 * HOUR]) {
      at(t);
      await reconcile(FREE_COURIER);
      assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + HOUR));
    }
    assert.equal(stored(FREE_COURIER).blockStartedAt, T0 + HOUR);
    assert.equal(stored(FREE_COURIER).blockNewWork, true);
  });

  test("12. cancelling the rule under an emergency, then ending the emergency before the next rule: a real gap", async () => {
    const r1 = await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + HOUR));
    // A second rule that takes over exactly when r1 ends (handover, no gap)
    await createRule(FREE_COURIER, rule("COMING_SOON", T0 + HOUR, T0 + 5 * HOUR));
    at(T0 + 30 * MIN);
    await emergencyOn(FREE_COURIER); // MAINTENANCE (rule) → EMERGENCY
    at(T0 + 45 * MIN);
    await cancelRule(FREE_COURIER, r1);
    at(T0 + 50 * MIN);
    // r1 is cancelled and the COMING_SOON rule starts only at +60 min: +50 → +60 is unblocked
    await emergencyOff(FREE_COURIER);
    let d = await data(FREE_COURIER);
    assert.equal(d.blockNewWork, false);
    at(T0 + 2 * HOUR);
    d = await data(FREE_COURIER);
    assert.equal(d.blockStartedAt, iso(T0 + HOUR), "a genuine gap starts a new period");
  });

  test("12b. maintenance → emergency → maintenance cancelled → emergency handed back to a rule: start survives", async () => {
    const r1 = await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 30 * MIN));
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 20 * MIN, T0 + 3 * HOUR, { priority: -1 }));
    at(T0 + 15 * MIN);
    await emergencyOn(FREE_COURIER);
    at(T0 + 16 * MIN);
    await cancelRule(FREE_COURIER, r1);
    at(T0 + 40 * MIN);
    await emergencyOff(FREE_COURIER); // the second rule is active: still blocked
    at(T0 + HOUR);
    await reconcile(FREE_COURIER);
    const d = await data(FREE_COURIER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.source, "RULE");
    assert.equal(d.blockStartedAt, iso(T0 + 10 * MIN));
    assert.equal(stored(FREE_COURIER).blockStartedAt, T0 + 10 * MIN);
  });

  test("12c. emergency handing over to a rule that started during it keeps the emergency's start", async () => {
    at(T0 - 3 * HOUR);
    await emergencyOn(FREE_COURIER); // 09:00
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 - 2 * HOUR, T0 + HOUR)); // starts 10:00
    at(T0 - 2 * HOUR + 30_000);
    await emergencyOff(FREE_COURIER); // 10:00:30
    at(T0);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 - 3 * HOUR));
  });

  test("13. an unblocked interval between two blocks starts a new period", async () => {
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 20 * MIN));
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 21 * MIN, T0 + HOUR));
    at(T0 + 15 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 10 * MIN));
    at(T0 + 30 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 21 * MIN));
  });

  test("late scheduler: edges passed while it was down are processed at their own instants", async () => {
    // block 10-20, gap, block 21-60, then the scheduler first runs at +45 min
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 20 * MIN));
    await createRule(CUSTOMER, rule("COMING_SOON", T0 + 21 * MIN, T0 + HOUR));
    at(T0 + 45 * MIN);
    await reconcile(CUSTOMER);
    assert.equal(stored(CUSTOMER).blockNewWork, true);
    assert.equal(stored(CUSTOMER).blockStartedAt, T0 + 21 * MIN);
    assert.equal(stored(CUSTOMER).changedBy, StateChangedBy.SCHEDULER);
    // and a block that ended while the scheduler was down is cleared
    at(T0 + 2 * HOUR);
    await reconcile(CUSTOMER);
    assert.equal(stored(CUSTOMER).blockNewWork, false);
    assert.equal(stored(CUSTOMER).blockStartedAt, null);
  });

  test("late scheduler: an admin write after missed edges applies them first, with the old rules", async () => {
    const id = await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + HOUR));
    // No scheduler run. At +30 min the admin moves the rule's start later: the block that
    // already ran from +10 min is history and is not rewritten by the edit
    at(T0 + 30 * MIN);
    await editRule(CUSTOMER, id, { startsAt: iso(T0 + 25 * MIN) });
    assert.equal(stored(CUSTOMER).blockStartedAt, T0 + 10 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 10 * MIN));
  });

  test("admin edit: blockNewWork false → true on an active rule starts the block at the edit", async () => {
    const id = await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 2 * HOUR, { blockNewWork: false }));
    at(T0 + 20 * MIN);
    assert.equal((await data(FREE_COURIER)).blockNewWork, false);
    at(T0 + 30 * MIN);
    await editRule(FREE_COURIER, id, { blockNewWork: true });
    at(T0 + 40 * MIN);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 30 * MIN));
    // and true → false ends it
    at(T0 + 50 * MIN);
    await editRule(FREE_COURIER, id, { blockNewWork: false });
    assert.equal((await data(FREE_COURIER)).blockStartedAt, null);
    assert.equal(stored(FREE_COURIER).blockStartedAt, null);
  });

  test("admin cancellation ends the block at the cancel instant", async () => {
    const id = await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 2 * HOUR));
    at(T0 + 30 * MIN);
    await cancelRule(CUSTOMER, id);
    assert.equal(stored(CUSTOMER).blockNewWork, false);
    // A new block later starts its own period
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 40 * MIN, T0 + HOUR));
    at(T0 + 45 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 40 * MIN));
  });

  test("emergency activation and deactivation start and end the period", async () => {
    at(T0 + 5 * MIN);
    await emergencyOn(CUSTOMER);
    assert.equal(stored(CUSTOMER).blockStartedAt, T0 + 5 * MIN);
    at(T0 + 15 * MIN);
    await emergencyOff(CUSTOMER);
    assert.deepEqual([stored(CUSTOMER).blockNewWork, stored(CUSTOMER).blockStartedAt], [false, null]);
    at(T0 + 25 * MIN);
    await emergencyOn(CUSTOMER, { mode: "COMING_SOON" });
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 25 * MIN));
  });

  test("a non-blocking emergency hiding a blocking rule: the block starts when the emergency ends", async () => {
    await emergencyOn(CUSTOMER, { blockNewWork: false });
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 - HOUR, T0 + 2 * HOUR));
    at(T0 + 10 * MIN);
    assert.equal((await data(CUSTOMER)).blockNewWork, false);
    at(T0 + 20 * MIN);
    await emergencyOff(CUSTOMER);
    at(T0 + 30 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 20 * MIN));
  });

  test("keys are tracked independently", async () => {
    await emergencyOn(CUSTOMER);
    assert.equal((await data(FREE_COURIER)).blockNewWork, false);
    assert.equal(h.store.state.get(FREE_COURIER), undefined);
  });
});

// ---------------------------------------------------------------------------

describe("blockStartedAt review (P1-08 remediation item 5)", () => {
  const snapshot = () =>
    JSON.stringify({
      configs: [...h.store.configs.entries()],
      rules: [...h.store.rules.entries()],
      state: [...h.store.state.entries()],
      audit: h.store.audit,
      outbox: h.store.outbox,
      commits: h.store.commits,
    });

  test("scheduler down across many boundaries: blocks, gaps and handovers all replayed at their own instants", async () => {
    // A 10-20, gap, B 21-30 → C 30-40 (handover, no gap), gap 40-50, D 50-90; first run at +70
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 20 * MIN));
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 21 * MIN, T0 + 30 * MIN));
    await createRule(FREE_COURIER, rule("COMING_SOON", T0 + 30 * MIN, T0 + 40 * MIN));
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 50 * MIN, T0 + 90 * MIN));
    at(T0 + 35 * MIN);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 21 * MIN), "handover B → C keeps B's start (read-only view)");
    at(T0 + 70 * MIN);
    await reconcile(FREE_COURIER);
    assert.deepEqual([stored(FREE_COURIER).blockNewWork, stored(FREE_COURIER).blockStartedAt], [true, T0 + 50 * MIN]);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 50 * MIN));
    // Down again through D's end and into nothing: cleared, not carried
    at(T0 + 3 * HOUR);
    await reconcile(FREE_COURIER);
    assert.deepEqual([stored(FREE_COURIER).blockNewWork, stored(FREE_COURIER).blockStartedAt], [false, null]);
  });

  test("admin edits during an active block that keep it blocking never move its start", async () => {
    const id = await createRule(CUSTOMER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + HOUR));
    at(T0 + 20 * MIN);
    await editRule(CUSTOMER, id, { endsAt: iso(T0 + 3 * HOUR) }); // extend
    at(T0 + 30 * MIN);
    await editRule(CUSTOMER, id, { titleEn: "Longer maintenance", priority: 5 }); // content / priority
    at(T0 + 50 * MIN);
    await emergencyOn(CUSTOMER); // rule → emergency
    at(T0 + 55 * MIN);
    await editRule(CUSTOMER, id, { endsAt: iso(T0 + 2 * HOUR) }); // edit under the emergency
    at(T0 + 60 * MIN);
    await emergencyOff(CUSTOMER); // back to the rule, still blocking
    assert.equal(stored(CUSTOMER).blockStartedAt, T0 + 10 * MIN);
    at(T0 + 90 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, iso(T0 + 10 * MIN));
    at(T0 + 2 * HOUR + 1);
    assert.deepEqual([(await data(CUSTOMER)).blockNewWork, (await data(CUSTOMER)).blockStartedAt], [false, null], "ends at the edited end");
  });

  test("a blocking emergency hiding a rule that ends under it: cleared when the emergency ends, next rule starts fresh", async () => {
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 30 * MIN));
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + HOUR, T0 + 2 * HOUR));
    at(T0 + 20 * MIN);
    await emergencyOn(FREE_COURIER);
    at(T0 + 40 * MIN);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 10 * MIN), "rule ended under the emergency: still continuous");
    at(T0 + 45 * MIN);
    await emergencyOff(FREE_COURIER);
    assert.deepEqual([stored(FREE_COURIER).blockNewWork, stored(FREE_COURIER).blockStartedAt], [false, null]);
    at(T0 + 90 * MIN);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + HOUR));
  });

  test("availability reads never write: no state row, audit, outbox or commit, whatever edges have passed", async () => {
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 20 * MIN));
    await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 30 * MIN, T0 + HOUR));
    const before = snapshot();
    for (const t of [T0 + 5 * MIN, T0 + 15 * MIN, T0 + 25 * MIN, T0 + 45 * MIN, T0 + 2 * HOUR, T0 + 45 * MIN]) {
      at(t);
      await data(FREE_COURIER);
      await data(CUSTOMER);
    }
    assert.equal(snapshot(), before);
    // and the same holds with an unknown start (D-K) on record
    rawRule(CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + 5 * HOUR);
    at(T0 + 3 * HOUR);
    const unknownBefore = snapshot();
    assert.equal((await data(CUSTOMER)).blockStartedAt, null);
    assert.equal(snapshot(), unknownBefore);
  });

  test("concurrent admin writes and scheduler runs (row-locked, some from a lagging replica) agree on one start", async () => {
    // Two admin writes at once are refused by optimistic concurrency (409), so each admin
    // write races several scheduler runs instead
    const id = await createRule(FREE_COURIER, rule("MAINTENANCE", T0 + 10 * MIN, T0 + 2 * HOUR));
    at(T0 + 30 * MIN);
    await Promise.all([
      sched.reconcileApp(FREE_COURIER, T0 + 30 * MIN),
      editRule(FREE_COURIER, id, { titleEn: "Concurrent edit" }),
      sched.reconcileApp(FREE_COURIER, T0 + 29 * MIN), // replica clock behind the stored evaluation
    ]);
    await Promise.all([sched.reconcileApp(FREE_COURIER, T0 + 31 * MIN), emergencyOn(FREE_COURIER), sched.reconcileApp(FREE_COURIER, T0 + 28 * MIN)]);
    assert.deepEqual([stored(FREE_COURIER).blockNewWork, stored(FREE_COURIER).blockStartedAt], [true, T0 + 10 * MIN]);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 10 * MIN));

    // Concurrent end: emergency off + cancel, each racing scheduler runs → cleared, never resurrected
    at(T0 + 40 * MIN);
    await Promise.all([emergencyOff(FREE_COURIER), sched.reconcileApp(FREE_COURIER, T0 + 40 * MIN), sched.reconcileApp(FREE_COURIER, T0 + 39 * MIN)]);
    assert.equal(stored(FREE_COURIER).blockStartedAt, T0 + 10 * MIN, "rule still active after the emergency");
    await Promise.all([cancelRule(FREE_COURIER, id), sched.reconcileApp(FREE_COURIER, T0 + 39 * MIN), sched.reconcileApp(FREE_COURIER, T0 + 40 * MIN)]);
    assert.deepEqual([stored(FREE_COURIER).blockNewWork, stored(FREE_COURIER).blockStartedAt], [false, null]);
    at(T0 + 41 * MIN);
    assert.equal((await data(FREE_COURIER)).blockNewWork, false);
  });
});

// ---------------------------------------------------------------------------

describe("unknown block start (D-K)", () => {
  test("first record while already blocked: blockNewWork=true, blockStartedAt=null, never guessed", async () => {
    // Blocking rule present before tracking existed (no state row)
    rawRule(FREE_COURIER, AppExperienceRuleMode.MAINTENANCE, T0 - 5 * HOUR, T0 + 5 * HOUR);
    let d = await data(FREE_COURIER);
    assert.equal(d.blockNewWork, true);
    assert.equal(d.blockStartedAt, null, "not the rule's start, not evaluatedAt, not deployment time");

    await reconcile(FREE_COURIER);
    assert.equal(stored(FREE_COURIER).blockNewWork, true);
    assert.equal(stored(FREE_COURIER).blockStartedAt, null);

    // Stays unknown across a source change while the block continues
    at(T0 + HOUR);
    await emergencyOn(FREE_COURIER);
    d = await data(FREE_COURIER);
    assert.equal(d.source, "EMERGENCY");
    assert.equal(d.blockStartedAt, null);
  });

  test("recovery: once the block genuinely ends, the next block has an exact start", async () => {
    const r = rawRule(FREE_COURIER, AppExperienceRuleMode.MAINTENANCE, T0 - 5 * HOUR, T0 + 5 * HOUR);
    await reconcile(FREE_COURIER);
    at(T0 + 10 * MIN);
    await cancelRule(FREE_COURIER, r.id);
    assert.equal((await data(FREE_COURIER)).blockNewWork, false);
    at(T0 + 20 * MIN);
    await emergencyOn(FREE_COURIER);
    assert.equal((await data(FREE_COURIER)).blockStartedAt, iso(T0 + 20 * MIN));
  });

  test("an admin write on an app with no state row: blocked before the write → unknown; unblocked before → the write's instant", async () => {
    rawRule(FREE_COURIER, AppExperienceRuleMode.MAINTENANCE, T0 - 5 * HOUR, T0 + 5 * HOUR);
    await emergencyOn(FREE_COURIER);
    assert.equal(stored(FREE_COURIER).blockNewWork, true);
    assert.equal(stored(FREE_COURIER).blockStartedAt, null);

    await emergencyOn(CUSTOMER);
    assert.equal(stored(CUSTOMER).blockStartedAt, T0);
  });

  test("a row from before block tracking (block_new_work NULL) is treated as no history", async () => {
    await reconcile(CUSTOMER); // row: NORMAL
    const row = stored(CUSTOMER);
    h.store.state.set(CUSTOMER, { ...row, blockNewWork: null, blockStartedAt: null });
    rawRule(CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + HOUR); // outside the API
    assert.equal((await data(CUSTOMER)).blockStartedAt, null);
  });

  test("a config changed outside the admin API (version differs from the row) → unknown, not guessed", async () => {
    await reconcile(CUSTOMER);
    const c = h.store.configs.get(CUSTOMER)!;
    h.store.configs.set(CUSTOMER, { ...c, emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: "manual", configVersion: c.configVersion + 1 });
    at(T0 + 5 * MIN);
    assert.equal((await data(CUSTOMER)).blockStartedAt, null);
    await reconcile(CUSTOMER);
    assert.equal(stored(CUSTOMER).blockStartedAt, null);
  });
});

// ---------------------------------------------------------------------------

describe("pure helpers", () => {
  const cfg = { appKey: CUSTOMER, emergencyMode: "NONE", emergencyBlockNewWork: true };
  const r = (id: string, mode: string, s: number, e: number | null, blockNewWork = true) => ({ id, appKey: CUSTOMER, mode, status: "SCHEDULED", startsAt: s, endsAt: e, blockNewWork });

  test("advanceBlockState walks every edge in (from, to], in order", () => {
    const rules = [r("a", "MAINTENANCE", 10, 20), r("b", "MAINTENANCE", 20, 30), r("c", "COMING_SOON", 35, 40)];
    const s = (to: number): BlockState => advanceBlockState(UNBLOCKED, cfg, rules, 0, to);
    assert.deepEqual(s(9), UNBLOCKED);
    assert.deepEqual(s(25), { blockNewWork: true, blockStartedAt: 10 }); // handover a → b at 20
    assert.deepEqual(s(32), UNBLOCKED);
    assert.deepEqual(s(36), { blockNewWork: true, blockStartedAt: 35 });
    // from after to (a replica's clock behind): only `to` is evaluated
    assert.deepEqual(advanceBlockState({ blockNewWork: true, blockStartedAt: 10 }, cfg, rules, 50, 25), { blockNewWork: true, blockStartedAt: 10 });
  });

  test("nextAvailabilityTransition skips edges that change nothing", () => {
    const rules = [r("a", "ANNOUNCEMENT", 5, 6), r("m", "MAINTENANCE", 10, 100, false), r("n", "MAINTENANCE", 50, 60, false)];
    // Same priority: the later start (n) wins at 50, so the winning rule changes there
    assert.equal(nextAvailabilityTransition(cfg, rules, 0), 10);
    assert.equal(nextAvailabilityTransition(cfg, rules, 10), 50);
  });
});

// ---------------------------------------------------------------------------

describe("access: service tokens, exact scope → key mapping", () => {
  test("14. order scope: CUSTOMER only", async () => {
    assert.equal((await avail(CUSTOMER, serviceToken("order"))).status, 200);
    for (const k of [FREE_COURIER, MERCHANT, COURIER, DELIVERY_OFFICE]) {
      const res = await avail(k, serviceToken("order"));
      assert.equal(res.status, 403, k);
      assert.equal(res.body.message, "insufficient_permissions");
    }
  });

  test("15. delivery scope: FREE_COURIER only", async () => {
    assert.equal((await avail(FREE_COURIER, serviceToken("delivery"))).status, 200);
    for (const k of [CUSTOMER, MERCHANT, COURIER, DELIVERY_OFFICE]) assert.equal((await avail(k, serviceToken("delivery"))).status, 403, k);
  });

  test("the mapping is exactly order→CUSTOMER, delivery→FREE_COURIER", () => {
    assert.deepEqual({ ...AVAILABILITY_KEY_BY_SCOPE }, { order: CUSTOMER, delivery: FREE_COURIER });
    assert.ok(Object.isFrozen(AVAILABILITY_KEY_BY_SCOPE));
  });

  test("16. other service scopes are refused", async () => {
    for (const scope of ["admin", "marketing", "websocket", "catalog", "vendor", "notification", "constructor", "__proto__", "toString"]) {
      for (const k of [CUSTOMER, FREE_COURIER]) assert.equal((await avail(k, serviceToken(scope))).status, 403, `${scope} ${k}`);
    }
  });

  test("17. user tokens are refused, every role including ADMIN", async () => {
    for (const role of ["CUSTOMER", "VENDOR", "DELIVERY", "DELIVERY_OFFICE", "ADMIN"]) {
      const res = await avail(CUSTOMER, userToken(role));
      assert.equal(res.status, 403, role);
    }
  });

  test("18. missing, malformed, wrongly signed or expired service tokens → 401", async () => {
    assert.equal((await avail(CUSTOMER, null)).status, 401);
    assert.equal((await avail(CUSTOMER, "not-a-jwt")).status, 401);
    const forged = jwt.sign({ sub: "order-service-id", scope: "order", iss: "auth-service", jti: randomUUID() }, "x".repeat(64), { expiresIn: 300 });
    assert.equal((await avail(CUSTOMER, forged)).status, 401);
    const expired = jwt.sign(
      { sub: "order-service-id", scope: "order", iss: "auth-service", jti: randomUUID(), exp: Math.floor(Date.now() / 1000) - 60 },
      process.env.JWT_SERVICE_ACCESS_SECRET!,
    );
    assert.equal((await avail(CUSTOMER, expired)).status, 401);
  });

  test("19. unsupported app keys → 404 (exact, case-sensitive)", async () => {
    for (const k of ["customer", "ADMIN", "NOPE", "CUSTOMER%20", "FREE-COURIER"]) {
      const res = await avail(k, serviceToken("order"));
      assert.equal(res.status, 404, k);
    }
  });

  test("20. only GET; other internal paths still end in the internal 404", async () => {
    assert.equal((await h.call("POST", `/internal/app-availability/${CUSTOMER}`, { token: serviceToken("order") })).status, 404);
    assert.equal((await h.call("GET", `/internal/app-availability`, { token: serviceToken("order") })).status, 404);
    assert.equal((await h.call("GET", `/internal/nope`, { token: serviceToken("order") })).status, 404);
    assert.equal((await h.call("GET", `/internal/app-availability/${CUSTOMER}`)).status, 401);
  });

  test("21. no public config fields leak into the answer, even with content and an emergency reason", async () => {
    await createRule(CUSTOMER, rule("MAINTENANCE", T0 - HOUR, T0 + HOUR, { ctaUrl: "https://example.com/x", ctaLabelEn: "More", ctaLabelAr: "المزيد" }));
    await createRule(CUSTOMER, rule("ANNOUNCEMENT", T0 - HOUR, T0 + HOUR));
    await emergencyOn(CUSTOMER);
    const r = await avail(CUSTOMER);
    assert.deepEqual(Object.keys(r.body.data).sort(), FIELDS);
    const raw = JSON.stringify(r.body);
    for (const s of [REASON, "Maintenance", "example.com", "configVersion", "content", "announcement", "upcoming", "forceUpdate"]) {
      assert.ok(!raw.includes(s), s);
    }
  });
});
