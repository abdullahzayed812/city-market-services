import { CampaignOfferKind, OfferDiscountType, OfferDisplayStatus, OfferPauseReason, OfferStatus } from "../../enums/marketing.enum.js";
import type { MemAdminHttp } from "../app-experience/admin-client.js";
import type { MarketingCampaign, MarketingImageUpload, MarketingOffer, MarketingPage } from "./admin-client.js";
import { MARKETING_LIMITS, computeOfferLine, maxOfferWindowMs } from "./offer-pricing.js";
import { MULTIPART } from "./admin-client.js";

// Merchant client of the marketing platform (open campaigns, own offers), shared by the vendor
// web dashboard and the vendor mobile app. marketing-service enforces every rule; the helpers
// here only mirror them so the forms can explain a problem before the round trip.

const M = "/marketing/merchant";

/** A campaign as a store sees it: why it may not submit now (null = it may). */
export type MerchantCampaign = Omit<MarketingCampaign, "eligibleVendorIds"> & {
  submissionBlock: "campaign_not_open" | "campaign_ended" | "participation_deadline_passed" | "vendor_not_eligible" | null;
};

export interface MerchantOffer extends MarketingOffer {
  /** Decisions and notes (who reviewed is not shown to the store). */
  history: Array<{ action: string; status: string; revision: number; note: string | null; actorRole: string; createdAt: string }>;
}

export interface MerchantOfferLineInput {
  vendorProductId: string;
  discountType: OfferDiscountType;
  /** PERCENTAGE: percent off; FIXED_PRICE: the promotional price (per unit, or per kg). */
  value: number;
}

/** What the offer form sends (instants as ISO-8601 with a zone). */
export interface MerchantOfferInput {
  campaignId: string;
  startsAt: string;
  endsAt: string;
  titleAr: string | null;
  titleEn: string | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  imageKey: string | null;
  items: MerchantOfferLineInput[];
}

const data = (r: { data: any }, what: string) => {
  const body = r?.data;
  if (!body || typeof body !== "object" || body.success !== true || body.data === undefined) throw new Error(`unexpected_response:${what}`);
  return body.data;
};

export const createMarketingMerchantApi = (http: MemAdminHttp) => ({
  listCampaigns: async (): Promise<MerchantCampaign[]> => data(await http.get(`${M}/campaigns`), "campaigns"),
  getCampaign: async (id: string): Promise<MerchantCampaign> => data(await http.get(`${M}/campaigns/${id}`), "campaign"),

  listOffers: async (q: { status?: OfferStatus[]; campaignId?: string; limit?: number; offset?: number } = {}): Promise<MarketingPage<MarketingOffer>> =>
    data(await http.get(`${M}/offers`, { params: { ...q, status: q.status?.length ? q.status.join(",") : undefined } }), "offers"),
  getOffer: async (id: string): Promise<MerchantOffer> => data(await http.get(`${M}/offers/${id}`), "offer"),
  /** Lines priced by the server from today's prices and checked against the campaign, nothing saved. */
  previewOffer: async (input: MerchantOfferInput): Promise<{ items: MarketingOffer["items"] }> => data(await http.post(`${M}/offers/preview`, input), "preview"),
  /** submit: send it for review right away (otherwise saved as a draft). */
  createOffer: async (input: MerchantOfferInput, submit: boolean): Promise<MerchantOffer> => data(await http.post(`${M}/offers`, { ...input, submit }), "offer"),
  /** Any change returns the offer to DRAFT (an approved offer stops until approved again). */
  updateOffer: async (id: string, input: MerchantOfferInput, expectedRevision: number, submit: boolean): Promise<MerchantOffer> =>
    data(await http.put(`${M}/offers/${id}`, { ...input, expectedRevision, submit }), "offer"),
  offerAction: async (id: string, action: "submit" | "withdraw" | "pause" | "resume", expectedRevision: number): Promise<MerchantOffer> =>
    data(await http.post(`${M}/offers/${id}/${action}`, { expectedRevision }), "offer"),

  /** Offer image (R2, private until the offer is approved), normalized by media-service. */
  uploadOfferImage: async (file: unknown): Promise<MarketingImageUpload> => {
    const form = new FormData();
    form.append("file", file as Blob);
    return data(await http.post(`/media/offer-images`, form, MULTIPART), "upload");
  },
});

export type MarketingMerchantApi = ReturnType<typeof createMarketingMerchantApi>;

export const MarketingMerchantQueryKeys = { root: "memMerchantMarketing" } as const;

const EDITABLE: OfferStatus[] = [OfferStatus.DRAFT, OfferStatus.REJECTED, OfferStatus.PENDING_REVIEW, OfferStatus.APPROVED, OfferStatus.PAUSED];

/** What the store may do with its offer now (the same rules as marketing-service). */
export const offerMerchantActions = (o: Pick<MarketingOffer, "status" | "pauseReason" | "displayStatus">) => {
  const expired = o.displayStatus === OfferDisplayStatus.EXPIRED;
  return {
    edit: EDITABLE.includes(o.status) && !expired,
    submit: o.status === OfferStatus.DRAFT && !expired,
    withdraw: o.status !== OfferStatus.WITHDRAWN,
    pause: o.status === OfferStatus.APPROVED && !expired,
    resume: o.status === OfferStatus.PAUSED && o.pauseReason === OfferPauseReason.VENDOR && !expired,
    /** Paused because the product's price changed: edit (re-priced from today's price) and resubmit. */
    needsResubmit: o.status === OfferStatus.PAUSED && o.pauseReason === OfferPauseReason.PRICE_CHANGED,
  };
};

export type OfferLinePreview =
  | { ok: true; salePrice: number; discountPct: number }
  | { ok: false; error: "offer_discount_below_min" | "offer_discount_above_max" | "offer_reference_price_invalid" | "offer_discount_value_invalid" | "offer_sale_price_not_below_reference" | "offer_sale_price_too_low" };

/** One line priced from the product's current price within the campaign's discount bounds. */
export const previewOfferLine = (
  referencePrice: number,
  line: Pick<MerchantOfferLineInput, "discountType" | "value">,
  campaign: Pick<MarketingCampaign, "minDiscountPct" | "maxDiscountPct">,
): OfferLinePreview => {
  const priced = computeOfferLine({ referencePrice, discountType: line.discountType, value: line.value });
  if ("error" in priced) return { ok: false, error: priced.error };
  if (priced.discountPct > Math.min(campaign.maxDiscountPct, MARKETING_LIMITS.maxDiscountPct) + 1e-9) return { ok: false, error: "offer_discount_above_max" };
  if (priced.discountPct + 1e-9 < campaign.minDiscountPct) return { ok: false, error: "offer_discount_below_min" };
  return { ok: true, ...priced };
};

/** Why the window is not allowed in this campaign (null = it is). */
export const offerWindowProblem = (
  startsAt: number,
  endsAt: number,
  campaign: Pick<MarketingCampaign, "startsAt" | "endsAt" | "offerKind">,
  now = Date.now(),
): "window_end_before_start" | "offer_window_outside_campaign" | "offer_too_long" | "flash_offer_too_long" | "offer_window_in_past" | null => {
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) return "window_end_before_start";
  if (startsAt < Date.parse(campaign.startsAt) || endsAt > Date.parse(campaign.endsAt)) return "offer_window_outside_campaign";
  if (endsAt - startsAt > maxOfferWindowMs(campaign.offerKind)) return campaign.offerKind === CampaignOfferKind.FLASH ? "flash_offer_too_long" : "offer_too_long";
  if (endsAt <= now) return "offer_window_in_past";
  return null;
};
