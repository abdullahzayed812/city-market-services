import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey, DeliveryStatus } from "@city-market/shared";
import { AppAvailabilityClient, AvailabilityEnforcement, Logger } from "@city-market/shared/node";
import { FreelanceDispatcher } from "../application/services/freelance-dispatcher";
import { DeliverySlaWorker } from "../application/workers/sla.worker";

// MEM P1-08 D-G: during an effective FREE_COURIER block no "new freelance job" announcement
// (DELIVERY_OPEN_TO_FREELANCE) is published. Existing-work events keep flowing. Real
// AppAvailabilityClient over a fake marketing-service; fake repositories and publisher.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const body = (blockNewWork: boolean, mode = blockNewWork ? "MAINTENANCE" : "NORMAL", nextTransitionAt: number | null = null) => ({
  success: true,
  data: {
    appKey: "FREE_COURIER",
    blockNewWork,
    mode,
    source: mode === "NORMAL" ? "DEFAULT" : "RULE",
    ruleId: mode === "NORMAL" ? null : "r-1",
    evaluatedAt: iso(T0),
    nextTransitionAt: nextTransitionAt === null ? null : iso(nextTransitionAt),
    blockStartedAt: blockNewWork ? iso(T0 - 30 * MIN) : null,
  },
});

type Reply = { body?: unknown; throws?: boolean };

const delivery = (over: Record<string, unknown> = {}) =>
  ({
    id: "d-1",
    customerOrderId: "o-1",
    customerId: "cust-1",
    status: DeliveryStatus.PENDING,
    fulfillmentType: "FREELANCE",
    courierId: null,
    deliveryOfficeId: null,
    pickupLocations: [],
    ...over,
  }) as any;

const world = (replies: Reply[], enforcement: AvailabilityEnforcement = "on") => {
  const w = { now: T0, marketing: 0, published: [] as { method: string; data: any }[], repo: [] as string[], infos: [] as string[] };
  const availability = new AppAvailabilityClient({
    baseUrl: "http://marketing.test:3013",
    appKey: AppExperienceKey.FREE_COURIER,
    tokens: { getServiceToken: async () => "svc" },
    fetchImpl: (async () => {
      w.marketing++;
      const r = replies.shift() ?? { throws: true };
      if (r.throws) throw new Error("ECONNREFUSED");
      return { status: 200, json: async () => r.body } as any;
    }) as typeof fetch,
    clock: () => w.now,
    enforcement,
  });
  const publisher = new Proxy({}, { get: (_t, method: string) => async (data: any) => void w.published.push({ method, data }) }) as any;
  const courierRepo = {
    findActiveFreelancers: async () => (w.repo.push("findActiveFreelancers"), [{ userId: "fl-1" }, { userId: "fl-2" }]),
    updateAvailability: async (id: string, v: boolean) => void w.repo.push(`updateAvailability ${id} ${v}`),
    incrementCancellations: async (id: string) => void w.repo.push(`incrementCancellations ${id}`),
  } as any;
  const dispatcher = new FreelanceDispatcher(
    { freelanceEnabled: true, officePriorityWindowMins: 0, freelanceRadiusKm: 0, freelanceMaxCashHeld: 0, courierLocationStaleMins: 10 },
    courierRepo,
    publisher,
    availability,
  );
  return { w, dispatcher, courierRepo, publisher };
};

const opens = (w: { published: { method: string; data: any }[] }) => w.published.filter((p) => p.method === "publishDeliveryOpenToFreelance");

const withInfos = async (w: { infos: string[] }, fn: () => Promise<void>) => {
  const orig = Logger.info;
  (Logger as any).info = (m: string) => void w.infos.push(m);
  try {
    await fn();
  } finally {
    (Logger as any).info = orig;
  }
};

describe("D-G: new freelance job notifications", () => {
  test("normal state → announced to nearby freelancers", async () => {
    const { w, dispatcher } = world([{ body: body(false) }]);
    await dispatcher.notifyDeliveryOpen(delivery());
    assert.deepEqual(opens(w).map((p) => p.data), [{ deliveryId: "d-1", courierUserIds: ["fl-1", "fl-2"] }]);
  });

  test("blocked (on) → suppressed: nothing published, freelancer list not even read", async () => {
    for (const mode of ["MAINTENANCE", "COMING_SOON", "EMERGENCY"]) {
      const { w, dispatcher } = world([{ body: body(true, mode) }]);
      await withInfos(w, () => dispatcher.notifyDeliveryOpen(delivery()));
      assert.equal(w.published.length, 0, mode);
      assert.deepEqual(w.repo, [], mode);
      assert.ok(w.infos.some((m) => m.includes("suppressed") && m.includes("d-1")), mode);
    }
  });

  test("a MAINTENANCE answer with blockNewWork=false is not a block → announced", async () => {
    const { w, dispatcher } = world([{ body: body(false, "MAINTENANCE") }]);
    await dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(w).length, 1);
  });

  test("shadow → logs 'would suppress' and still announces", async () => {
    const { w, dispatcher } = world([{ body: body(true) }], "shadow");
    await withInfos(w, () => dispatcher.notifyDeliveryOpen(delivery()));
    assert.equal(opens(w).length, 1);
    assert.ok(w.infos.some((m) => m.includes("(shadow) would suppress")));
  });

  test("off → existing behaviour, marketing-service never asked", async () => {
    const { w, dispatcher } = world([{ body: body(true) }], "off");
    await dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(w).length, 1);
    assert.equal(w.marketing, 0);
  });

  test("marketing unavailable with no last-known-good → fail open → announced", async () => {
    const { w, dispatcher } = world([{ throws: true }]);
    await dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(w).length, 1);
  });

  test("marketing unavailable: valid LKG block keeps suppressing; expired LKG (10 min / transition) → announced", async () => {
    const lkg = world([{ body: body(true) }, { throws: true }]);
    await lkg.dispatcher.notifyDeliveryOpen(delivery());
    lkg.w.now = T0 + 9 * MIN; // past the 5 s cache, within 10 min
    await lkg.dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(lkg.w).length, 0, "LKG still a block");

    const old = world([{ body: body(true) }, { throws: true }]);
    await old.dispatcher.notifyDeliveryOpen(delivery());
    old.w.now = T0 + 10 * MIN;
    await old.dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(old.w).length, 1, "LKG older than 10 min → fail open");

    const ended = world([{ body: body(true, "MAINTENANCE", T0 + 2 * MIN) }, { throws: true }]);
    await ended.dispatcher.notifyDeliveryOpen(delivery());
    ended.w.now = T0 + 2 * MIN; // the block's scheduled end
    await ended.dispatcher.notifyDeliveryOpen(delivery());
    assert.equal(opens(ended.w).length, 1, "LKG never outlives nextTransitionAt");
  });

  test("freelance disabled → unchanged: no announcement, no availability call", async () => {
    const { w, courierRepo, publisher } = world([{ body: body(false) }]);
    const d = new FreelanceDispatcher({ freelanceEnabled: false } as any, courierRepo, publisher, undefined);
    await d.notifyDeliveryOpen(delivery());
    assert.equal(w.published.length + w.marketing, 0);
  });
});

describe("D-G: existing work is not affected during a block (SLA worker paths)", () => {
  const slaWorld = (replies: Reply[], current: any) => {
    const base = world(replies);
    const deliveryRepo = {
      findByIdForUpdate: async () => current,
      findById: async () => ({ ...current, status: DeliveryStatus.PENDING, courierId: null }),
      returnToPending: async () => void base.w.repo.push("returnToPending"),
      revertToAccepted: async () => void base.w.repo.push("revertToAccepted"),
      update: async () => void base.w.repo.push("update"),
    } as any;
    const sla = new Proxy({}, { get: (_t, m: string) => async () => void base.w.published.push({ method: `sla.${m}`, data: null }) }) as any;
    const db = { withTransaction: async (fn: (c: unknown) => unknown) => fn({}) } as any;
    const worker = new DeliverySlaWorker(deliveryRepo, base.courierRepo, base.publisher, db, sla, base.dispatcher);
    return { ...base, worker };
  };
  const job = (slaType: string) => ({ data: { slaType, entityId: "d-1" } }) as any;
  const methods = (w: { published: { method: string }[] }) => w.published.map((p) => p.method);

  test("freelancer's pickup SLA expires: courier freed, returned-to-pool and SLA events published; only the new-job push is suppressed", async () => {
    const { w, worker } = slaWorld([{ body: body(true) }], delivery({ status: DeliveryStatus.ASSIGNED, courierId: "c-7" }));
    await worker.handle(job("courier_pickup"));
    assert.deepEqual(methods(w), ["publishSlaCourierPickupExpired", "sla.scheduleAcceptanceSla", "publishDeliveryReturnedToPool"]);
    assert.ok(w.repo.includes("updateAvailability c-7 true") && w.repo.includes("returnToPending"));
  });

  test("office courier's pickup SLA expires: office path unchanged and availability never asked", async () => {
    const { w, worker } = slaWorld([{ body: body(true) }], delivery({ status: DeliveryStatus.ASSIGNED, courierId: "c-8", fulfillmentType: "OFFICE", deliveryOfficeId: "off-1" }));
    await worker.handle(job("courier_pickup"));
    assert.ok(methods(w).includes("publishSlaCourierPickupExpired"));
    assert.ok(w.repo.includes("revertToAccepted"));
    assert.equal(opens(w).length, 0);
    assert.equal(w.marketing, 0);
  });

  test("office-priority window over during a block: no announcement; acceptance SLA still applies", async () => {
    const { w, worker } = slaWorld([{ body: body(true) }], delivery());
    await worker.handle(job("freelance_open"));
    assert.equal(opens(w).length, 0);
    const accept = slaWorld([], delivery());
    await accept.worker.handle(job("delivery_acceptance"));
    assert.deepEqual(methods(accept.w), ["sla.cancelFreelanceOpen", "publishSlaDeliveryAcceptanceExpired", "publishDeliveryFailed"]);
    assert.equal(accept.w.marketing, 0, "acceptance SLA never asks availability");
  });

  test("same paths in the normal state still announce (control)", async () => {
    const { w, worker } = slaWorld([{ body: body(false) }], delivery({ status: DeliveryStatus.ASSIGNED, courierId: "c-7" }));
    await worker.handle(job("courier_pickup"));
    assert.equal(opens(w).length, 1);
  });
});
