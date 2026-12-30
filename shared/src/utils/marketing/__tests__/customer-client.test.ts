import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { adTarget, createMarketingCustomerApi, createMarketingEventTracker, isPricesChanged, localizedText, quoteLineByProduct, secondsLeft } from "../customer-client.js";
import { AdDestinationType, MarketingEventType } from "../../../enums/marketing.enum.js";

// The customer client shared by the customer web and mobile apps.

const fakeHttp = () => {
  const sent: Array<{ method: string; url: string; body?: unknown; params?: unknown }> = [];
  return {
    sent,
    http: {
      get: async (url: string, cfg?: { params?: Record<string, unknown> }) => (sent.push({ method: "GET", url, params: cfg?.params }), { data: { success: true, data: { items: [] } } }),
      post: async (url: string, body?: unknown) => (sent.push({ method: "POST", url, body }), { data: { success: true, data: { items: [] } } }),
    },
  };
};

describe("customer api", () => {
  test("paths; location only when both coordinates are known; lookup capped at 100", async () => {
    const { http, sent } = fakeHttp();
    const api = createMarketingCustomerApi(http);
    await api.home({ lat: 30.1, lng: 31.2 });
    await api.home({ lat: 30.1, lng: null });
    await api.campaign("c1");
    await api.offers({ campaignId: "c1", limit: 10 });
    assert.deepEqual(await api.lookup([]), []);
    await api.lookup(Array.from({ length: 150 }, (_, i) => `p${i}`));
    await api.events([]);
    await api.events([{ type: MarketingEventType.CLICK, entityType: "AD", entityId: "a1" }]);
    assert.deepEqual(
      sent.map((s) => `${s.method} ${s.url}`),
      [
        "GET /marketing/customer/home",
        "GET /marketing/customer/home",
        "GET /marketing/customer/campaigns/c1",
        "GET /marketing/customer/offers",
        "POST /marketing/customer/offers/lookup",
        "POST /marketing/customer/events",
      ],
    );
    assert.deepEqual(sent[0].params, { lat: 30.1, lng: 31.2 });
    assert.deepEqual(sent[1].params, {});
    assert.equal((sent[4].body as any).productIds.length, 100);
  });
});

describe("helpers", () => {
  test("ad targets; only https links open", () => {
    const ad = (type: AdDestinationType, ref: string | null) => ({ destination: { type, ref } });
    assert.deepEqual(adTarget(ad(AdDestinationType.CAMPAIGN, "c1")), { kind: "campaign", id: "c1" });
    assert.deepEqual(adTarget(ad(AdDestinationType.VENDOR, "v1")), { kind: "store", id: "v1" });
    assert.deepEqual(adTarget(ad(AdDestinationType.URL, "https://x.test")), { kind: "url", url: "https://x.test" });
    assert.equal(adTarget(ad(AdDestinationType.URL, "javascript:alert(1)")), null);
    assert.equal(adTarget(ad(AdDestinationType.NONE, null)), null);
    assert.equal(adTarget(ad(AdDestinationType.PRODUCT, null)), null);
  });

  test("texts, countdown, prices changed, quote lines", () => {
    assert.equal(localizedText({ ar: "عرض", en: null }, "en"), "عرض");
    assert.equal(localizedText({ ar: "عرض", en: "Deal" }, "ar-EG"), "عرض");
    assert.equal(localizedText(null, "en"), "");
    assert.equal(secondsLeft("2030-01-01T00:01:00Z", Date.parse("2030-01-01T00:00:00Z")), 60);
    assert.equal(secondsLeft("2020-01-01T00:00:00Z"), 0);
    assert.equal(isPricesChanged({ response: { status: 409, data: { message: "prices_changed" } } }), true);
    assert.equal(isPricesChanged({ response: { status: 409, data: { message: "revision_conflict" } } }), false);
    const q: any = { vendors: [{ items: [{ vendorProductId: "p1", unitPrice: 8 }] }, { items: [{ vendorProductId: "p2", unitPrice: 3 }] }] };
    assert.equal(quoteLineByProduct(q).get("p2")!.unitPrice, 3);
    assert.equal(quoteLineByProduct(null).size, 0);
  });

  test("tracker: one impression per entity and placement, clicks always, batched; failures dropped", async () => {
    const batches: any[][] = [];
    let fire: (() => void) | null = null;
    const tracker = createMarketingEventTracker({
      send: async (e) => {
        batches.push(e);
        if (batches.length === 2) throw new Error("offline");
      },
      maxBatch: 3,
      setTimer: (fn) => ((fire = fn), 1),
      clearTimer: () => (fire = null),
    });
    tracker.impression("AD", "a1", "CUSTOMER_HOME_HERO");
    tracker.impression("AD", "a1", "CUSTOMER_HOME_HERO");
    tracker.impression("AD", "a1", "CUSTOMER_HOME_STRIP");
    assert.equal(batches.length, 0);
    tracker.click("AD", "a1", "CUSTOMER_HOME_HERO"); // third event: batch full
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(batches[0].map((e) => `${e.type}:${e.placementKey}`), ["IMPRESSION:CUSTOMER_HOME_HERO", "IMPRESSION:CUSTOMER_HOME_STRIP", "CLICK:CUSTOMER_HOME_HERO"]);
    tracker.click("OFFER", "o1");
    assert.ok(fire);
    (fire as unknown as () => void)();
    await new Promise((r) => setImmediate(r));
    assert.equal(batches.length, 2); // sent (and failed quietly)
    await tracker.flush(); // nothing left
    assert.equal(batches.length, 2);
  });
});
