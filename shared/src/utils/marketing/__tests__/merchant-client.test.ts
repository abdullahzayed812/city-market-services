import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createMarketingMerchantApi, offerMerchantActions, offerWindowProblem, previewOfferLine } from "../merchant-client.js";
import { CampaignOfferKind, OfferDiscountType, OfferDisplayStatus, OfferPauseReason, OfferStatus } from "../../../enums/marketing.enum.js";

// The merchant client shared by vendor web and vendor mobile: request shapes, the actions each
// state allows (mirrors marketing-service) and the form's pre-checks.

type Sent = { method: string; url: string; body?: unknown; params?: unknown };
const fakeHttp = () => {
  const sent: Sent[] = [];
  const go = async (s: Sent) => {
    sent.push(s);
    return { data: { success: true, data: { ok: 1 } } };
  };
  return {
    sent,
    http: {
      get: (url: string, cfg?: { params?: unknown }) => go({ method: "GET", url, params: cfg?.params }),
      post: (url: string, body?: unknown) => go({ method: "POST", url, body }),
      put: (url: string, body?: unknown) => go({ method: "PUT", url, body }),
      delete: (url: string) => go({ method: "DELETE", url }),
    },
  };
};

const input = {
  campaignId: "c1",
  startsAt: "2030-01-01T00:00:00.000Z",
  endsAt: "2030-01-05T00:00:00.000Z",
  titleAr: null,
  titleEn: "Week deal",
  descriptionAr: null,
  descriptionEn: null,
  imageKey: null,
  items: [{ vendorProductId: "p1", discountType: OfferDiscountType.PERCENTAGE, value: 10 }],
};

describe("merchant api", () => {
  test("paths and bodies", async () => {
    const { http, sent } = fakeHttp();
    const api = createMarketingMerchantApi(http);
    await api.listCampaigns();
    await api.listOffers({ status: [OfferStatus.DRAFT, OfferStatus.REJECTED], limit: 20 });
    await api.createOffer(input, true);
    await api.updateOffer("o1", input, 4, false);
    await api.offerAction("o1", "withdraw", 5);
    await api.previewOffer(input);
    assert.deepEqual(
      sent.map((s) => `${s.method} ${s.url}`),
      [
        "GET /marketing/merchant/campaigns",
        "GET /marketing/merchant/offers",
        "POST /marketing/merchant/offers",
        "PUT /marketing/merchant/offers/o1",
        "POST /marketing/merchant/offers/o1/withdraw",
        "POST /marketing/merchant/offers/preview",
      ],
    );
    assert.deepEqual(sent[1].params, { status: "DRAFT,REJECTED", limit: 20 });
    assert.equal((sent[2].body as any).submit, true);
    assert.deepEqual([(sent[3].body as any).expectedRevision, (sent[3].body as any).submit], [4, false]);
    assert.deepEqual(sent[4].body, { expectedRevision: 5 });
  });

  test("a body without success is never a result", async () => {
    const api = createMarketingMerchantApi({
      get: async () => ({ data: { success: false } }),
      post: async () => ({ data: {} }),
      put: async () => ({ data: {} }),
      delete: async () => ({ data: {} }),
    });
    await assert.rejects(api.listCampaigns(), /unexpected_response/);
  });
});

describe("merchant actions", () => {
  const a = (status: OfferStatus, displayStatus: OfferDisplayStatus, pauseReason: OfferPauseReason | null = null) => offerMerchantActions({ status, displayStatus, pauseReason });

  test("per state", () => {
    assert.deepEqual(a(OfferStatus.DRAFT, OfferDisplayStatus.DRAFT), { edit: true, submit: true, withdraw: true, pause: false, resume: false, needsResubmit: false });
    assert.deepEqual(a(OfferStatus.APPROVED, OfferDisplayStatus.ACTIVE), { edit: true, submit: false, withdraw: true, pause: true, resume: false, needsResubmit: false });
    assert.equal(a(OfferStatus.PAUSED, OfferDisplayStatus.PAUSED, OfferPauseReason.VENDOR).resume, true);
    assert.equal(a(OfferStatus.PAUSED, OfferDisplayStatus.PAUSED, OfferPauseReason.ADMIN).resume, false);
    const priceChanged = a(OfferStatus.PAUSED, OfferDisplayStatus.PAUSED, OfferPauseReason.PRICE_CHANGED);
    assert.deepEqual([priceChanged.resume, priceChanged.needsResubmit, priceChanged.edit], [false, true, true]);
    assert.deepEqual(a(OfferStatus.WITHDRAWN, OfferDisplayStatus.WITHDRAWN), { edit: false, submit: false, withdraw: false, pause: false, resume: false, needsResubmit: false });
    const expired = a(OfferStatus.APPROVED, OfferDisplayStatus.EXPIRED);
    assert.deepEqual([expired.edit, expired.pause, expired.withdraw], [false, false, true]);
  });
});

describe("form pre-checks", () => {
  const campaign = { minDiscountPct: 10, maxDiscountPct: 30, startsAt: "2030-01-01T00:00:00.000Z", endsAt: "2030-02-01T00:00:00.000Z", offerKind: CampaignOfferKind.STANDARD };

  test("line preview within the campaign bounds", () => {
    assert.deepEqual(previewOfferLine(50, { discountType: OfferDiscountType.PERCENTAGE, value: 20 }, campaign), { ok: true, salePrice: 40, discountPct: 20 });
    assert.deepEqual(previewOfferLine(50, { discountType: OfferDiscountType.FIXED_PRICE, value: 42.5 }, campaign), { ok: true, salePrice: 42.5, discountPct: 15 });
    assert.deepEqual(previewOfferLine(50, { discountType: OfferDiscountType.PERCENTAGE, value: 5 }, campaign), { ok: false, error: "offer_discount_below_min" });
    assert.deepEqual(previewOfferLine(50, { discountType: OfferDiscountType.PERCENTAGE, value: 40 }, campaign), { ok: false, error: "offer_discount_above_max" });
    assert.deepEqual(previewOfferLine(50, { discountType: OfferDiscountType.FIXED_PRICE, value: 55 }, campaign), { ok: false, error: "offer_sale_price_not_below_reference" });
    // never above the platform's 50 %, whatever the campaign says
    assert.equal(previewOfferLine(50, { discountType: OfferDiscountType.PERCENTAGE, value: 60 }, { minDiscountPct: 1, maxDiscountPct: 90 }).ok, false);
  });

  test("window", () => {
    const now = Date.parse("2029-12-01T00:00:00.000Z");
    const d = (s: string) => Date.parse(s);
    assert.equal(offerWindowProblem(d("2030-01-02T00:00:00Z"), d("2030-01-10T00:00:00Z"), campaign, now), null);
    assert.equal(offerWindowProblem(d("2030-01-10T00:00:00Z"), d("2030-01-02T00:00:00Z"), campaign, now), "window_end_before_start");
    assert.equal(offerWindowProblem(d("2029-12-30T00:00:00Z"), d("2030-01-10T00:00:00Z"), campaign, now), "offer_window_outside_campaign");
    assert.equal(offerWindowProblem(d("2030-01-01T00:00:00Z"), d("2030-02-01T00:00:00Z"), campaign, now), "offer_too_long");
    assert.equal(offerWindowProblem(d("2030-01-01T00:00:00Z"), d("2030-01-03T00:00:00Z"), { ...campaign, offerKind: CampaignOfferKind.FLASH }, now), "flash_offer_too_long");
    assert.equal(offerWindowProblem(d("2030-01-02T00:00:00Z"), d("2030-01-03T00:00:00Z"), campaign, d("2030-01-04T00:00:00Z")), "offer_window_in_past");
  });
});
