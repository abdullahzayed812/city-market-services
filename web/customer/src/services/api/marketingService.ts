import { createMarketingCustomerApi, createMarketingEventTracker, type FeedOffer, type MemAdminHttp } from '@city-market/shared';
import apiClient from './apiClient';

// Marketing platform, customer side: the homepage feed, offers, campaigns and analytics, with
// the shared customer client on this app's authenticated axios instance.
export const marketingApi = createMarketingCustomerApi(apiClient as unknown as MemAdminHttp);

// Impressions / clicks, batched and sent in the background (also when the tab is hidden)
export const marketingTracker = createMarketingEventTracker({ send: (events) => marketingApi.events(events) });
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void marketingTracker.flush();
  });
}

// Offer badges for products shown outside the feed (store pages, search, product page): the
// ids asked for in one tick go in one lookup (at most 100 per request).
let pending = new Map<string, Array<(offer: FeedOffer | null) => void>>();
let scheduled = false;
const run = async () => {
  scheduled = false;
  const batch = pending;
  pending = new Map();
  const ids = [...batch.keys()];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    let found = new Map<string, FeedOffer>();
    try {
      const badges = await marketingApi.lookup(chunk);
      found = new Map(badges.map((b) => [b.vendorProductId, { offerId: b.offerId, campaignId: b.campaignId, salePrice: b.salePrice, discountPct: b.discountPct, endsAt: b.endsAt }]));
    } catch {
      // no badges: products show their regular price (the order is priced by the server anyway)
    }
    for (const id of chunk) for (const resolve of batch.get(id) ?? []) resolve(found.get(id) ?? null);
  }
};
export const lookupOffer = (productId: string) =>
  new Promise<FeedOffer | null>((resolve) => {
    pending.set(productId, [...(pending.get(productId) ?? []), resolve]);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => void run());
    }
  });
