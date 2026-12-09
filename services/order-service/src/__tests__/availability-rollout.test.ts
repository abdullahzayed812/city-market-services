import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey, AppUnavailableError } from "@city-market/shared";
import { Logger, createAppAvailabilityClient } from "@city-market/shared/node";
import { OrderService } from "../application/services/order.service";

// MEM P1-08 D-I: APP_AVAILABILITY_ENFORCEMENT rollout, from raw configuration to createOrder.
// Default (missing / invalid) is shadow; enforcement needs an explicit "on" AND a valid
// MARKETING_SERVICE_URL; a missing / invalid URL disables checks with a warning.

const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const BLOCKED = {
  success: true,
  data: {
    appKey: "CUSTOMER",
    blockNewWork: true,
    mode: "MAINTENANCE",
    source: "RULE",
    ruleId: "r1",
    evaluatedAt: new Date(T0).toISOString(),
    nextTransitionAt: null,
    blockStartedAt: new Date(T0 - 60_000).toISOString(),
  },
};

const run = async (raw: { url?: string; enforcement?: string }) => {
  const log = { warn: [] as string[], info: [] as string[], marketing: 0 };
  const orig = { warn: Logger.warn, info: Logger.info };
  (Logger as any).warn = (m: string) => void log.warn.push(m);
  (Logger as any).info = (m: string) => void log.info.push(m);
  try {
    const client = createAppAvailabilityClient(raw, {
      appKey: AppExperienceKey.CUSTOMER,
      tokens: { getServiceToken: async () => "svc-secret-token" },
      serviceName: "order-service",
      clock: () => T0,
      fetchImpl: (async () => (log.marketing++, { status: 200, json: async () => BLOCKED })) as any,
    });
    const stub = () => new Proxy({}, { get: () => async () => false }) as any;
    const svc = new OrderService(stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), client);
    // Reaching the creation manager means the gate let the order through
    (svc as any).creationManager = { create: async () => { throw new Error("creation reached"); } };
    let outcome: "created" | "refused";
    try {
      await svc.createOrder({ items: [] } as any, "u1");
      outcome = "created";
    } catch (e) {
      if (e instanceof AppUnavailableError) outcome = "refused";
      else if (e instanceof Error && e.message === "creation reached") outcome = "created";
      else throw e;
    }
    return { outcome, client, ...log };
  } finally {
    Object.assign(Logger, orig);
  }
};

const URL_OK = "http://marketing-service:3013";

describe("rollout modes against a blocked CUSTOMER app", () => {
  test("on (explicit) → refused", async () => {
    const r = await run({ url: URL_OK, enforcement: "on" });
    assert.equal(r.outcome, "refused");
    assert.equal(r.client.enforcement, "on");
    assert.deepEqual(r.warn, []);
  });

  test("shadow → evaluated and logged, order still created", async () => {
    const r = await run({ url: URL_OK, enforcement: "shadow" });
    assert.equal(r.outcome, "created");
    assert.equal(r.marketing, 1);
    assert.ok(r.warn.some((m) => m.includes("would refuse")), r.warn.join(" | "));
  });

  test("off → no evaluation at all (marketing never asked, nothing logged per request)", async () => {
    const r = await run({ url: URL_OK, enforcement: "off" });
    assert.equal(r.outcome, "created");
    assert.equal(r.marketing, 0);
    assert.deepEqual(r.warn, []);
  });

  test("mode missing → shadow, with a startup warning", async () => {
    const r = await run({ url: URL_OK });
    assert.equal(r.client.enforcement, "shadow");
    assert.equal(r.outcome, "created");
    assert.ok(r.warn.some((m) => m.includes("APP_AVAILABILITY_ENFORCEMENT is not set")));
  });

  test("mode invalid (enforce / true / 1 / yes) → shadow, never on", async () => {
    for (const enforcement of ["enforce", "true", "1", "yes", "ON!"]) {
      const r = await run({ url: URL_OK, enforcement });
      assert.equal(r.client.enforcement, "shadow", enforcement);
      assert.equal(r.outcome, "created", enforcement);
      assert.ok(r.warn.some((m) => m.includes("invalid value")), enforcement);
    }
  });

  test("URL missing or invalid → checks disabled even with on, clear warning, no secret in it", async () => {
    for (const url of [undefined, "", "marketing-service:3013", "http://admin:pw123@marketing-service:3013"]) {
      const r = await run({ url, enforcement: "on" });
      assert.equal(r.client.enforcement, "off", String(url));
      assert.equal(r.outcome, "created", String(url));
      assert.equal(r.marketing, 0, String(url));
      assert.ok(r.warn.some((m) => m.includes("MARKETING_SERVICE_URL") && m.includes("DISABLED")), String(url));
      assert.ok(!r.warn.join(" ").includes("pw123") && !r.warn.join(" ").includes("svc-secret-token"));
    }
  });
});

describe("service configuration has no enforcing default", () => {
  test("env schema: MARKETING_SERVICE_URL and APP_AVAILABILITY_ENFORCEMENT unset → undefined", () => {
    const saved = { u: process.env.MARKETING_SERVICE_URL, e: process.env.APP_AVAILABILITY_ENFORCEMENT };
    delete process.env.MARKETING_SERVICE_URL;
    delete process.env.APP_AVAILABILITY_ENFORCEMENT;
    try {
      const modPath = require.resolve("../config/env");
      delete require.cache[modPath];
      const { config } = require("../config/env");
      assert.equal(config.marketingServiceUrl, undefined);
      assert.equal(config.appAvailabilityEnforcement, undefined);
    } finally {
      if (saved.u !== undefined) process.env.MARKETING_SERVICE_URL = saved.u;
      if (saved.e !== undefined) process.env.APP_AVAILABILITY_ENFORCEMENT = saved.e;
    }
  });
});
