import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeOfferLine, MARKETING_LIMITS, maxOfferWindowMs, roundMoney } from "../offer-pricing.js";
import { isOfferServable, offerDisplayStatus, scheduleDisplayStatus } from "../status.js";
import { checkMarketingImage, findPlacement, MarketingImagePurpose } from "../placements.js";
import { isHomeSectionVisible, validateHomeSections } from "../home-layout.js";
import {
  CampaignOfferKind,
  CampaignStatus,
  HomeSectionStyle,
  HomeSectionType,
  MarketingApp,
  OfferDiscountType,
  OfferDisplayStatus,
  OfferStatus,
  ScheduleDisplayStatus,
} from "../../../enums/marketing.enum.js";
import { ClientPlatform } from "../../../enums/app-experience.enum.js";

const H = 3_600_000;

describe("computeOfferLine", () => {
  test("percentage: rounds the sale price to 2 decimals and reports the discount", () => {
    assert.deepEqual(computeOfferLine({ referencePrice: 19.99, discountType: OfferDiscountType.PERCENTAGE, value: 15 }), {
      salePrice: 16.99,
      discountPct: 15.01,
    });
    assert.deepEqual(computeOfferLine({ referencePrice: 100, discountType: OfferDiscountType.PERCENTAGE, value: 50 }), { salePrice: 50, discountPct: 50 });
  });

  test("fixed price: the given price, discount derived", () => {
    assert.deepEqual(computeOfferLine({ referencePrice: 40, discountType: OfferDiscountType.FIXED_PRICE, value: 30 }), { salePrice: 30, discountPct: 25 });
  });

  test("refuses prices not below the reference, zero, and bad input", () => {
    assert.deepEqual(computeOfferLine({ referencePrice: 40, discountType: OfferDiscountType.FIXED_PRICE, value: 40 }), {
      error: "offer_sale_price_not_below_reference",
    });
    // 0.02 × 0.9 rounds back to 0.02: no real discount
    assert.deepEqual(computeOfferLine({ referencePrice: 0.02, discountType: OfferDiscountType.PERCENTAGE, value: 10 }), {
      error: "offer_sale_price_not_below_reference",
    });
    assert.deepEqual(computeOfferLine({ referencePrice: 0.01, discountType: OfferDiscountType.PERCENTAGE, value: 60 }), { error: "offer_sale_price_too_low" });
    assert.deepEqual(computeOfferLine({ referencePrice: 0, discountType: OfferDiscountType.PERCENTAGE, value: 10 }), { error: "offer_reference_price_invalid" });
    assert.deepEqual(computeOfferLine({ referencePrice: 10, discountType: OfferDiscountType.PERCENTAGE, value: 100 }), { error: "offer_discount_value_invalid" });
    assert.deepEqual(computeOfferLine({ referencePrice: 10, discountType: OfferDiscountType.PERCENTAGE, value: -5 }), { error: "offer_discount_value_invalid" });
    assert.deepEqual(computeOfferLine({ referencePrice: 10, discountType: "X" as any, value: 5 }), { error: "offer_discount_value_invalid" });
  });

  test("roundMoney is stable on float edges", () => {
    assert.equal(roundMoney(1.005), 1.01);
    assert.equal(roundMoney(2.675), 2.68);
    assert.equal(roundMoney(-1.005), -1.01);
  });

  test("limits: 50 %, 30 days standard, 24 hours flash", () => {
    assert.equal(MARKETING_LIMITS.maxDiscountPct, 50);
    assert.equal(maxOfferWindowMs(CampaignOfferKind.STANDARD), 30 * 24 * H);
    assert.equal(maxOfferWindowMs(CampaignOfferKind.FLASH), 24 * H);
  });
});

describe("offer and schedule states", () => {
  const campaign = { status: CampaignStatus.PUBLISHED, startsAt: 0, endsAt: 100 * H };
  const approved = { status: OfferStatus.APPROVED, startsAt: 10 * H, endsAt: 20 * H };

  test("approved offers are scheduled, active, then expired", () => {
    assert.equal(offerDisplayStatus(approved, campaign, 5 * H), OfferDisplayStatus.SCHEDULED);
    assert.equal(offerDisplayStatus(approved, campaign, 10 * H), OfferDisplayStatus.ACTIVE);
    assert.equal(offerDisplayStatus(approved, campaign, 20 * H), OfferDisplayStatus.EXPIRED);
  });

  test("a campaign that ended or was archived expires its offers", () => {
    assert.equal(offerDisplayStatus(approved, { ...campaign, endsAt: 15 * H }, 15 * H), OfferDisplayStatus.EXPIRED);
    assert.equal(offerDisplayStatus(approved, { ...campaign, status: CampaignStatus.ARCHIVED }, 12 * H), OfferDisplayStatus.EXPIRED);
    assert.equal(offerDisplayStatus({ ...approved, status: OfferStatus.PENDING_REVIEW }, campaign, 25 * H), OfferDisplayStatus.EXPIRED);
  });

  test("servable only when approved, in window, and the campaign is published and running", () => {
    assert.equal(isOfferServable(approved, campaign, 12 * H), true);
    assert.equal(isOfferServable(approved, campaign, 9 * H), false);
    assert.equal(isOfferServable(approved, { ...campaign, status: CampaignStatus.PAUSED }, 12 * H), false);
    assert.equal(isOfferServable({ ...approved, status: OfferStatus.PAUSED }, campaign, 12 * H), false);
    assert.equal(isOfferServable(approved, { ...campaign, startsAt: 13 * H }, 12 * H), false);
  });

  test("schedule display status", () => {
    const w = { startsAt: 10, endsAt: 20 };
    assert.equal(scheduleDisplayStatus("DRAFT", w, 15), ScheduleDisplayStatus.DRAFT);
    assert.equal(scheduleDisplayStatus("ACTIVE", w, 5), ScheduleDisplayStatus.SCHEDULED);
    assert.equal(scheduleDisplayStatus("PUBLISHED", w, 15), ScheduleDisplayStatus.LIVE);
    assert.equal(scheduleDisplayStatus("PAUSED", w, 15), ScheduleDisplayStatus.PAUSED);
    assert.equal(scheduleDisplayStatus("PAUSED", w, 25), ScheduleDisplayStatus.ENDED);
    assert.equal(scheduleDisplayStatus("ACTIVE", { startsAt: 10, endsAt: null }, 1e15), ScheduleDisplayStatus.LIVE);
  });
});

describe("placements and image rules", () => {
  test("merchant ads are only allowed on Customer placements", () => {
    const vendor = findPlacement("VENDOR_DASHBOARD_BANNER")!;
    assert.equal(vendor.app, MarketingApp.VENDOR);
    assert.equal(vendor.allowMerchant, false);
    assert.equal(findPlacement("CUSTOMER_HOME_HERO")?.allowMerchant, true);
    assert.equal(findPlacement("NOPE"), undefined);
  });

  test("image size and aspect checks", () => {
    assert.equal(checkMarketingImage(MarketingImagePurpose.HERO_BANNER, 1600, 900), null);
    assert.equal(checkMarketingImage(MarketingImagePurpose.HERO_BANNER, 800, 450), "image_too_small");
    assert.equal(checkMarketingImage(MarketingImagePurpose.HERO_BANNER, 1600, 1600), "image_aspect_ratio_mismatch");
    assert.equal(checkMarketingImage(MarketingImagePurpose.STRIP_BANNER, 1500, 500), null);
  });
});

describe("home layout", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  test("accepts a full layout and normalizes it", () => {
    const { sections, issues } = validateHomeSections([
      { id: id(1), type: HomeSectionType.SEARCH },
      { id: id(2), type: HomeSectionType.BANNER_CAROUSEL, source: { placementKey: "CUSTOMER_HOME_HERO" }, limit: 5 },
      { id: id(3), type: HomeSectionType.STORES, title: { ar: "قريب منك", en: "Near you" }, style: HomeSectionStyle.CAROUSEL, source: { mode: "NEARBY", radiusKm: 5 } },
      { id: id(4), type: HomeSectionType.PRODUCTS, title: { ar: "الأكثر مبيعا", en: "Best sellers" }, source: { mode: "BEST_SELLING", days: 30 }, extra: 1 },
      { id: id(5), type: HomeSectionType.OFFERS, title: { ar: "عروض", en: "Offers" }, source: { mode: "ALL_ACTIVE" }, enabled: false },
    ]);
    assert.deepEqual(issues, []);
    assert.equal(sections.length, 5);
    assert.equal(sections[4].enabled, false);
    assert.equal((sections[3] as any).extra, undefined);
    assert.deepEqual(sections[2].source, { kind: "STORES", mode: "NEARBY", radiusKm: 5 });
  });

  test("reports every problem", () => {
    const { issues } = validateHomeSections([
      { id: id(1), type: HomeSectionType.SEARCH },
      { id: id(1), type: HomeSectionType.SEARCH },
      { id: "x", type: "WHAT" },
      { id: id(3), type: HomeSectionType.BANNER, source: { placementKey: "VENDOR_DASHBOARD_BANNER" } },
      { id: id(4), type: HomeSectionType.PRODUCTS, source: { mode: "BEST_SELLING", days: 0 }, limit: 99 },
    ]);
    const codes = issues.map((i) => `${i.index}:${i.code}`);
    assert.ok(codes.includes("1:duplicate_id"));
    assert.ok(codes.includes("1:section_type_only_once"));
    assert.ok(codes.includes("2:unknown_section_type"));
    assert.ok(codes.includes("3:unknown_placement"));
    assert.ok(codes.includes("4:title_required"));
    assert.ok(codes.includes("4:invalid_source"));
    assert.ok(codes.includes("4:invalid_limit"));
  });

  test("visibility: enabled, platform, version, window", () => {
    const base = validateHomeSections([{ id: id(1), type: HomeSectionType.SEARCH }]).sections[0];
    const at = { platform: ClientPlatform.ANDROID, version: "1.2.0", now: Date.parse("2027-01-10T00:00:00Z") };
    assert.equal(isHomeSectionVisible(base, at), true);
    assert.equal(isHomeSectionVisible({ ...base, enabled: false }, at), false);
    assert.equal(isHomeSectionVisible({ ...base, visibility: { platforms: [ClientPlatform.WEB] } }, at), false);
    assert.equal(isHomeSectionVisible({ ...base, visibility: { minVersion: { android: "1.3" } } }, at), false);
    assert.equal(isHomeSectionVisible({ ...base, visibility: { minVersion: { android: "1.3" } } }, { ...at, version: null }), true);
    assert.equal(isHomeSectionVisible({ ...base, visibility: { endsAt: "2027-01-01T00:00:00Z" } }, at), false);
    assert.equal(isHomeSectionVisible({ ...base, visibility: { startsAt: "2027-01-11T00:00:00Z" } }, at), false);
  });
});
