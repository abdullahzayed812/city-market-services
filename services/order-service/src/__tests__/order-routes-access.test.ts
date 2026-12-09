import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { AddressInfo } from "net";
import { authenticate, errorHandler } from "@city-market/shared/node";
import { createOrderRoutes } from "../presentation/routes/order.routes";
import { serviceToken, userToken } from "./helpers/tokens";

// MEM P1-08.4 (audit H-1, plan F-8): POST / creates orders for CUSTOMER user tokens only.
// The real router behind the real shared authenticate; every controller method is a stub
// that reports which handler the request reached.

const reached: string[] = [];
const stubController = new Proxy(
  {},
  { get: (_t, name) => (_req: any, res: any) => { reached.push(String(name)); res.status(200).json({ success: true, data: String(name) }); } },
) as any;

let base = "";
let server: ReturnType<express.Express["listen"]>;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use(authenticate);
  app.use("/", createOrderRoutes(stubController));
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const call = async (method: string, path: string, token?: string) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === "GET" ? undefined : JSON.stringify({ items: [] }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe("POST / (create order)", () => {
  test("CUSTOMER user token reaches create", async () => {
    reached.length = 0;
    const r = await call("POST", "/", userToken("CUSTOMER"));
    assert.equal(r.status, 200);
    assert.deepEqual(reached, ["create"]);
  });

  test("every other role → 403 insufficient_permissions, handler never reached", async () => {
    for (const role of ["VENDOR", "DELIVERY", "DELIVERY_OFFICE", "ADMIN", "SOMETHING"]) {
      reached.length = 0;
      const r = await call("POST", "/", userToken(role));
      assert.equal(r.status, 403, role);
      assert.equal(r.body.message, "insufficient_permissions");
      assert.deepEqual(reached, [], role);
    }
  });

  test("service tokens (any scope) → 403", async () => {
    for (const scope of ["order", "delivery", "admin", "websocket", "marketing", "rating"]) {
      reached.length = 0;
      const r = await call("POST", "/", serviceToken(scope));
      assert.equal(r.status, 403, scope);
      assert.deepEqual(reached, []);
    }
  });

  test("no token / bad token → 401", async () => {
    assert.equal((await call("POST", "/")).status, 401);
    assert.equal((await call("POST", "/", "not-a-jwt")).status, 401);
  });
});

describe("other order routes are unchanged", () => {
  test("customer reads, proposals and cancellation resolution still reach their handlers", async () => {
    const cases: [string, string, string][] = [
      ["GET", "/customer-orders", "getMyOrders"],
      ["GET", "/customer-orders/o-1", "getCustomerOrderById"],
      ["GET", "/delivery-fee", "getDeliveryFeePreview"],
      ["POST", "/proposals/p-1/accept", "acceptProposal"],
      ["POST", "/proposals/p-1/reject", "rejectProposal"],
      ["POST", "/customer-orders/o-1/resolve-cancellation", "resolveVendorCancellation"],
    ];
    for (const [method, path, handler] of cases) {
      reached.length = 0;
      const r = await call(method, path, userToken("CUSTOMER"));
      assert.equal(r.status, 200, path);
      assert.deepEqual(reached, [handler], path);
    }
  });

  test("service and vendor routes keep their guards (shared authorize: wrong role → 401, as before)", async () => {
    reached.length = 0;
    assert.equal((await call("POST", "/customer-orders/batch", serviceToken("delivery"))).status, 200);
    assert.equal((await call("POST", "/customer-orders/batch", userToken("CUSTOMER"))).status, 401);
    assert.equal((await call("POST", "/vendor-orders/v-1/accept", userToken("VENDOR"))).status, 200);
    assert.equal((await call("POST", "/vendor-orders/v-1/accept", userToken("CUSTOMER"))).status, 401);
    assert.equal((await call("GET", "/", userToken("ADMIN"))).status, 200);
  });
});
