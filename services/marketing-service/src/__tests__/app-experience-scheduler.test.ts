import "./helpers/env";
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import {
  AdminPermission,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceMode,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  BaseEvent,
  EventType,
  resolveAppExperience,
} from "@city-market/shared";
import { AdminRule } from "../core/entities/app-experience-admin.entity";
import { StateChangedBy } from "../core/entities/app-experience-events.entity";
import { IAppExperienceAdminRepository } from "../core/interfaces/app-experience-admin.repository";
import { AppExperienceScheduler } from "../application/services/app-experience-scheduler.service";
import { EVENT_HANDOFF_MS, evaluateEffectiveState, SCHEDULE_TRANSITION_ACTION } from "../application/services/app-experience-state";
import { OutboxRelay, Timers } from "../application/services/event-relay.service";
import { HOUR, MIN, T0, liveRulesOf, makeAdmin, memoryAdminRepo, memoryOutbox, newStore, startHarness, Store } from "./helpers/admin-world";

// MEM P1-07 scheduler / reconciler and outbox relay, on the in-memory world (fake clock,
// fake timers, per-app row locks with SKIP LOCKED semantics). Real MySQL / RabbitMQ
// behaviour is covered by scheduler.mysql.test.ts and rabbitmq.integration.test.ts.

const { CUSTOMER, MERCHANT, COURIER, FREE_COURIER, DELIVERY_OFFICE } = AppExperienceKey;
const SEC = 1000;

const fakeBus = () => {
  const bus = {
    fail: false as boolean | string,
    published: [] as BaseEvent[],
    publish: async (e: BaseEvent) => {
      if (bus.fail) throw new Error(typeof bus.fail === "string" ? bus.fail : "RabbitMQ unavailable: connect ECONNREFUSED");
      bus.published.push(e);
    },
  };
  return bus;
};

/** Timers that only fire when the test says so. */
const manualTimers = () => {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  const t: Timers & { pending: typeof pending; fireAll: () => void } = {
    pending,
    set: (fn, ms) => {
      pending.set(++id, { fn, ms });
      return id;
    },
    clear: (h) => void pending.delete(h as number),
    fireAll: () => {
      const all = [...pending.entries()];
      pending.clear();
      for (const [, p] of all) p.fn();
    },
  };
  return t;
};

let n = 0;
const addRule = (s: Store, appKey: AppExperienceKey, mode: AppExperienceRuleMode, startsAt: number, endsAt: number | null, over: Partial<AdminRule> = {}) => {
  const r: AdminRule = {
    id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    appKey,
    mode,
    status: AppExperienceRuleStatus.SCHEDULED,
    titleAr: "صيانة",
    titleEn: `Rule ${n}`,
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
    blockNewWork: true,
    dismissible: true,
    createdBy: "admin-1",
    updatedBy: "admin-1",
    createdAt: T0 - HOUR,
    updatedAt: T0 - HOUR,
    ...over,
  };
  s.rules.set(r.id, r);
  return r;
};

interface World {
  s: Store;
  bus: ReturnType<typeof fakeBus>;
  relay: OutboxRelay;
  sched: AppExperienceScheduler;
  repo: IAppExperienceAdminRepository;
  /** Events published since the last call */
  take: () => BaseEvent[];
}

const world = (store: Store = newStore(), opts: { timers?: Timers; repo?: IAppExperienceAdminRepository } = {}): World => {
  const bus = fakeBus();
  const clock = () => store.now;
  const relay = new OutboxRelay({ outbox: memoryOutbox(store), bus, clock });
  const repo = opts.repo ?? memoryAdminRepo(store);
  const sched = new AppExperienceScheduler({ repo, dispatcher: relay, clock, timers: opts.timers ?? manualTimers() });
  let seen = 0;
  return {
    s: store,
    bus,
    relay,
    sched,
    repo,
    take: () => {
      const out = bus.published.slice(seen);
      seen = bus.published.length;
      return out;
    },
  };
};

const types = (events: BaseEvent[]) => events.map((e) => `${e.type}:${(e.payload as any).appKey}`);
const configChanged = (events: BaseEvent[]) => events.filter((e) => e.type === EventType.APP_CONFIG_CHANGED);

/** World with the initial records written (the first-ever cycle) and its events consumed. */
const initialized = async (store: Store = newStore()) => {
  const w = world(store);
  await w.sched.runCycle("startup");
  w.take();
  return w;
};

describe("reconciler: rule boundaries", () => {
  test("first ever cycle records every app and announces each once (APP_CONFIG_CHANGED only)", async () => {
    const w = world();
    const r = await w.sched.runCycle("startup");
    assert.deepEqual(
      r.outcomes.map((o) => o.status),
      Array(5).fill("initialized"),
    );
    const events = w.take();
    assert.equal(events.length, 5);
    assert.ok(events.every((e) => e.type === EventType.APP_CONFIG_CHANGED));
    assert.equal(w.s.state.size, 5);
    for (const st of w.s.state.values()) assert.equal(st.changedBy, StateChangedBy.SCHEDULER);
    // Again at the same instant: nothing new
    await w.sched.runCycle("poll");
    assert.deepEqual(w.take(), []);
  });

  test("start boundary: nothing before it, one announcement at it, only for that app", async () => {
    const s = newStore();
    const rule = addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + 70 * MIN);
    const w = await initialized(s);

    s.now = T0 + 10 * MIN - 1;
    await w.sched.runCycle("poll");
    assert.deepEqual(w.take(), []);

    s.now = T0 + 10 * MIN;
    const r = await w.sched.runCycle("boundary");
    const events = w.take();
    assert.deepEqual(types(events), ["APP_CONFIG_CHANGED:COURIER", "ADMIN_DATA_CHANGED:COURIER"]);
    assert.deepEqual(events[0].payload, { appKey: "COURIER", configVersion: 1, trigger: "SCHEDULE" });
    assert.deepEqual(events[1].payload, {
      resource: "app-experience",
      resourceId: "COURIER",
      action: SCHEDULE_TRANSITION_ACTION,
      appKey: "COURIER",
      actorUserId: null,
    });
    const st = s.state.get(COURIER)!;
    assert.equal(st.effectiveMode, AppExperienceMode.MAINTENANCE);
    assert.equal(st.effectiveRuleId, rule.id);
    assert.equal(st.changedBy, StateChangedBy.SCHEDULER);
    assert.equal(st.changedAt, T0 + 10 * MIN);
    assert.equal(st.nextTransitionAt, T0 + 70 * MIN);
    assert.deepEqual(
      r.outcomes.filter((o) => o.status === "changed").map((o) => o.appKey),
      [COURIER],
    );
    // Nothing written to the rule or the config (history untouched, no version bump)
    assert.equal(s.rules.get(rule.id)!.updatedAt, T0 - HOUR);
    assert.equal(s.configs.get(COURIER)!.configVersion, 1);
    assert.equal(s.audit.length, 0, "a scheduler transition is not an admin action: no audit row");
  });

  test("end boundary: back to NORMAL exactly at endsAt (window is start <= now < end)", async () => {
    const s = newStore();
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 - MIN, T0 + 5 * MIN);
    const w = await initialized(s);
    assert.equal(s.state.get(CUSTOMER)!.effectiveMode, AppExperienceMode.MAINTENANCE);

    s.now = T0 + 5 * MIN - 1;
    await w.sched.runCycle("poll");
    assert.deepEqual(w.take(), []);
    s.now = T0 + 5 * MIN;
    await w.sched.runCycle("boundary");
    assert.deepEqual(types(w.take()), ["APP_CONFIG_CHANGED:CUSTOMER", "ADMIN_DATA_CHANGED:CUSTOMER"]);
    assert.equal(s.state.get(CUSTOMER)!.effectiveMode, AppExperienceMode.NORMAL);
    assert.equal(s.state.get(CUSTOMER)!.nextTransitionAt, null);
  });

  test("the same boundary reconciled repeatedly is announced once", async () => {
    const s = newStore();
    addRule(s, MERCHANT, AppExperienceRuleMode.COMING_SOON, T0 + MIN, null);
    const w = await initialized(s);
    s.now = T0 + MIN;
    for (let i = 0; i < 5; i++) await w.sched.runCycle("poll");
    s.now = T0 + 2 * MIN;
    await w.sched.runCycle("poll");
    assert.equal(configChanged(w.take()).length, 1);
  });

  test("an announcement starting and ending is a change (clients show / hide it)", async () => {
    const s = newStore();
    addRule(s, DELIVERY_OFFICE, AppExperienceRuleMode.ANNOUNCEMENT, T0 + MIN, T0 + 2 * MIN);
    const w = await initialized(s);
    s.now = T0 + MIN;
    await w.sched.runCycle("boundary");
    assert.equal(s.state.get(DELIVERY_OFFICE)!.announcementRuleId !== null, true);
    s.now = T0 + 2 * MIN;
    await w.sched.runCycle("boundary");
    assert.equal(s.state.get(DELIVERY_OFFICE)!.announcementRuleId, null);
    assert.equal(configChanged(w.take()).length, 2);
  });

  test("overlapping windows: a lower-priority rule starting under a higher one is no change; the higher one ending is", async () => {
    const s = newStore();
    const high = addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0, T0 + 30 * MIN, { priority: 10 });
    const low = addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + 60 * MIN, { priority: 1 });
    const w = await initialized(s);
    assert.equal(s.state.get(COURIER)!.effectiveRuleId, high.id);

    s.now = T0 + 10 * MIN; // low starts, high still wins
    await w.sched.runCycle("boundary");
    assert.deepEqual(w.take(), [], "effective configuration unchanged: no event");
    assert.equal(s.state.get(COURIER)!.nextTransitionAt, T0 + 30 * MIN, "the stored next boundary still moves on");

    s.now = T0 + 30 * MIN; // high ends, low takes over
    await w.sched.runCycle("boundary");
    assert.equal(configChanged(w.take()).length, 1);
    assert.equal(s.state.get(COURIER)!.effectiveRuleId, low.id);

    s.now = T0 + 60 * MIN;
    await w.sched.runCycle("boundary");
    assert.equal(configChanged(w.take()).length, 1);
    assert.equal(s.state.get(COURIER)!.effectiveMode, AppExperienceMode.NORMAL);
  });

  test("a maintenance rule starting under an active emergency changes nothing the app shows: no event", async () => {
    const s = newStore();
    s.configs.set(COURIER, { ...s.configs.get(COURIER)!, emergencyMode: AppExperienceEmergencyMode.MAINTENANCE, emergencyReason: "x".repeat(20) });
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, T0 + HOUR);
    const w = await initialized(s);
    s.now = T0 + MIN;
    await w.sched.runCycle("boundary");
    assert.deepEqual(w.take(), []);
  });

  test("multiple apps: each boundary is announced for its own app only", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, null);
    addRule(s, FREE_COURIER, AppExperienceRuleMode.COMING_SOON, T0 + 2 * MIN, null);
    const w = await initialized(s);
    s.now = T0 + MIN;
    await w.sched.runCycle("boundary");
    assert.deepEqual(types(configChanged(w.take())), ["APP_CONFIG_CHANGED:COURIER"]);
    s.now = T0 + 2 * MIN;
    await w.sched.runCycle("boundary");
    assert.deepEqual(types(configChanged(w.take())), ["APP_CONFIG_CHANGED:FREE_COURIER"]);
  });

  test("the stored state is exactly the shared resolver's answer (no logic of its own)", async () => {
    const s = newStore();
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + HOUR, { priority: 3 });
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 - MIN, T0 + HOUR, { priority: 3 });
    addRule(s, CUSTOMER, AppExperienceRuleMode.COMING_SOON, T0 - HOUR, null, { priority: 100 });
    addRule(s, CUSTOMER, AppExperienceRuleMode.ANNOUNCEMENT, T0 - HOUR, null);
    const w = await initialized(s);
    const expected = resolveAppExperience(s.configs.get(CUSTOMER)!, liveRulesOf(s, CUSTOMER, T0), { now: T0 });
    const st = s.state.get(CUSTOMER)!;
    assert.equal(st.effectiveMode, expected.effective.mode);
    assert.equal(st.effectiveRuleId, expected.effective.ruleId);
    assert.equal(st.announcementRuleId, expected.announcement?.ruleId ?? null);
    assert.equal(st.nextTransitionAt, Date.parse(expected.nextTransitionAt!));
    assert.equal(st.fingerprint, evaluateEffectiveState(s.configs.get(CUSTOMER)!, liveRulesOf(s, CUSTOMER, T0), T0).fingerprint);
    void w;
  });

  test("UTC instants: a rule written with an offset fires at its true instant, whatever the process time zone", async () => {
    const s = newStore();
    // 2030-03-01T17:30:00+05:30 is 12:00:00Z = T0
    const start = Date.parse("2030-03-01T17:30:00+05:30");
    assert.equal(start, T0);
    // 09:00-04:00 is 13:00Z
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, start, Date.parse("2030-03-01T09:00:00-04:00"));
    s.now = T0 - 1;
    const w = await initialized(s);
    s.now = T0;
    await w.sched.runCycle("boundary");
    assert.equal(configChanged(w.take()).length, 1);
    s.now = Date.parse("2030-03-01T12:59:59.999Z");
    await w.sched.runCycle("poll");
    assert.deepEqual(w.take(), []);
    s.now = Date.parse("2030-03-01T13:00:00Z"); // = 09:00-04:00: the end
    await w.sched.runCycle("poll");
    assert.equal(configChanged(w.take()).length, 1);
    assert.equal(s.state.get(CUSTOMER)!.effectiveMode, AppExperienceMode.NORMAL);
  });
});

describe("restart recovery", () => {
  test("a rule that started AND ended while the service was down: no replay of the obsolete state", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + 20 * MIN);
    await initialized(s); // service A ran at T0, then stopped
    s.now = T0 + 45 * MIN;
    const restarted = world(s); // service B starts
    const r = await restarted.sched.runCycle("startup");
    assert.deepEqual(restarted.take(), [], "NORMAL before and after: nothing to announce");
    assert.ok(r.outcomes.every((o) => o.status === "unchanged"));
  });

  test("boundaries missed while down are announced once, as the CURRENT state only", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, T0 + 20 * MIN);
    const b = addRule(s, COURIER, AppExperienceRuleMode.COMING_SOON, T0 + 30 * MIN, T0 + 90 * MIN);
    await initialized(s);
    s.now = T0 + 45 * MIN;
    const restarted = world(s);
    await restarted.sched.runCycle("startup");
    const events = restarted.take();
    assert.deepEqual(types(events), ["APP_CONFIG_CHANGED:COURIER", "ADMIN_DATA_CHANGED:COURIER"]);
    assert.equal(s.state.get(COURIER)!.effectiveRuleId, b.id);
    assert.equal(s.state.get(COURIER)!.effectiveMode, AppExperienceMode.COMING_SOON);
  });

  test("a rule already expired at startup: its end is announced; it never comes back", async () => {
    const s = newStore();
    addRule(s, MERCHANT, AppExperienceRuleMode.MAINTENANCE, T0 - HOUR, T0 + MIN);
    await initialized(s);
    assert.equal(s.state.get(MERCHANT)!.effectiveMode, AppExperienceMode.MAINTENANCE);
    s.now = T0 + 2 * HOUR;
    const restarted = world(s);
    await restarted.sched.runCycle("startup");
    assert.equal(configChanged(restarted.take()).length, 1);
    assert.equal(s.state.get(MERCHANT)!.effectiveMode, AppExperienceMode.NORMAL);
    await restarted.sched.runCycle("poll");
    assert.deepEqual(restarted.take(), []);
  });

  test("a cancelled rule is never activated: not at its start, not after a restart", async () => {
    const s = newStore();
    const r = addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, T0 + HOUR);
    const w = await initialized(s);
    s.rules.set(r.id, { ...r, status: AppExperienceRuleStatus.CANCELLED });
    s.now = T0 + MIN;
    await w.sched.runCycle("boundary");
    assert.deepEqual(w.take(), []);
    s.now = T0 + 30 * MIN;
    const restarted = world(s);
    await restarted.sched.runCycle("startup");
    assert.deepEqual(restarted.take(), []);
    assert.equal(s.state.get(CUSTOMER)!.effectiveMode, AppExperienceMode.NORMAL);
    assert.equal(s.rules.get(r.id)!.status, AppExperienceRuleStatus.CANCELLED);
  });

  test("events committed but never published before a crash go out after the restart (same ids)", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, null);
    const w = await initialized(s);
    w.bus.fail = true; // the process dies before its publish reaches the broker
    s.now = T0 + MIN;
    await w.sched.runCycle("boundary");
    const pending = s.outbox.filter((r) => r.status === "PENDING");
    assert.equal(pending.length, 2);

    const restarted = world(s);
    await restarted.sched.runCycle("startup");
    assert.deepEqual(restarted.take(), [], "the state was recorded: the scheduler does not announce it again");
    s.now = T0 + MIN + EVENT_HANDOFF_MS;
    await restarted.relay.runCycle();
    const out = restarted.take();
    assert.deepEqual(
      out.map((e) => e.id),
      pending.map((r) => r.eventId),
    );
    assert.ok(s.outbox.every((r) => r.status === "PUBLISHED"));
  });
});

describe("multi-instance safety and idempotency", () => {
  test("two replicas reconciling the same boundary at once: one announcement", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, null);
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, null);
    const shared = memoryAdminRepo(s); // one "database"
    const a = world(s, { repo: shared });
    await a.sched.runCycle("startup");
    a.take();
    const b = world(s, { repo: shared });
    s.now = T0 + MIN;
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all([a.sched.runCycle("boundary"), b.sched.runCycle("boundary")]);
      // A locked app is retried by its replica after the short retry delay
      if (results.every((r) => r.outcomes.every((o) => o.status !== "locked"))) break;
    }
    const all = [...a.take(), ...b.take()];
    assert.deepEqual(types(configChanged(all)).sort(), ["APP_CONFIG_CHANGED:COURIER", "APP_CONFIG_CHANGED:CUSTOMER"]);
    assert.equal(s.outbox.filter((r) => r.type === EventType.APP_CONFIG_CHANGED && r.createdAt === T0 + MIN).length, 2);
  });

  test("a replica never waits behind a lock: the app is skipped and retried after the short delay", async () => {
    const s = newStore();
    const repo = memoryAdminRepo(s);
    const w = world(s, { repo });
    let release: (() => void) | undefined;
    const holding = repo.transaction(async (tx) => {
      await tx.lockConfig(COURIER); // an admin write in progress
      await new Promise<void>((r) => (release = r));
    });
    while (!release) await new Promise((r) => setImmediate(r));
    const r = await w.sched.runCycle("poll");
    assert.equal(r.outcomes.find((o) => o.appKey === COURIER)!.status, "locked");
    assert.equal(r.nextRunAt, T0 + 1000);
    release!();
    await holding;
    const again = await w.sched.runCycle("retry");
    assert.equal(again.outcomes.find((o) => o.appKey === COURIER)!.status, "initialized");
  });

  test("overlapping cycles in one process are coalesced, never run in parallel", async () => {
    const s = newStore();
    const inner = memoryAdminRepo(s);
    let active = 0;
    let maxActive = 0;
    const repo: IAppExperienceAdminRepository = {
      ...inner,
      transaction: async (fn) => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          return await inner.transaction(fn);
        } finally {
          active--;
        }
      },
    };
    const w = world(s, { repo });
    await Promise.all([w.sched.runCycle("poll"), w.sched.runCycle("nudge"), w.sched.runCycle("boundary")]);
    assert.equal(maxActive, 1);
    assert.equal(configChanged(w.take()).length, 5, "initialized once per app, despite three triggers");
  });

  test("a crash inside the reconciliation transaction changes nothing; the next cycle announces once", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + MIN, null);
    const w = await initialized(s);
    const before = { ...s.state.get(COURIER)! };
    s.now = T0 + MIN;
    s.failAfterEnqueue = true;
    const r = await w.sched.runCycle("boundary");
    assert.equal(r.outcomes.find((o) => o.appKey === COURIER)!.status, "error");
    assert.deepEqual(s.state.get(COURIER), before, "state rolled back");
    assert.equal(s.outbox.filter((x) => x.createdAt === T0 + MIN).length, 0, "outbox rows rolled back");
    assert.deepEqual(w.take(), []);
    assert.equal(r.nextRunAt, T0 + MIN + 5000, "retried after the error delay");
    s.failAfterEnqueue = false;
    await w.sched.runCycle("retry");
    assert.equal(configChanged(w.take()).length, 1);
  });

  test("an admin write records its own state: the scheduler doesn't announce it a second time", async () => {
    const store = newStore();
    const h = await startHarness({ store });
    try {
      const admin = makeAdmin(h.auth, [AdminPermission.APP_CONTROL]);
      const w = world(store);
      await w.sched.runCycle("startup");
      w.take();
      h.events.length = 0;
      const res = await h.call("POST", "/admin/app-experience/COURIER/rules", {
        token: admin.token,
        body: {
          mode: "MAINTENANCE",
          titleAr: "صيانة",
          titleEn: "Maintenance",
          bodyAr: "نص",
          bodyEn: "Body",
          startsAt: new Date(T0 - MIN).toISOString(), // already started: applies at once
          status: "SCHEDULED",
        },
      });
      assert.equal(res.status, 201);
      assert.deepEqual(types(h.events), ["APP_CONFIG_CHANGED:COURIER", "ADMIN_DATA_CHANGED:COURIER"]);
      assert.equal((h.events[1].payload as any).actorUserId, admin.userId);
      const st = store.state.get(COURIER)!;
      assert.equal(st.changedBy, StateChangedBy.ADMIN);
      assert.equal(st.effectiveMode, AppExperienceMode.MAINTENANCE);
      assert.equal(st.configVersion, 2);
      await w.sched.runCycle("nudge");
      assert.deepEqual(w.take(), [], "already announced by the write");
    } finally {
      await h.close();
    }
  });

  test("an admin write whose publish fails is published later by the relay with the same ids", async () => {
    const store = newStore();
    const h = await startHarness({ store });
    try {
      const admin = makeAdmin(h.auth, [AdminPermission.APP_EMERGENCY]);
      h.bus.fail = true;
      const res = await h.call("POST", "/admin/app-experience/CUSTOMER/emergency", {
        token: admin.token,
        body: { mode: "MAINTENANCE", reason: "Payment provider outage, incident OPS-4711" },
      });
      assert.equal(res.status, 200, "a broker failure never fails a committed write");
      await new Promise((r) => setImmediate(r));
      const rows = store.outbox.filter((r) => r.status === "PENDING");
      assert.equal(rows.length, 2);
      assert.ok(!JSON.stringify(rows).includes("OPS-4711"), "no emergency reason in the outbox");

      const w = world(store); // the relay of any replica
      store.now = T0 + EVENT_HANDOFF_MS - 1;
      await w.relay.runCycle();
      assert.deepEqual(w.take(), [], "the writer's handoff window is respected");
      store.now = T0 + EVENT_HANDOFF_MS;
      await w.relay.runCycle();
      assert.deepEqual(
        w.take().map((e) => e.id),
        rows.map((r) => r.eventId),
      );
    } finally {
      await h.close();
    }
  });
});

describe("timing: next-boundary timer and poll", () => {
  test("the next run is the earliest boundary (+ margin), capped by the poll interval", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * SEC, null);
    addRule(s, CUSTOMER, AppExperienceRuleMode.MAINTENANCE, T0 + 20 * SEC, null);
    const w = world(s);
    const r = await w.sched.runCycle("startup");
    assert.equal(r.nextRunAt, T0 + 10 * SEC + 25);
    s.rules.clear();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * MIN, null);
    const later = await w.sched.runCycle("poll");
    assert.equal(later.nextRunAt, T0 + 30 * SEC, "far boundary: the poll interval (catches rules written by another replica)");
  });

  test("start(): the timer fires the startup cycle, then re-arms at the boundary; a nudge moves it earlier, never later", async () => {
    const s = newStore();
    addRule(s, COURIER, AppExperienceRuleMode.MAINTENANCE, T0 + 10 * SEC, null);
    const timers = manualTimers();
    const w = world(s, { timers });
    w.sched.start();
    assert.equal([...timers.pending.values()][0].ms, 0);
    timers.fireAll();
    await w.sched.idle();
    await new Promise((r) => setImmediate(r));
    assert.equal(w.sched.nextRunAt, T0 + 10 * SEC + 25);
    assert.equal([...timers.pending.values()][0].ms, 10 * SEC + 25);
    w.take();

    // A local admin write → re-plan at once
    w.sched.nudge();
    assert.equal(w.sched.nextRunAt, T0);
    timers.fireAll();
    await w.sched.idle();
    await new Promise((r) => setImmediate(r));
    assert.equal(w.sched.nextRunAt, T0 + 10 * SEC + 25);

    // Fire at the boundary
    s.now = T0 + 10 * SEC + 25;
    timers.fireAll();
    await w.sched.idle();
    await new Promise((r) => setImmediate(r));
    assert.equal(configChanged(w.take()).length, 1);
    w.sched.stop();
    assert.equal(timers.pending.size, 0);
  });
});

describe("outbox relay", () => {
  const seed = (s: Store, count: number, at = T0) => {
    for (let i = 0; i < count; i++) {
      s.outbox.push({
        seq: s.outbox.length + 1,
        eventId: randomUUID(),
        type: EventType.APP_CONFIG_CHANGED,
        appKey: CUSTOMER,
        payload: { appKey: CUSTOMER, configVersion: 1 },
        createdAt: at,
        availableAt: at,
        attempts: 0,
        status: "PENDING",
        publishedAt: null,
        lastError: null,
      });
    }
  };

  let s: Store;
  let w: World;
  beforeEach(() => {
    s = newStore();
    w = world(s);
  });

  test("publishes due rows in order with their stored id, type, payload and creation time", async () => {
    seed(s, 3);
    await w.relay.runCycle();
    const out = w.take();
    assert.deepEqual(
      out.map((e) => e.id),
      s.outbox.map((r) => r.eventId),
    );
    assert.equal(out[0].type, EventType.APP_CONFIG_CHANGED);
    assert.deepEqual(out[0].payload, { appKey: CUSTOMER, configVersion: 1 });
    assert.equal(new Date(out[0].timestamp).getTime(), T0);
    assert.ok(s.outbox.every((r) => r.status === "PUBLISHED" && r.attempts === 1));
  });

  test("RabbitMQ unavailable: nothing is marked published; exponential backoff; one broker call per batch; recovery publishes all", async () => {
    seed(s, 3);
    w.bus.fail = true;
    const r1 = await w.relay.drainOnce();
    assert.deepEqual(r1, { taken: 3, published: 0, retried: 1, failed: 0 });
    assert.equal(s.outbox[0].attempts, 1);
    assert.equal(s.outbox[0].availableAt, T0 + 1000);
    assert.equal(s.outbox[1].attempts, 0, "not attempted after the broker failed for the first row");
    assert.ok(s.outbox.every((r) => r.status === "PENDING"));

    s.now = T0 + 1000;
    await w.relay.drainOnce();
    assert.equal(s.outbox[0].availableAt, T0 + 1000 + 2000, "backoff doubles");

    w.bus.fail = false;
    s.now = T0 + 3000;
    await w.relay.runCycle();
    assert.equal(w.take().length, 3);
    assert.ok(s.outbox.every((r) => r.status === "PUBLISHED"));
  });

  test("a publish confirmation failure (broker nack / timeout) is a retry, not a success", async () => {
    seed(s, 1);
    w.bus.fail = "RabbitMQ did not confirm the event";
    await w.relay.drainOnce();
    assert.equal(s.outbox[0].status, "PENDING");
    assert.equal(s.outbox[0].lastError, "RabbitMQ did not confirm the event");
  });

  test("an event the broker never took within 24 h is given up (FAILED, logged), not retried forever", async () => {
    seed(s, 1, T0 - 24 * HOUR);
    w.bus.fail = true;
    const r = await w.relay.drainOnce();
    assert.equal(r.failed, 1);
    assert.equal(s.outbox[0].status, "FAILED");
  });

  test("two relays at once never take the same row (SKIP LOCKED); each event reaches the broker once", async () => {
    seed(s, 40);
    // One "database" (shared row locks), two relays
    const shared = memoryOutbox(s);
    const a = new OutboxRelay({ outbox: shared, bus: w.bus, clock: () => s.now, batchSize: 7 });
    const b = new OutboxRelay({ outbox: shared, bus: w.bus, clock: () => s.now, batchSize: 7 });
    await Promise.all([a.runCycle(), b.runCycle()]);
    const ids = w.take().map((e) => e.id);
    assert.equal(ids.length, 40);
    assert.equal(new Set(ids).size, 40);
  });

  test("published but not marked (crash / DB error after the confirm): delivered again with the SAME id", async () => {
    const outbox = memoryOutbox(s);
    const broken = { ...outbox, markPublished: async () => Promise.reject(new Error("ECONNRESET")) };
    const writer = new OutboxRelay({ outbox: broken, bus: w.bus, clock: () => s.now });
    seed(s, 1);
    await writer.dispatch([s.outbox[0]]);
    assert.equal(s.outbox[0].status, "PENDING");
    await w.relay.runCycle();
    const ids = w.take().map((e) => e.id);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1], "a consumer drops the second copy by its id");
  });

  test("retention: published and failed rows older than 7 days are purged; pending rows never", async () => {
    seed(s, 2, T0 - 8 * 24 * HOUR);
    s.outbox[0].status = "PUBLISHED";
    s.outbox[1].status = "PENDING";
    s.outbox[1].availableAt = T0 + HOUR;
    seed(s, 1, T0 - 8 * 24 * HOUR);
    s.outbox[2].status = "FAILED";
    await w.relay.runCycle();
    assert.deepEqual(
      s.outbox.map((r) => r.status),
      ["PENDING"],
    );
  });

  test("database down: the cycle fails softly and the rows stay for the next one", async () => {
    const down = new OutboxRelay({
      outbox: { ...memoryOutbox(s), processDue: async () => Promise.reject(new Error("connect ECONNREFUSED")) },
      bus: w.bus,
      clock: () => s.now,
    });
    seed(s, 1);
    await down.runCycle(); // no throw
    await w.relay.runCycle();
    assert.equal(w.take().length, 1);
  });
});
