import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppUnavailableError } from "@city-market/shared";
import { AvailabilityDecision, Logger } from "@city-market/shared/node";
import {
  ClaimAvailability,
  FreelanceClaimGate,
  ORDER_CREATED_AT_PRECISION_MS,
  compareOrderToBlock,
  parseOrderCreatedAt,
} from "../application/services/freelance-claim-gate";

// MEM P1-08 remediation item 4: orders.created_at is whole-second, blockStartedAt is ms.
// A freelance claim during a block is allowed only when createdAt + 1000 <= blockStartedAt.

const S = Date.parse("2030-03-01T12:00:00.000Z"); // a whole second
const FREELANCER = { courierType: "FREELANCE" };
const delivery = { id: "d-9", customerOrderId: "o-9" };

const availability = (blockStartedAt: number | null, enforcement: "on" | "shadow" = "on"): ClaimAvailability => {
  const d: AvailabilityDecision = { blockNewWork: true, blockStartedAt, nextTransitionAt: null, origin: "fresh" } as AvailabilityDecision;
  return {
    enforcement,
    check: async () => d,
    unavailableError: () => new AppUnavailableError(),
    logWouldBlock: (what, _d, extra) => Logger.warn(`would refuse ${what}`, extra),
  };
};

/** Runs fn with Logger.warn captured; returns the captured (message, meta) pairs. */
const captureWarn = async (fn: () => Promise<unknown>) => {
  const seen: { message: string; meta: any }[] = [];
  const orig = Logger.warn;
  (Logger as any).warn = (message: string, meta?: unknown) => seen.push({ message, meta });
  try {
    await fn().catch((e) => seen.push({ message: "THROWN", meta: e }));
  } finally {
    (Logger as any).warn = orig;
  }
  return seen;
};

describe("conservative order vs block comparison", () => {
  test("precision constant is one second", () => assert.equal(ORDER_CREATED_AT_PRECISION_MS, 1000));

  test("boundaries", () => {
    const block = S + 400; // block began 0.4 s into second S
    assert.equal(compareOrderToBlock(S - 5000, block), "before", "definitely older");
    assert.equal(compareOrderToBlock(S - 1000, block), "before", "previous second: its latest instant S-1ms < block");
    assert.equal(compareOrderToBlock(S, block), "ambiguous", "same stored second as the block start");
    assert.equal(compareOrderToBlock(S + 1000, block), "during", "newer");
    // Block on a whole second: the conservative boundary itself is allowed, 1 ms later is not
    assert.equal(compareOrderToBlock(S - 1000, S), "before", "createdAt + 1000 == blockStartedAt");
    assert.equal(compareOrderToBlock(S - 999, S), "ambiguous");
    assert.equal(compareOrderToBlock(S, S), "during", "at the block start");
  });
});

describe("parseOrderCreatedAt (UTC / zone handling)", () => {
  test("ISO 8601 with Z or an offset", () => {
    assert.equal(parseOrderCreatedAt("2030-03-01T12:00:00.000Z"), S);
    assert.equal(parseOrderCreatedAt("2030-03-01T12:00:00Z"), S);
    assert.equal(parseOrderCreatedAt("2030-03-01T15:00:00+03:00"), S, "Baghdad offset means the same instant");
    assert.equal(parseOrderCreatedAt("2030-03-01T07:00:00-05:00"), S);
  });

  test("missing, malformed or zone-less → null (never read as local time)", () => {
    for (const v of [undefined, null, "", 1772366400000, "2030-03-01 12:00:00", "2030-03-01T12:00:00", "2030-03-01", "yesterday", "2030-13-45T99:00:00Z", {}]) {
      assert.equal(parseOrderCreatedAt(v), null, JSON.stringify(v));
    }
  });
});

describe("gate decisions and structured reasons", () => {
  const run = (createdAt: number | null | (() => never), blockStartedAt: number | null, enforcement: "on" | "shadow" = "on") => {
    const gate = new FreelanceClaimGate(availability(blockStartedAt, enforcement), {
      getCustomerOrderCreatedAt: async () => (typeof createdAt === "function" ? createdAt() : createdAt),
    });
    return captureWarn(() => gate.assertClaimAllowed(FREELANCER, delivery));
  };
  const reasonOf = (seen: { message: string; meta: any }[]) => seen.find((s) => s.meta?.reason)?.meta.reason;
  const thrown = (seen: { message: string; meta: any }[]) => seen.some((s) => s.message === "THROWN" && s.meta instanceof AppUnavailableError);

  test("definitely older → allowed, no warning", async () => {
    const seen = await run(S - 60_000, S + 400);
    assert.equal(thrown(seen), false);
    assert.equal(seen.length, 0);
  });

  test("exactly at the conservative boundary → allowed", async () => {
    assert.equal(thrown(await run(S - 1000, S)), false);
  });

  test("same second as the block start → refused as ambiguous, structured log without personal data", async () => {
    const seen = await run(S, S + 400);
    assert.equal(thrown(seen), true);
    const amb = seen.find((s) => s.meta?.reason === "order_created_at_ambiguous")!;
    assert.ok(amb, JSON.stringify(seen));
    assert.deepEqual(Object.keys(amb.meta).sort(), ["blockStartedAt", "customerOrderId", "orderCreatedAt", "precisionMs", "reason"]);
    assert.equal(amb.meta.orderCreatedAt, "2030-03-01T12:00:00.000Z");
    assert.equal(amb.meta.blockStartedAt, "2030-03-01T12:00:00.400Z");
    assert.equal(reasonOf(seen.filter((s) => s.message.includes("refused"))), "order_created_at_ambiguous");
  });

  test("newer order → refused (order_created_during_block)", async () => {
    const seen = await run(S + 2000, S + 400);
    assert.equal(thrown(seen), true);
    assert.equal(reasonOf(seen), "order_created_during_block");
  });

  test("missing / non-finite / unreadable order time → refused (order_created_at_unavailable)", async () => {
    for (const createdAt of [null, NaN, Infinity, () => { throw new Error("order-service down"); }] as const) {
      const seen = await run(createdAt as any, S + 400);
      assert.equal(thrown(seen), true, String(createdAt));
      assert.equal(reasonOf(seen), "order_created_at_unavailable", String(createdAt));
    }
  });

  test("missing block start → refused (block_start_unknown, D-K), order not consulted", async () => {
    const seen = await run(() => { throw new Error("must not be asked"); }, null);
    assert.equal(thrown(seen), true);
    assert.equal(reasonOf(seen), "block_start_unknown");
  });

  test("shadow: an ambiguous claim is logged with its reason and allowed", async () => {
    const seen = await run(S, S + 400, "shadow");
    assert.equal(thrown(seen), false);
    assert.ok(seen.some((s) => s.message.startsWith("would refuse") && s.meta.reason === "order_created_at_ambiguous"));
  });
});
