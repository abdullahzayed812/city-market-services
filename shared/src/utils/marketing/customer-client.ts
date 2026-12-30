import { AdDestinationType, CampaignOfferKind, HomeSectionType, MarketingEventType } from "../../enums/marketing.enum.js";
import type { MemAdminHttp } from "../app-experience/admin-client.js";
import type { HomeSection, LocalizedText } from "./home-layout.js";

// Customer client of the marketing platform (homepage feed, offers, campaigns, analytics),
// shared by the customer web app and the customer mobile app. marketing-service resolves the
// homepage; the clients only render what it returns. Prices shown here are for display: the
// order is always priced by order-service (POST /orders/quote, then the order).

const M = "/marketing/customer";

export interface FeedOffer {
  offerId: string;
  campaignId: string;
  salePrice: number;
  discountPct: number;
  endsAt: string;
}

export interface FeedProduct {
  id: string;
  vendorId: string;
  name: string;
  imageUrl: string | null;
  /** Regular price (per unit, or per kg for weight products). */
  price: number;
  isAvailable: boolean;
  measurementType: "UNIT" | "WEIGHT";
  weightUnit?: string | null;
  globalCategoryId: string | null;
  offer: FeedOffer | null;
  /** Offer sections only */
  shopName?: string;
  offerImageUrl?: string | null;
  offerTitle?: LocalizedText | null;
}

export interface FeedStore {
  id: string;
  shopName: string;
  storeImage: string | null;
  type: string | null;
  /** ShopStatus: OPEN / CLOSED */
  status: string;
  averageRating: number;
  totalRatings: number;
  address: string | null;
  distanceKm: number | null;
}

export interface FeedCategory {
  id: string;
  name: string;
  iconUrl: string | null;
  color: string | null;
}

export interface FeedAd {
  id: string;
  placementKey: string;
  source: string;
  vendorId: string | null;
  campaignId: string | null;
  title: LocalizedText | null;
  subtitle: LocalizedText | null;
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  destination: { type: AdDestinationType; ref: string | null };
  /** A store's paid ad: labelled as sponsored. */
  sponsored: boolean;
}

export interface FeedCampaign {
  id: string;
  title: { ar: string | null; en: string | null };
  description: { ar: string | null; en: string | null };
  terms?: { ar: string | null; en: string | null };
  bannerImageUrl: string | null;
  offerKind: CampaignOfferKind;
  startsAt?: string;
  endsAt: string;
  offers: FeedProduct[];
}

/** A section with its items, by type (LOCATION_HEADER / SEARCH have none). */
export type FeedSection = HomeSection & { items: unknown[] };

export interface CustomerHomeFeed {
  layoutVersion: number | null;
  sections: FeedSection[];
}

export interface OfferBadge {
  vendorProductId: string;
  offerId: string;
  campaignId: string;
  referencePrice: number;
  salePrice: number;
  discountPct: number;
  endsAt: string;
}

export interface MarketingEvent {
  type: MarketingEventType;
  entityType: "AD" | "OFFER" | "CAMPAIGN";
  entityId: string;
  placementKey?: string;
}

const data = (r: { data: any }, what: string) => {
  const body = r?.data;
  if (!body || typeof body !== "object" || body.success !== true || body.data === undefined) throw new Error(`unexpected_response:${what}`);
  return body.data;
};

export const createMarketingCustomerApi = (http: Pick<MemAdminHttp, "get" | "post">) => ({
  /** The published homepage, resolved; lat/lng give nearby stores. */
  home: async (q: { lat?: number | null; lng?: number | null } = {}): Promise<CustomerHomeFeed> =>
    data(await http.get(`${M}/home`, { params: q.lat != null && q.lng != null ? { lat: q.lat, lng: q.lng } : {} }), "home"),
  placement: async (key: string): Promise<FeedAd[]> => data(await http.get(`${M}/placements/${key}`), "placement"),
  offers: async (q: { campaignId?: string; limit?: number } = {}): Promise<{ items: FeedProduct[] }> => data(await http.get(`${M}/offers`, { params: q }), "offers"),
  campaign: async (id: string): Promise<FeedCampaign> => data(await http.get(`${M}/campaigns/${id}`), "campaign"),
  /** Live offers for products already on screen (store pages, search, cart); at most 100 ids. */
  lookup: async (productIds: string[]): Promise<OfferBadge[]> =>
    productIds.length === 0 ? [] : (data(await http.post(`${M}/offers/lookup`, { productIds: productIds.slice(0, 100) }), "lookup").items as OfferBadge[]),
  events: async (events: MarketingEvent[]): Promise<void> => {
    if (events.length > 0) await http.post(`${M}/events`, { events });
  },
});

export type MarketingCustomerApi = ReturnType<typeof createMarketingCustomerApi>;

export const MarketingCustomerQueryKeys = { root: "memCustomerMarketing" } as const;

/** The text in the UI language (Arabic or English), the other one as a fallback. */
export const localizedText = (text: { ar?: string | null; en?: string | null } | null | undefined, lang: string): string =>
  (lang.startsWith("ar") ? text?.ar || text?.en : text?.en || text?.ar) ?? "";

/** Where an ad leads, as an app route target (null: nowhere / not openable). */
export type AdTarget =
  | { kind: "campaign"; id: string }
  | { kind: "store"; id: string }
  | { kind: "product"; id: string }
  | { kind: "category"; id: string }
  | { kind: "url"; url: string };

export const adTarget = (ad: Pick<FeedAd, "destination">): AdTarget | null => {
  const ref = ad.destination?.ref;
  switch (ad.destination?.type) {
    case AdDestinationType.CAMPAIGN:
      return ref ? { kind: "campaign", id: ref } : null;
    case AdDestinationType.VENDOR:
      return ref ? { kind: "store", id: ref } : null;
    case AdDestinationType.PRODUCT:
      return ref ? { kind: "product", id: ref } : null;
    case AdDestinationType.CATEGORY:
      return ref ? { kind: "category", id: ref } : null;
    case AdDestinationType.URL:
      // https only (marketing-service enforces it too)
      return ref && /^https:\/\//i.test(ref) ? { kind: "url", url: ref } : null;
    default:
      return null;
  }
};

/** Sections a client knows how to render (others, from a newer server, are skipped). */
export const KNOWN_HOME_SECTION_TYPES = new Set<string>(Object.values(HomeSectionType));

/** Seconds until an offer ends (0 when over), for countdowns on flash offers. */
export const secondsLeft = (endsAt: string, now = Date.now()) => Math.max(0, Math.floor((Date.parse(endsAt) - now) / 1000));

/**
 * Batches analytics events: one impression per entity and placement per tracker (a screen
 * session), clicks always; sent every `flushMs` or when `maxBatch` are waiting. Failures are
 * dropped (analytics never get in the way).
 */
export const createMarketingEventTracker = (opts: {
  send: (events: MarketingEvent[]) => Promise<void>;
  flushMs?: number;
  maxBatch?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}) => {
  const flushMs = opts.flushMs ?? 5000;
  const maxBatch = Math.min(opts.maxBatch ?? 20, 50);
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const seen = new Set<string>();
  let queue: MarketingEvent[] = [];
  let timer: unknown = null;

  const flush = async () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    try {
      await opts.send(batch);
    } catch {
      // analytics are best effort
    }
  };
  const push = (e: MarketingEvent) => {
    queue.push(e);
    if (queue.length >= maxBatch) void flush();
    else if (timer === null) timer = setTimer(() => void flush(), flushMs);
  };
  return {
    impression: (entityType: MarketingEvent["entityType"], entityId: string, placementKey?: string) => {
      const key = `${entityType}:${entityId}:${placementKey ?? "-"}`;
      if (seen.has(key)) return;
      seen.add(key);
      push({ type: MarketingEventType.IMPRESSION, entityType, entityId, placementKey });
    },
    click: (entityType: MarketingEvent["entityType"], entityId: string, placementKey?: string) =>
      push({ type: MarketingEventType.CLICK, entityType, entityId, placementKey }),
    flush,
  };
};

export type MarketingEventTracker = ReturnType<typeof createMarketingEventTracker>;

// ── order quote (order-service POST /orders/quote) ──

export interface OrderQuoteLine {
  vendorProductId: string;
  productName: string;
  quantity: number | null;
  weightGrams: number | null;
  unitPrice: number;
  /** Regular price when an offer applies (unitPrice is then the offer price). */
  originalUnitPrice: number | null;
  offerId: string | null;
  totalPrice: number;
}

export interface OrderQuote {
  quoteHash: string;
  subtotal: number;
  offerDiscountAmount: number;
  deliveryFee: number;
  totalAmount: number;
  /** Offers couldn't be checked: regular prices. */
  offersUnavailable: boolean;
  vendors: Array<{ vendorId: string; subtotal: number; offerDiscountAmount: number; items: OrderQuoteLine[] }>;
}

export interface OrderQuoteRequest {
  items: Array<{ vendorProductId: string; quantity?: number; weightGrams?: number }>;
  deliveryAddress: string;
  deliveryLatitude?: number;
  deliveryLongitude?: number;
}

/** The order was refused because its prices changed since the quote (quote again, show it). */
export const isPricesChanged = (err: unknown): boolean => {
  const e = err as { response?: { status?: number; data?: { message?: unknown } } } | null;
  return e?.response?.status === 409 && e.response.data?.message === "prices_changed";
};

export const quoteLineByProduct = (quote: OrderQuote | null | undefined): Map<string, OrderQuoteLine> =>
  new Map((quote?.vendors ?? []).flatMap((v) => v.items).map((i) => [i.vendorProductId, i]));
