import { NextFunction, Response } from "express";
import { AdStatus, APP_EXPERIENCE_HEADERS, ApiResponse, AppError, CampaignStatus, ForbiddenError, OfferStatus, parseClientPlatform, validateHomeSections, VendorApprovalStatus } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { AdService } from "../../application/services/ad.service";
import { CampaignService } from "../../application/services/campaign.service";
import { FeedAudience, HomeFeedService } from "../../application/services/home-feed.service";
import { HomeLayoutService } from "../../application/services/home-layout.service";
import { MarketingStatsService } from "../../application/services/marketing-stats.service";
import { MerchantContext, OfferService } from "../../application/services/offer.service";
import {
  adInput,
  asBody,
  campaignFields,
  dateParam,
  enumValue,
  expectedRevision,
  listParams,
  note,
  offerInput,
  placementPatch,
  statEvents,
  uuidParam,
} from "../../application/validation/marketing.validation";
import { VendorPort } from "../../infrastructure/http/service-clients";
import { auditContext } from "./app-experience-admin.controller";
import { findPlacement } from "@city-market/shared";

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<unknown>;
const wrap = (h: Handler) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "no-store");
  h(req, res).catch(next);
};
const ok = (res: Response, data: unknown, message?: string) => res.json(ApiResponse.success(data, message));

const statusesParam = (v: unknown): OfferStatus[] | undefined => {
  if (v === undefined || v === "") return undefined;
  const list = String(v).split(",");
  const all = Object.values(OfferStatus) as string[];
  if (list.length > all.length || !list.every((s) => all.includes(s))) throw new AppError(400, "invalid_status");
  return list as OfferStatus[];
};

const optionalUuid = (v: unknown, code: string) => (v === undefined || v === "" ? undefined : uuidParam(v, code));

const coordinate = (v: unknown, min: number, max: number): number | null => {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

const audienceOf = (req: AuthenticatedRequest): FeedAudience => {
  const lat = coordinate(req.query.lat, -90, 90);
  const lng = coordinate(req.query.lng, -180, 180);
  // The headers every customer client sends (X-Platform / X-App-Version); x-app-platform and the
  // query parameters are kept for callers that already use them (admin preview, tests)
  const version = req.get(APP_EXPERIENCE_HEADERS.APP_VERSION) ?? (typeof req.query.version === "string" ? req.query.version : null);
  return {
    platform: parseClientPlatform(req.get(APP_EXPERIENCE_HEADERS.PLATFORM) ?? req.get("x-app-platform") ?? req.query.platform),
    version: version && version.length <= 32 ? version : null,
    // Both or neither
    lat: lat !== null && lng !== null ? lat : null,
    lng: lat !== null && lng !== null ? lng : null,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// /admin/marketing/* (guards and permissions in route-categories.ts)

export class MarketingAdminController {
  constructor(
    private readonly s: { campaigns: CampaignService; ads: AdService; offers: OfferService; layout: HomeLayoutService; feed: HomeFeedService; stats: MarketingStatsService },
  ) {}

  // campaigns
  listCampaigns = wrap(async (req, res) => {
    const status = enumValue(req.query.status, Object.values(CampaignStatus), "invalid_status");
    ok(res, await this.s.campaigns.list({ status, ...listParams(req.query) }));
  });
  getCampaign = wrap(async (req, res) => ok(res, await this.s.campaigns.get(uuidParam(req.params.id))));
  createCampaign = wrap(async (req, res) => {
    res.status(201);
    ok(res, await this.s.campaigns.create(campaignFields(req.body), auditContext(req, res)), "campaign_created");
  });
  updateCampaign = wrap(async (req, res) =>
    ok(res, await this.s.campaigns.update(uuidParam(req.params.id), campaignFields(req.body), expectedRevision(asBody(req.body)), auditContext(req, res)), "campaign_updated"),
  );
  publishCampaign = wrap(async (req, res) => ok(res, await this.s.campaigns.publish(uuidParam(req.params.id), expectedRevision(asBody(req.body)), auditContext(req, res)), "campaign_published"));
  pauseCampaign = wrap(async (req, res) => ok(res, await this.s.campaigns.pause(uuidParam(req.params.id), expectedRevision(asBody(req.body)), auditContext(req, res)), "campaign_paused"));
  archiveCampaign = wrap(async (req, res) => ok(res, await this.s.campaigns.archive(uuidParam(req.params.id), expectedRevision(asBody(req.body)), auditContext(req, res)), "campaign_archived"));

  // placements and ads
  listPlacements = wrap(async (_req, res) => ok(res, await this.s.ads.listPlacements()));
  updatePlacement = wrap(async (req, res) => {
    const def = findPlacement(req.params.key);
    if (!def) throw new AppError(404, "placement_not_found");
    ok(res, await this.s.ads.updatePlacement(def.key, placementPatch(req.body, def.maxItemsLimit), auditContext(req, res)), "placement_updated");
  });
  listAds = wrap(async (req, res) => {
    const status = enumValue(req.query.status, Object.values(AdStatus), "invalid_status");
    const placementKey = req.query.placementKey === undefined ? undefined : findPlacement(req.query.placementKey)?.key;
    if (req.query.placementKey !== undefined && !placementKey) throw new AppError(400, "unknown_placement");
    ok(res, await this.s.ads.list({ status, placementKey, campaignId: optionalUuid(req.query.campaignId, "invalid_campaign_id"), ...listParams(req.query) }));
  });
  getAd = wrap(async (req, res) => ok(res, await this.s.ads.get(uuidParam(req.params.id))));
  createAd = wrap(async (req, res) => {
    res.status(201);
    ok(res, await this.s.ads.create(adInput(req.body), auditContext(req, res)), "ad_created");
  });
  updateAd = wrap(async (req, res) => ok(res, await this.s.ads.update(uuidParam(req.params.id), adInput(req.body), expectedRevision(asBody(req.body)), auditContext(req, res)), "ad_updated"));
  setAdStatus = wrap(async (req, res) => {
    const b = asBody(req.body);
    const status = enumValue(b.status, [AdStatus.ACTIVE, AdStatus.PAUSED, AdStatus.ARCHIVED], "invalid_status");
    if (!status) throw new AppError(400, "status_required");
    ok(res, await this.s.ads.setStatus(uuidParam(req.params.id), status, expectedRevision(b), auditContext(req, res)), "ad_status_changed");
  });

  // offers (review)
  listOffers = wrap(async (req, res) =>
    ok(
      res,
      await this.s.offers.adminList({
        statuses: statusesParam(req.query.status),
        campaignId: optionalUuid(req.query.campaignId, "invalid_campaign_id"),
        vendorId: optionalUuid(req.query.vendorId, "invalid_vendor_id"),
        ...listParams(req.query),
      }),
    ),
  );
  getOffer = wrap(async (req, res) => ok(res, await this.s.offers.adminGet(uuidParam(req.params.id))));
  approveOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    ok(res, await this.s.offers.approve(uuidParam(req.params.id), expectedRevision(b), note(b, false), auditContext(req, res)), "offer_approved");
  });
  rejectOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    // A rejection always tells the merchant why
    ok(res, await this.s.offers.reject(uuidParam(req.params.id), expectedRevision(b), note(b, true) as string, auditContext(req, res)), "offer_rejected");
  });
  pauseOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    ok(res, await this.s.offers.adminPause(uuidParam(req.params.id), expectedRevision(b), note(b, false), auditContext(req, res)), "offer_paused");
  });
  resumeOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    ok(res, await this.s.offers.adminResume(uuidParam(req.params.id), expectedRevision(b), note(b, false), auditContext(req, res)), "offer_resumed");
  });

  // homepage layout
  getHomeDraft = wrap(async (_req, res) => ok(res, await this.s.layout.getDraft()));
  saveHomeDraft = wrap(async (req, res) => {
    const b = asBody(req.body);
    const { sections, issues } = validateHomeSections(b.sections);
    if (issues.length > 0) {
      // Paths and codes only, so the editor can mark every problem
      res.status(400).json({ ...ApiResponse.error("invalid_home_layout"), data: { issues } });
      return;
    }
    const expected = b.expectedRevision;
    if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) throw new AppError(400, "invalid_expected_revision");
    ok(res, await this.s.layout.saveDraft(sections, expected, auditContext(req, res)), "home_draft_saved");
  });
  publishHome = wrap(async (req, res) => {
    const b = asBody(req.body);
    ok(res, await this.s.layout.publish(expectedRevision(b), note(b, false), auditContext(req, res)), "home_published");
  });
  rollbackHome = wrap(async (req, res) => {
    const b = asBody(req.body);
    const version = Number(b.version);
    if (!Number.isInteger(version) || version < 1) throw new AppError(400, "invalid_version");
    ok(res, await this.s.layout.rollback(version, expectedRevision(b), note(b, false), auditContext(req, res)), "home_rolled_back");
  });
  homeVersions = wrap(async (_req, res) => ok(res, await this.s.layout.versions()));
  homeVersion = wrap(async (req, res) => {
    const v = Number(req.params.version);
    if (!Number.isInteger(v) || v < 1) throw new AppError(400, "invalid_version");
    ok(res, await this.s.layout.version(v));
  });
  /** Resolves the saved draft (or a posted section list) as a customer would see it. */
  previewHome = wrap(async (req, res) => {
    const b = asBody(req.body);
    let sections = (await this.s.layout.getDraft()).sections;
    if (b.sections !== undefined) {
      const parsed = validateHomeSections(b.sections);
      if (parsed.issues.length > 0) {
        res.status(400).json({ ...ApiResponse.error("invalid_home_layout"), data: { issues: parsed.issues } });
        return;
      }
      sections = parsed.sections;
    }
    ok(res, await this.s.feed.preview(sections, audienceOf(req)));
  });

  stats = wrap(async (req, res) => {
    const entityType = enumValue(req.query.entityType, ["AD", "OFFER", "CAMPAIGN"] as const, "invalid_entity_type");
    if (!entityType) throw new AppError(400, "entity_type_required");
    const ids = String(req.query.ids ?? "")
      .split(",")
      .filter(Boolean)
      .map((id) => uuidParam(id, "invalid_ids"));
    if (ids.length === 0 || ids.length > 200) throw new AppError(400, "invalid_ids");
    const to = req.query.to === undefined ? new Date().toISOString().slice(0, 10) : dateParam(req.query.to, "invalid_to");
    const from = req.query.from === undefined ? new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10) : dateParam(req.query.from, "invalid_from");
    if (from > to) throw new AppError(400, "invalid_range");
    ok(res, await this.s.stats.summary(entityType, ids, from, to));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// /merchant/* (VENDOR user tokens). The store is resolved from the merchant's own token by
// vendor-service on every request; ids in the body or query are never trusted for it.

export class MerchantMarketingController {
  constructor(private readonly s: { campaigns: CampaignService; offers: OfferService; vendors: VendorPort }) {}

  private async merchant(req: AuthenticatedRequest, forWrite: boolean): Promise<MerchantContext> {
    const vendor = await this.s.vendors.ownVendor(req.headers.authorization as string);
    if (!vendor || vendor.userId !== req.user!.userId) throw new ForbiddenError("vendor_profile_required");
    if (forWrite && (vendor.approvalStatus !== VendorApprovalStatus.APPROVED || !vendor.isActive || vendor.status === "SUSPENDED")) {
      throw new ForbiddenError("vendor_not_active");
    }
    return { userId: req.user!.userId, vendor };
  }

  campaigns = wrap(async (req, res) => ok(res, await this.s.campaigns.openForVendor((await this.merchant(req, false)).vendor)));
  campaign = wrap(async (req, res) => ok(res, await this.s.campaigns.getForVendor((await this.merchant(req, false)).vendor, uuidParam(req.params.id))));

  listOffers = wrap(async (req, res) =>
    ok(
      res,
      await this.s.offers.listForMerchant(await this.merchant(req, false), {
        campaignId: optionalUuid(req.query.campaignId, "invalid_campaign_id"),
        statuses: statusesParam(req.query.status),
        ...listParams(req.query),
      }),
    ),
  );
  getOffer = wrap(async (req, res) => ok(res, await this.s.offers.getForMerchant(await this.merchant(req, false), uuidParam(req.params.id))));
  previewOffer = wrap(async (req, res) => ok(res, await this.s.offers.preview(await this.merchant(req, true), offerInput(req.body))));
  createOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    const m = await this.merchant(req, true);
    res.status(201);
    ok(res, await this.s.offers.create(m, offerInput(b), { submit: b.submit === true }), b.submit === true ? "offer_submitted" : "offer_saved");
  });
  updateOffer = wrap(async (req, res) => {
    const b = asBody(req.body);
    const m = await this.merchant(req, true);
    ok(res, await this.s.offers.update(m, uuidParam(req.params.id), offerInput(b), expectedRevision(b), { submit: b.submit === true }), b.submit === true ? "offer_submitted" : "offer_saved");
  });
  submitOffer = wrap(async (req, res) => ok(res, await this.s.offers.submit(await this.merchant(req, true), uuidParam(req.params.id), expectedRevision(asBody(req.body))), "offer_submitted"));
  withdrawOffer = wrap(async (req, res) =>
    // Withdrawing is always allowed, also for a store that was suspended meanwhile
    ok(res, await this.s.offers.withdraw(await this.merchant(req, false), uuidParam(req.params.id), expectedRevision(asBody(req.body))), "offer_withdrawn"),
  );
  pauseOffer = wrap(async (req, res) => ok(res, await this.s.offers.pause(await this.merchant(req, false), uuidParam(req.params.id), expectedRevision(asBody(req.body))), "offer_paused"));
  resumeOffer = wrap(async (req, res) => ok(res, await this.s.offers.resume(await this.merchant(req, true), uuidParam(req.params.id), expectedRevision(asBody(req.body))), "offer_resumed"));
}

// ─────────────────────────────────────────────────────────────────────────────
// /customer/* (CUSTOMER or ADMIN user tokens; customer web requires login, D-P16)

export class CustomerMarketingController {
  constructor(private readonly s: { feed: HomeFeedService; ads: AdService; stats: MarketingStatsService }) {}

  home = wrap(async (req, res) => ok(res, await this.s.feed.home(audienceOf(req))));
  placement = wrap(async (req, res) => {
    const def = findPlacement(req.params.key);
    if (!def || def.app !== "CUSTOMER") throw new AppError(404, "placement_not_found");
    ok(res, await this.s.ads.servable(def.key));
  });
  offers = wrap(async (req, res) => {
    const limit = req.query.limit === undefined ? 30 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AppError(400, "invalid_limit");
    ok(res, await this.s.feed.activeOffers(optionalUuid(req.query.campaignId, "invalid_campaign_id") ?? null, limit));
  });
  campaign = wrap(async (req, res) => ok(res, await this.s.feed.customerCampaign(uuidParam(req.params.id))));
  lookup = wrap(async (req, res) => {
    const b = asBody(req.body);
    if (!Array.isArray(b.productIds) || b.productIds.length === 0 || b.productIds.length > 100) throw new AppError(400, "invalid_product_ids");
    ok(res, await this.s.feed.lookup(b.productIds.map((id) => uuidParam(id, "invalid_product_ids"))));
  });
  events = wrap(async (req, res) => {
    const accepted = await this.s.stats.record(statEvents(req.body));
    res.status(202);
    ok(res, { accepted });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// /internal/offers/* (service scope "order" only)

export class InternalOffersController {
  constructor(private readonly offers: OfferService) {}

  /**
   * The servable offer line of each product (or none). Data only: order-service checks the
   * reference price against the current product price and computes the order itself.
   */
  effective = wrap(async (req, res) => {
    const b = asBody(req.body);
    if (!Array.isArray(b.vendorProductIds) || b.vendorProductIds.length === 0 || b.vendorProductIds.length > 200) throw new AppError(400, "invalid_vendor_product_ids");
    const ids = b.vendorProductIds.map((id) => uuidParam(id, "invalid_vendor_product_ids"));
    const lines = await this.offers.effectiveLines(ids);
    ok(res, {
      items: lines.map((l) => ({
        vendorProductId: l.vendorProductId,
        offerId: l.offerId,
        offerRevision: l.offerRevision,
        campaignId: l.campaignId,
        vendorId: l.vendorId,
        discountType: l.discountType,
        discountValue: l.discountValue,
        referencePrice: l.referencePrice,
        salePrice: l.salePrice,
        discountPct: l.discountPct,
        endsAt: new Date(l.endsAt).toISOString(),
      })),
    });
  });
}
