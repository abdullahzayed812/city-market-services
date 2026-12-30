import "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { MeasurementType } from "@city-market/shared";
import { MarketingOffersClient, type OfferLine } from "../infrastructure/http/marketing-offers-client";
import { applicableOffer, priceLine, quoteHash, storedLineDiscount } from "../application/utils/order-pricing";

// MEM Phase 2 / Phase C: the marketing-service offers client and the pure line-pricing rules.
// Order-level behaviour on MySQL is in pricing.mysql.test.ts.

const P = "11111111-1111-4111-8111-111111111111";
const V = "22222222-2222-4222-8222-222222222222";
const line = (over: Partial<OfferLine> = {}): OfferLine => ({
  vendorProductId: P,
  offerId: "33333333-3333-4333-8333-333333333333",
  offerRevision: 2,
  vendorId: V,
  referencePrice: 50,
  salePrice: 40,
  discountPct: 20,
  endsAt: "2030-01-02T00:00:00.000Z",
  ...over,
});
const NOW = Date.parse("2030-01-01T00:00:00.000Z");

const client = (replies: Array<{ status: number; body?: unknown } | "hang">, calls: { url: string; init: any }[] = [], tokens = { n: 0, invalidated: 0 }) =>
  new MarketingOffersClient(
    "http://marketing:3013/",
    { getServiceToken: async () => `t${++tokens.n}`, invalidate: () => void tokens.invalidated++ },
    50,
    (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      const r = replies.shift() ?? { status: 200, body: { success: true, data: { items: [] } } };
      if (r === "hang")
        return new Promise((_res, rej) => {
          // AbortSignal.timeout's timer doesn't keep the process alive; a server's event loop does
          const alive = setTimeout(() => {}, 5000);
          init.signal.addEventListener("abort", () => {
            clearTimeout(alive);
            rej(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
          });
        });
      return { status: r.status, json: async () => r.body } as any;
    }) as typeof fetch,
  );

describe("MarketingOffersClient", () => {
  test("POSTs the ids with the service token to /internal/offers/effective; lines by product", async () => {
    const calls: { url: string; init: any }[] = [];
    const lines = await client([{ status: 200, body: { success: true, data: { items: [line()] } } }], calls).effective([P, P]);
    assert.equal(calls[0].url, "http://marketing:3013/internal/offers/effective");
    assert.equal(calls[0].init.headers.Authorization, "Bearer t1");
    assert.deepEqual(JSON.parse(calls[0].init.body), { vendorProductIds: [P] });
    assert.deepEqual(lines.get(P), line());
  });

  test("401: a new token, once", async () => {
    const tokens = { n: 0, invalidated: 0 };
    const calls: any[] = [];
    await client([{ status: 401 }, { status: 200, body: { success: true, data: { items: [] } } }], calls, tokens).effective([P]);
    assert.equal(tokens.invalidated, 1);
    assert.equal(calls[1].init.headers.Authorization, "Bearer t2");
    await assert.rejects(client([{ status: 401 }, { status: 401 }]).effective([P]), /offers_http_401/);
  });

  test("errors, malformed answers and timeouts throw (the order then uses regular prices)", async () => {
    await assert.rejects(client([{ status: 503 }]).effective([P]), /offers_http_503/);
    await assert.rejects(client([{ status: 200, body: { success: true, data: {} } }]).effective([P]), /offers_unexpected_response/);
    await assert.rejects(client(["hang"]).effective([P]));
  });

  test("a malformed line is dropped, the others kept; more than 200 ids go in several calls", async () => {
    const lines = await client([{ status: 200, body: { success: true, data: { items: [line(), { vendorProductId: "x" }] } } }]).effective([P]);
    assert.equal(lines.size, 1);
    const calls: any[] = [];
    const ids = Array.from({ length: 250 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await client([], calls).effective(ids);
    assert.deepEqual(calls.map((c) => JSON.parse(c.init.body).vendorProductIds.length), [200, 50]);
  });
});

describe("line pricing", () => {
  const product = { id: P, vendorId: V, price: 50, measurementType: MeasurementType.UNIT };

  test("applies only at the approved price, in its window, for the same store, and when cheaper", () => {
    assert.ok(applicableOffer(product, line(), NOW));
    assert.equal(applicableOffer({ ...product, price: 55 }, line(), NOW), null);
    assert.equal(applicableOffer(product, line({ endsAt: "2029-12-31T23:59:59.000Z" }), NOW), null);
    assert.equal(applicableOffer(product, line({ vendorId: P }), NOW), null);
    assert.equal(applicableOffer(product, line({ salePrice: 50 }), NOW), null);
    assert.equal(applicableOffer(product, undefined, NOW), null);
  });

  test("priced line and its saving; weight per kg; rounded to the cent", () => {
    assert.deepEqual(priceLine(product, 3, line()), { unitPrice: 40, originalUnitPrice: 50, offerId: line().offerId, offerRevision: 2, totalPrice: 120, discount: 30 });
    assert.deepEqual(priceLine(product, 3, null), { unitPrice: 50, originalUnitPrice: null, offerId: null, offerRevision: null, totalPrice: 150, discount: 0 });
    const w = priceLine({ price: 12.5, measurementType: MeasurementType.WEIGHT }, 750, line({ salePrice: 9.99 }));
    assert.equal(w.totalPrice, 7.49); // 9.99 × 0.75 = 7.4925
    assert.equal(w.discount, 1.89); // 9.38 − 7.49
  });

  test("stored line saving after a proposal follows the current amount", () => {
    assert.equal(storedLineDiscount({ originalUnitPrice: 50, quantity: 2, totalPrice: 80 }), 20);
    assert.equal(storedLineDiscount({ originalUnitPrice: 200, quantity: null, requestedWeightGrams: 1000, actualWeightGrams: 800, totalPrice: 120 }), 40);
    assert.equal(storedLineDiscount({ originalUnitPrice: 50, quantity: 0, requestedWeightGrams: 0, totalPrice: 0 }), 0);
    assert.equal(storedLineDiscount({ originalUnitPrice: null, quantity: 2, totalPrice: 100 }), 0);
  });

  test("quoteHash: independent of line order; changes with price, offer, amount or fee", () => {
    const a = { vendorProductId: P, amount: 2, unitPrice: 40, offerId: "o" };
    const b = { vendorProductId: V, amount: 1, unitPrice: 10, offerId: null };
    const h = quoteHash([a, b], 15);
    assert.equal(quoteHash([b, a], 15), h);
    assert.notEqual(quoteHash([{ ...a, unitPrice: 50 }, b], 15), h);
    assert.notEqual(quoteHash([{ ...a, offerId: null }, b], 15), h);
    assert.notEqual(quoteHash([{ ...a, amount: 3 }, b], 15), h);
    assert.notEqual(quoteHash([a, b], 15.01), h);
  });
});
