import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { AddressInfo } from "net";
import { AppExperienceKey, AppUnavailableError } from "@city-market/shared";
import { AppAvailabilityClient, authenticate, errorHandler } from "@city-market/shared/node";
import { OrderService } from "../application/services/order.service";
import { OrderController } from "../presentation/controllers/order.controller";
import { createOrderRoutes } from "../presentation/routes/order.routes";
import { userToken } from "./helpers/tokens";

// MEM P1-08.5: createOrder asks CUSTOMER availability first. Blocked → 503 app_unavailable
// before any other call (penalty, catalog, vendor, database). Real AppAvailabilityClient over
// a fake marketing-service; every other dependency is a recording stub.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const answer = (blockNewWork: boolean, next: number | null = null) => ({
  success: true,
  data: {
    appKey: "CUSTOMER",
    blockNewWork,
    mode: blockNewWork ? "MAINTENANCE" : "NORMAL",
    source: blockNewWork ? "RULE" : "DEFAULT",
    ruleId: blockNewWork ? "r1" : null,
    evaluatedAt: iso(T0),
    nextTransitionAt: next === null ? null : iso(next),
    blockStartedAt: blockNewWork ? iso(T0 - 60_000) : null,
  },
});

const harness = (reply: { status?: number; body?: unknown; throws?: boolean }, enforcement: "on" | "shadow" | "off" = "on") => {
  const calls: string[] = [];
  const fetchImpl = (async (url: any) => {
    calls.push(`marketing ${String(url)}`);
    if (reply.throws) throw new Error("ECONNREFUSED");
    return { status: reply.status ?? 200, json: async () => reply.body } as any;
  }) as typeof fetch;
  const availability = new AppAvailabilityClient({
    baseUrl: "http://marketing.test:3013",
    appKey: AppExperienceKey.CUSTOMER,
    tokens: { getServiceToken: async () => "svc" },
    fetchImpl,
    clock: () => T0,
    enforcement,
  });
  const stub = (name: string) =>
    new Proxy({}, { get: (_t, m) => async () => { calls.push(`${name}.${String(m)}`); return name === "user" ? false : undefined; } }) as any;
  const svc = new OrderService(stub("customerRepo"), stub("vendorRepo"), stub("itemRepo"), stub("proposalRepo"), stub("historyRepo"), stub("catalog"), stub("vendor"), stub("publisher"), stub("tiers"), stub("db"), stub("user"), availability);
  (svc as any).creationManager = { create: async () => { calls.push("creationManager.create"); throw new Error("stop here: creation reached"); } };
  return { svc, calls };
};

describe("createOrder availability gate", () => {
  test("NORMAL → creation proceeds (penalty check, then creation)", async () => {
    const { svc, calls } = harness({ body: answer(false) });
    await assert.rejects(svc.createOrder({ items: [] } as any, "u1"), /creation reached/);
    assert.deepEqual(calls, ["marketing http://marketing.test:3013/internal/app-availability/CUSTOMER", "user.hasActivePenalty", "creationManager.create"]);
  });

  test("blocked → AppUnavailableError (503 app_unavailable) before any other call", async () => {
    const { svc, calls } = harness({ body: answer(true, T0 + 120_000) });
    await assert.rejects(svc.createOrder({ items: [] } as any, "u1"), (e: any) => e instanceof AppUnavailableError && e.statusCode === 503 && e.retryAfterSeconds === 120);
    assert.deepEqual(calls, ["marketing http://marketing.test:3013/internal/app-availability/CUSTOMER"]);
  });

  test("marketing unreachable, no previous answer → fail open (D-B), order proceeds", async () => {
    const { svc, calls } = harness({ throws: true });
    await assert.rejects(svc.createOrder({ items: [] } as any, "u1"), /creation reached/);
    assert.ok(calls.includes("creationManager.create"));
  });

  test("shadow: blocked is logged, not enforced; off: marketing never asked", async () => {
    const shadow = harness({ body: answer(true) }, "shadow");
    await assert.rejects(shadow.svc.createOrder({ items: [] } as any, "u1"), /creation reached/);
    const off = harness({ body: answer(true) }, "off");
    await assert.rejects(off.svc.createOrder({ items: [] } as any, "u1"), /creation reached/);
    assert.ok(!off.calls.some((c) => c.startsWith("marketing")));
  });

  test("other order operations never ask availability (active work continues)", async () => {
    const { svc, calls } = harness({ body: answer(true) });
    for (const op of ["getCustomerOrderById", "acceptProposal", "rejectProposal", "resolveVendorCancellation", "acceptVendorOrder", "updateVendorOrderStatus", "updateCustomerOrderStatus"]) {
      try {
        await (svc as any)[op]("x", "u1", {});
      } catch {
        // stubs return nothing: these fail later, which is fine; only the marketing call matters
      }
    }
    assert.ok(!calls.some((c) => c.startsWith("marketing")), calls.join(", "));
  });
});

describe("POST / end to end: 503 wire shape", () => {
  test("blocked → 503 {success:false,message:app_unavailable} + Retry-After", async () => {
    const { svc } = harness({ body: answer(true, T0 + 45_000) });
    const app = express();
    app.use(express.json());
    app.use(authenticate);
    app.use("/", createOrderRoutes(new OrderController(svc)));
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${userToken("CUSTOMER")}` },
        body: JSON.stringify({ items: [{ productId: "p", quantity: 1 }], deliveryAddress: {} }),
      });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "45");
      assert.deepEqual(await res.json(), { success: false, message: "app_unavailable" });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
