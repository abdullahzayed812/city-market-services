import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  adAdminActions,
  campaignAdminActions,
  createMarketingAdminApi,
  isMarketingConflict,
  marketingAdminCapabilities,
  MarketingHomeLayoutError,
  offerAdminActions,
} from "../admin-client.js";
import { AdStatus, CampaignStatus, OfferDisplayStatus, OfferPauseReason, OfferStatus } from "../../../enums/marketing.enum.js";

// The marketing admin client shared by admin web and admin mobile: what each permission allows,
// which actions each state offers (mirrors marketing-service), and the request shapes.

type Sent = { method: string; url: string; body?: unknown; params?: unknown };
const fakeHttp = (reply: (s: Sent) => unknown) => {
  const sent: Sent[] = [];
  const go = async (s: Sent) => {
    sent.push(s);
    const r = reply(s);
    if (r instanceof Error) throw r;
    return { data: { success: true, data: r } };
  };
  return {
    sent,
    http: {
      get: (url: string, cfg?: { params?: unknown }) => go({ method: "GET", url, params: cfg?.params }),
      post: (url: string, body?: unknown) => go({ method: "POST", url, body }),
      put: (url: string, body?: unknown) => go({ method: "PUT", url, body }),
      delete: (url: string) => go({ method: "DELETE", url }),
    } as any,
  };
};

describe("capabilities", () => {
  test("MANAGE and APPROVE are independent; either can read; nothing implied by app control", () => {
    assert.deepEqual(marketingAdminCapabilities(["MARKETING_MANAGE"]), { canRead: true, canManage: true, canApprove: false });
    assert.deepEqual(marketingAdminCapabilities(["MARKETING_APPROVE"]), { canRead: true, canManage: false, canApprove: true });
    assert.deepEqual(marketingAdminCapabilities(["APP_CONTROL", "APP_EMERGENCY"]), { canRead: false, canManage: false, canApprove: false });
    assert.deepEqual(marketingAdminCapabilities(null), { canRead: false, canManage: false, canApprove: false });
  });
});

describe("state actions", () => {
  test("offers", () => {
    const pending = offerAdminActions({ status: OfferStatus.PENDING_REVIEW, displayStatus: OfferDisplayStatus.PENDING_REVIEW, pauseReason: null });
    assert.deepEqual(pending, { approve: true, reject: true, pause: false, resume: false });
    assert.equal(offerAdminActions({ status: OfferStatus.PENDING_REVIEW, displayStatus: OfferDisplayStatus.EXPIRED, pauseReason: null }).approve, false);
    assert.equal(offerAdminActions({ status: OfferStatus.APPROVED, displayStatus: OfferDisplayStatus.ACTIVE, pauseReason: null }).pause, true);
    // Only an admin pause can be lifted by an admin; price-change and merchant pauses need the merchant
    assert.equal(offerAdminActions({ status: OfferStatus.PAUSED, displayStatus: OfferDisplayStatus.PAUSED, pauseReason: OfferPauseReason.ADMIN }).resume, true);
    assert.equal(offerAdminActions({ status: OfferStatus.PAUSED, displayStatus: OfferDisplayStatus.PAUSED, pauseReason: OfferPauseReason.PRICE_CHANGED }).resume, false);
    assert.equal(offerAdminActions({ status: OfferStatus.PAUSED, displayStatus: OfferDisplayStatus.PAUSED, pauseReason: OfferPauseReason.VENDOR }).resume, false);
  });

  test("campaigns: rules lock after the first publish; an ended campaign can't be republished", () => {
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    assert.deepEqual(campaignAdminActions({ status: CampaignStatus.DRAFT, endsAt: later }), { publish: true, pause: false, archive: true, edit: true, rulesLocked: false });
    assert.equal(campaignAdminActions({ status: CampaignStatus.PUBLISHED, endsAt: later }).rulesLocked, true);
    assert.equal(campaignAdminActions({ status: CampaignStatus.PUBLISHED, endsAt: later }).pause, true);
    assert.equal(campaignAdminActions({ status: CampaignStatus.PAUSED, endsAt: later }).publish, true);
    assert.equal(campaignAdminActions({ status: CampaignStatus.PAUSED, endsAt: past }).publish, false);
    assert.deepEqual(campaignAdminActions({ status: CampaignStatus.ARCHIVED, endsAt: later }), { publish: false, pause: false, archive: false, edit: false, rulesLocked: true });
  });

  test("ads", () => {
    assert.deepEqual(adAdminActions({ status: AdStatus.DRAFT }), { activate: true, pause: false, archive: true, edit: true });
    assert.deepEqual(adAdminActions({ status: AdStatus.ACTIVE }), { activate: false, pause: true, archive: true, edit: true });
    assert.deepEqual(adAdminActions({ status: AdStatus.ARCHIVED }), { activate: false, pause: false, archive: false, edit: false });
  });
});

describe("requests", () => {
  test("conflicts are recognised only for 409 revision/concurrency errors", () => {
    assert.equal(isMarketingConflict({ response: { status: 409, data: { message: "revision_conflict" } } }), true);
    assert.equal(isMarketingConflict({ response: { status: 409, data: { message: "concurrent_modification" } } }), true);
    assert.equal(isMarketingConflict({ response: { status: 409, data: { message: "offer_not_pending" } } }), false);
    assert.equal(isMarketingConflict(new Error("x")), false);
  });

  test("decisions carry the reviewed revision and the note; status filters are comma-joined", async () => {
    const { http, sent } = fakeHttp(() => ({ items: [], total: 0 }));
    const api = createMarketingAdminApi(http);
    await api.offerDecision("o-1", "reject", 7, "Blurry photos");
    await api.offerDecision("o-1", "approve", 8);
    await api.listOffers({ status: [OfferStatus.PENDING_REVIEW, OfferStatus.PAUSED] });
    assert.deepEqual(sent[0], { method: "POST", url: "/marketing/admin/marketing/offers/o-1/reject", body: { expectedRevision: 7, note: "Blurry photos" } });
    assert.deepEqual(sent[1].body, { expectedRevision: 8 });
    assert.equal((sent[2].params as { status: string }).status, "PENDING_REVIEW,PAUSED");
  });

  test("an invalid homepage layout becomes MarketingHomeLayoutError with the server's issues", async () => {
    const issues = [{ index: 2, field: "title", code: "title_required" }];
    const { http } = fakeHttp(() => Object.assign(new Error("http"), { response: { status: 400, data: { message: "invalid_home_layout", data: { issues } } } }));
    const api = createMarketingAdminApi(http);
    await assert.rejects(api.saveHomeDraft([], 0), (e: unknown) => e instanceof MarketingHomeLayoutError && e.issues.length === 1 && e.issues[0].code === "title_required");
    // Other failures pass through unchanged
    const other = fakeHttp(() => Object.assign(new Error("down"), { response: { status: 503, data: { message: "dependency_unavailable" } } }));
    await assert.rejects(createMarketingAdminApi(other.http).saveHomeDraft([], 0), (e: unknown) => !(e instanceof MarketingHomeLayoutError));
  });
});
