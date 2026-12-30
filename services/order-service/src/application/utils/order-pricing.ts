import { createHash } from "crypto";
import { MeasurementType, PricingStrategyFactory, roundMoney } from "@city-market/shared";
import type { OfferLine } from "../../infrastructure/http/marketing-offers-client";

// Line pricing with approved offers (MEM Phase 2, D-P1/D-P3). Merchant-funded: the line is
// priced at the sale price, so the vendor subtotal (and with it commission, settlement and the
// cash the courier collects) is the net amount. The regular price is kept for display.

const cents = (n: number) => Math.round(Number(n) * 100);

/**
 * The offer line that applies to a product now, or null. It must be the same store's product,
 * still in its window, and the product's current price must equal the price the offer was
 * approved against (otherwise the offer is not applied: D-P3, the merchant is asked to resubmit).
 */
export const applicableOffer = (
  product: { id: string; vendorId: string; price: number },
  line: OfferLine | undefined,
  now: number,
): OfferLine | null => {
  if (!line || line.vendorProductId !== product.id || line.vendorId !== product.vendorId) return null;
  if (cents(line.referencePrice) !== cents(product.price)) return null;
  if (!(Date.parse(line.endsAt) > now)) return null;
  if (!(line.salePrice > 0) || cents(line.salePrice) >= cents(product.price)) return null;
  return line;
};

export interface PricedLine {
  unitPrice: number;
  originalUnitPrice: number | null;
  offerId: string | null;
  offerRevision: number | null;
  totalPrice: number;
  /** What the offer saves on this line (0 without an offer). */
  discount: number;
}

/** One order line: amount is a quantity (UNIT) or grams (WEIGHT); totals rounded to the cent. */
export const priceLine = (product: { price: number; measurementType: MeasurementType }, amount: number, offer: OfferLine | null): PricedLine => {
  const strategy = PricingStrategyFactory.getStrategy(product.measurementType);
  const regular = roundMoney(strategy.calculateTotal(Number(product.price), amount));
  if (!offer) return { unitPrice: Number(product.price), originalUnitPrice: null, offerId: null, offerRevision: null, totalPrice: regular, discount: 0 };
  const totalPrice = roundMoney(strategy.calculateTotal(Number(offer.salePrice), amount));
  return {
    unitPrice: Number(offer.salePrice),
    originalUnitPrice: Number(product.price),
    offerId: offer.offerId,
    offerRevision: offer.offerRevision,
    totalPrice,
    discount: roundMoney(regular - totalPrice),
  };
};

/**
 * The offer saving of a stored line after proposals changed its amount: the regular price for
 * the current amount minus what the line costs now (0 for lines without an offer).
 */
export const storedLineDiscount = (item: {
  originalUnitPrice?: number | null;
  quantity?: number | null;
  requestedWeightGrams?: number | null;
  actualWeightGrams?: number | null;
  totalPrice: number;
}): number => {
  if (item.originalUnitPrice === null || item.originalUnitPrice === undefined) return 0;
  const isWeight = item.quantity === null || item.quantity === undefined;
  const amount = isWeight ? Number(item.actualWeightGrams || item.requestedWeightGrams || 0) : Number(item.quantity);
  const regular = roundMoney(PricingStrategyFactory.getStrategy(isWeight ? MeasurementType.WEIGHT : MeasurementType.UNIT).calculateTotal(Number(item.originalUnitPrice), amount));
  return Math.max(0, roundMoney(regular - Number(item.totalPrice)));
};

/**
 * Fingerprint of a priced order: every line's product, amount, unit price and offer, and the
 * delivery fee. The customer app sends it back with the order; a different fingerprint at
 * creation means the price changed since the customer saw it (409 prices_changed).
 */
export const quoteHash = (lines: { vendorProductId: string; amount: number; unitPrice: number; offerId: string | null }[], deliveryFee: number): string => {
  const canonical = lines
    .map((l) => [l.vendorProductId, l.amount, cents(l.unitPrice), l.offerId ?? ""].join(":"))
    .sort()
    .join("|");
  return createHash("sha256").update(`${canonical}#${cents(deliveryFee)}`).digest("hex").slice(0, 32);
};
