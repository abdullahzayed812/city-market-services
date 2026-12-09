import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey, AppUnavailableError } from "@city-market/shared";
import { AppAvailabilityClient } from "@city-market/shared/node";
import { FreelanceClaimGate } from "../application/services/freelance-claim-gate";
import { DeliveryService } from "../application/services/delivery.service";

// MEM P1-08.6: freelance claims during a FREE_COURIER block (D-D, D-K). Real
// AppAvailabilityClient over a fake marketing-service, fake order-service timestamps.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const START = T0 - 30 * MIN; // block began 30 min ago

const answer = (blockNewWork: boolean, blockStartedAt: number | null = blockNewWork ? START : null) => ({
  success: true,
  data: {
    appKey: "FREE_COURIER",
    blockNewWork,
    mode: blockNewWork ? "MAINTENANCE" : "NORMAL",
    source: blockNewWork ? "EMERGENCY" : "DEFAULT",
    ruleId: null,
    evaluatedAt: iso(T0),
    nextTransitionAt: null,
    blockStartedAt: blockStartedAt === null ? null : iso(blockStartedAt),
  },
});

const FREELANCER = { courierType: "FREELANCE" };
const OFFICE = { courierType: "OFFICE" };
const delivery = { id: "d-1", customerOrderId: "o-1", createdAt: new Date(START - 60 * MIN) };

const setup = (reply: { body?: unknown; throws?: boolean }, order: { createdAt?: number | null; throws?: boolean } = {}, enforcement: "on" | "shadow" | "off" = "on") => {
  const calls: string[] = [];
  const availability = new AppAvailabilityClient({
    baseUrl: "http://marketing.test:3013",
    appKey: AppExperienceKey.FREE_COURIER,
    tokens: { getServiceToken: async () => "svc" },
    fetchImpl: (async (url: any) => {
      calls.push(`marketing ${String(url).split("/internal/")[1]}`);
      if (reply.throws) throw new Error("ECONNREFUSED");
      return { status: 200, json: async () => reply.body } as any;
    }) as typeof fetch,
    clock: () => T0,
    enforcement,
  });
  const orders = {
    getCustomerOrderCreatedAt: async (id: string) => {
      calls.push(`order ${id}`);
      if (order.throws) throw new Error("order-service down");
      return order.createdAt ?? null;
    },
  };
  return { gate: new FreelanceClaimGate(availability, orders), calls };
};

const refused = (e: any) => e instanceof AppUnavailableError && e.statusCode === 503 && e.message === "app_unavailable";

describe("FreelanceClaimGate", () => {
  test("FREE_COURIER not blocked → allowed, order-service not asked", async () => {
    const { gate, calls } = setup({ body: answer(false) });
    await gate.assertClaimAllowed(FREELANCER, delivery);
    assert.deepEqual(calls, ["marketing app-availability/FREE_COURIER"]);
  });

  test("blocked, original order provably created before the block → allowed", async () => {
    // Exactly the conservative boundary: stored second + 1 s == block start
    const { gate, calls } = setup({ body: answer(true) }, { createdAt: START - 1000 });
    await gate.assertClaimAllowed(FREELANCER, delivery);
    assert.deepEqual(calls, ["marketing app-availability/FREE_COURIER", "order o-1"]);
  });

  test("blocked, order in the block start's second, at or after it → refused (503 app_unavailable)", async () => {
    for (const createdAt of [START - 999, START - 1, START, START + 1, T0 - MIN]) {
      const { gate } = setup({ body: answer(true) }, { createdAt });
      await assert.rejects(gate.assertClaimAllowed(FREELANCER, delivery), refused, String(createdAt));
    }
  });

  test("the order's timestamp decides, never delivery.createdAt", async () => {
    // The delivery row is older than the block, the order is not: refused
    const { gate } = setup({ body: answer(true) }, { createdAt: START + 5 * MIN });
    await assert.rejects(gate.assertClaimAllowed(FREELANCER, { ...delivery, createdAt: new Date(START - 999 * MIN) } as any), refused);
    // A re-pooled delivery (created after the block) of a pre-block order: allowed
    const repooled = setup({ body: answer(true) }, { createdAt: START - 5 * MIN });
    await repooled.gate.assertClaimAllowed(FREELANCER, { ...delivery, createdAt: new Date(T0) } as any);
  });

  test("D-K: blocked with an unknown start → refused, without asking order-service", async () => {
    const { gate, calls } = setup({ body: answer(true, null) }, { createdAt: START - 999 * MIN });
    await assert.rejects(gate.assertClaimAllowed(FREELANCER, delivery), refused);
    assert.ok(!calls.some((c) => c.startsWith("order")));
  });

  test("blocked, order timestamp unavailable (missing or order-service down) → refused", async () => {
    await assert.rejects(setup({ body: answer(true) }, { createdAt: null }).gate.assertClaimAllowed(FREELANCER, delivery), refused);
    await assert.rejects(setup({ body: answer(true) }, { throws: true }).gate.assertClaimAllowed(FREELANCER, delivery), refused);
  });

  test("office couriers are never checked (key COURIER)", async () => {
    const { gate, calls } = setup({ body: answer(true) });
    await gate.assertClaimAllowed(OFFICE, delivery);
    assert.deepEqual(calls, []);
  });

  test("marketing down with no previous answer → fail open (D-B)", async () => {
    const { gate } = setup({ throws: true });
    await gate.assertClaimAllowed(FREELANCER, delivery);
  });

  test("shadow: refusal logged, claim allowed; off: nothing asked", async () => {
    await setup({ body: answer(true) }, { createdAt: T0 }, "shadow").gate.assertClaimAllowed(FREELANCER, delivery);
    const off = setup({ body: answer(true) }, { createdAt: T0 }, "off");
    await off.gate.assertClaimAllowed(FREELANCER, delivery);
    assert.deepEqual(off.calls, []);
  });
});

describe("claimDelivery uses the gate before its transaction", () => {
  const service = (gate: FreelanceClaimGate | undefined, log: string[]) => {
    const stub = (name: string, impl: Record<string, (...a: any[]) => any> = {}) =>
      new Proxy({}, { get: (_t, m) => impl[String(m)] ?? (async () => { log.push(`${name}.${String(m)}`); return null; }) }) as any;
    const courierRepo = stub("courierRepo", { findByUserId: async () => ({ id: "c-1", userId: "u-1", ...FREELANCER, approvalStatus: "APPROVED", isAvailable: true }) });
    const deliveryRepo = stub("deliveryRepo", { findById: async () => delivery });
    const db = { withTransaction: async () => { log.push("transaction"); throw new Error("transaction reached"); } };
    const dispatcher = { config: { freelanceEnabled: true, freelanceRadiusKm: 0, freelanceMaxCashHeld: 0 } };
    return new DeliveryService(courierRepo, deliveryRepo, stub("publisher"), stub("orders"), stub("vendors"), stub("users"), stub("auth"), db as any, stub("tiers"), stub("offices"), dispatcher as any, stub("ratings"), gate);
  };

  test("blocked + order during block → 503 and the transaction never starts", async () => {
    const log: string[] = [];
    const { gate } = setup({ body: answer(true) }, { createdAt: T0 });
    await assert.rejects(service(gate, log).claimDelivery("d-1", "u-1"), refused);
    assert.ok(!log.includes("transaction"));
  });

  test("allowed → the existing claim transaction runs", async () => {
    const log: string[] = [];
    const { gate } = setup({ body: answer(true) }, { createdAt: START - MIN });
    await assert.rejects(service(gate, log).claimDelivery("d-1", "u-1"), /transaction reached/);
    assert.ok(log.includes("transaction"));
  });
});
