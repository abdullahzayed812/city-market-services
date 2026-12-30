import { CampaignOfferKind, OfferDiscountType } from "../../enums/marketing.enum.js";

// Approved business rules (Phase 0 D-16, confirmed for the marketing platform). Every check of
// these numbers (marketing-service validation, order-service, both admin and vendor clients)
// reads them from here.
export const MARKETING_LIMITS = {
  /** Highest discount any offer may give, in percent of the reference price. */
  maxDiscountPct: 50,
  /** Lowest discount worth showing as an offer, in percent. */
  minDiscountPct: 1,
  /** Longest STANDARD offer window. */
  standardOfferMaxMs: 30 * 24 * 60 * 60 * 1000,
  /** Longest FLASH offer window. */
  flashOfferMaxMs: 24 * 60 * 60 * 1000,
  /** Most products in one offer. */
  maxItemsPerOffer: 50,
} as const;

/** Rounds a money amount to 2 decimals (half away from zero), avoiding float drift. */
export const roundMoney = (value: number): number => {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100 + Number.EPSILON * 100)) / 100;
};

export interface OfferLineInput {
  referencePrice: number;
  discountType: OfferDiscountType;
  /** PERCENTAGE: percent off (e.g. 15). FIXED_PRICE: the promotional unit price. */
  value: number;
}

export interface OfferLinePrice {
  /** Promotional price per unit (UNIT) or per kg (WEIGHT), same basis as the reference price. */
  salePrice: number;
  /** Effective discount in percent of the reference price, 2 decimals. */
  discountPct: number;
}

export type OfferLineError =
  | "offer_reference_price_invalid"
  | "offer_discount_value_invalid"
  | "offer_sale_price_not_below_reference"
  | "offer_sale_price_too_low";

/**
 * The promotional price of one product line. Pure; the ONLY place the sale price is derived,
 * used by marketing-service (validation, display) and order-service (order pricing) alike.
 * Returns an error code instead of throwing so each caller maps it to its own error type.
 */
export function computeOfferLine(input: OfferLineInput): OfferLinePrice | { error: OfferLineError } {
  const ref = Number(input.referencePrice);
  const value = Number(input.value);
  if (!Number.isFinite(ref) || ref <= 0) return { error: "offer_reference_price_invalid" };
  if (!Number.isFinite(value) || value <= 0) return { error: "offer_discount_value_invalid" };
  let salePrice: number;
  if (input.discountType === OfferDiscountType.PERCENTAGE) {
    if (value >= 100) return { error: "offer_discount_value_invalid" };
    salePrice = roundMoney(ref * (1 - value / 100));
  } else if (input.discountType === OfferDiscountType.FIXED_PRICE) {
    salePrice = roundMoney(value);
  } else {
    return { error: "offer_discount_value_invalid" };
  }
  if (salePrice < 0.01) return { error: "offer_sale_price_too_low" };
  if (salePrice >= ref) return { error: "offer_sale_price_not_below_reference" };
  const discountPct = roundMoney(((ref - salePrice) / ref) * 100);
  return { salePrice, discountPct };
}

/** Longest allowed window of an offer of this kind (ms). */
export const maxOfferWindowMs = (kind: CampaignOfferKind): number =>
  kind === CampaignOfferKind.FLASH ? MARKETING_LIMITS.flashOfferMaxMs : MARKETING_LIMITS.standardOfferMaxMs;
