import { ValidationError } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { OfferService } from "../services/offer.service";

// catalog-service's VENDOR_PRODUCT_PRICE_CHANGED → pause the offers whose reference price no
// longer matches (D-P3). A malformed event is terminal (dead-lettered); a database failure is
// retried by the bus. order-service and the customer feed also compare prices, so a lost
// event can't apply a stale discount: it only leaves the offer looking approved until edited.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PriceChangedConsumer {
  constructor(private readonly offers: OfferService) {}

  handle = async (event: any): Promise<void> => {
    const p = event?.payload ?? {};
    const newPrice = Number(p.newPrice);
    if (typeof p.vendorProductId !== "string" || !UUID.test(p.vendorProductId) || !Number.isFinite(newPrice) || newPrice <= 0) {
      throw new ValidationError("invalid_price_changed_event");
    }
    const paused = await this.offers.onProductPriceChanged(p.vendorProductId, newPrice);
    if (paused > 0) Logger.info("[marketing] price change handled", { vendorProductId: p.vendorProductId, paused });
  };
}
