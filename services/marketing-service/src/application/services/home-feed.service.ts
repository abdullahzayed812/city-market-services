import { CampaignStatus, ClientPlatform, HomeSection, HomeSectionType, isHomeSectionVisible, NotFoundError } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { ServableOfferLine } from "../../core/entities/marketing.entity";
import { ICache } from "../../core/interfaces/cache";
import { IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { CatalogPort, CatalogProduct, MediaPort, VendorInfo, VendorPort } from "../../infrastructure/http/service-clients";
import { AdService } from "./ad.service";
import { HomeLayoutService } from "./home-layout.service";
import { contentGeneration } from "./marketing-common";
import { OfferService } from "./offer.service";

// The Customer homepage, resolved server-side: one request returns every section with its
// items, so both customer clients render the same thing and no client composes marketing data.
// Section data is cached per (content generation, layout version, location cell) for a short
// TTL; platform / version / time visibility is applied per request. A section whose data
// can't be loaded is left out (logged); the rest of the page still renders.

export interface FeedAudience {
  platform: ClientPlatform | null;
  version: string | null;
  lat: number | null;
  lng: number | null;
}

export interface FeedServiceDeps {
  repo: IMarketingRepository;
  catalog: CatalogPort;
  vendors: VendorPort;
  media: MediaPort;
  cache: ICache;
  ads: AdService;
  offers: OfferService;
  layout: HomeLayoutService;
  clock?: () => number;
}

const FEED_TTL_S = 60;
const DEGRADED_FEED_TTL_S = 10;

const productView = (p: CatalogProduct, line: ServableOfferLine | undefined) => ({
  id: p.id,
  vendorId: p.vendorId,
  name: p.name,
  imageUrl: p.imageUrl,
  price: p.price,
  isAvailable: p.isAvailable,
  measurementType: p.measurementType,
  weightUnit: p.weightUnit,
  globalCategoryId: p.globalCategoryId,
  offer: line
    ? { offerId: line.offerId, campaignId: line.campaignId, salePrice: line.salePrice, discountPct: line.discountPct, endsAt: new Date(line.endsAt).toISOString() }
    : null,
});

const storeView = (v: VendorInfo) => ({
  id: v.id,
  shopName: v.shopName,
  storeImage: v.storeImage,
  type: v.type,
  /** OPEN / CLOSED: the apps show whether the store takes orders now */
  status: v.status,
  averageRating: v.averageRating,
  totalRatings: v.totalRatings,
  address: v.address,
  distanceKm: v.distanceKm === undefined ? null : Math.round(v.distanceKm * 10) / 10,
});

export class HomeFeedService {
  private readonly clock: () => number;

  constructor(private readonly d: FeedServiceDeps) {
    this.clock = d.clock ?? Date.now;
  }

  async home(a: FeedAudience) {
    const generation = await contentGeneration(this.d.cache);
    const layout = await this.d.layout.published(generation);
    const cell = a.lat !== null && a.lng !== null ? `${a.lat.toFixed(2)},${a.lng.toFixed(2)}` : "-";
    const key = `mem:mkt:v1:home:${generation}:${layout.version}:${cell}`;
    let resolved = await this.d.cache.getJson<{ sections: any[] }>(key);
    if (!resolved) {
      const out = await this.resolve(layout.sections, a);
      resolved = { sections: out.sections };
      await this.d.cache.setJson(key, resolved, out.degraded ? DEGRADED_FEED_TTL_S : FEED_TTL_S);
    }
    const now = this.clock();
    return {
      layoutVersion: layout.version,
      sections: resolved.sections.filter((s) => isHomeSectionVisible(s, { platform: a.platform, version: a.version, now })),
    };
  }

  /** Admin preview of any section list (the draft), without caching or visibility filtering. */
  async preview(sections: HomeSection[], a: FeedAudience) {
    const now = this.clock();
    const out = await this.resolve(sections, a);
    return { sections: out.sections.map((s) => ({ ...s, visibleNow: isHomeSectionVisible(s, { platform: a.platform, version: a.version, now }) })) };
  }

  private async resolve(sections: HomeSection[], a: FeedAudience): Promise<{ sections: any[]; degraded: boolean }> {
    let degraded = false;
    // Shared lookups, loaded once per resolution when a section needs them
    let visibleVendors: Promise<Map<string, VendorInfo>> | null = null;
    const vendors = () => (visibleVendors ??= this.d.vendors.allVisible().then((list) => new Map(list.map((v) => [v.id, v]))));
    const out: any[] = [];
    for (const s of sections) {
      if (!s.enabled) continue;
      try {
        const items = await this.items(s, a, vendors);
        // A data section with nothing to show is left out (no empty carousels)
        if (items === null) out.push({ ...s, items: [] });
        else if (items.length > 0) out.push({ ...s, items });
      } catch (err) {
        degraded = true;
        Logger.warn("[marketing] home section failed", { sectionId: s.id, type: s.type, error: String((err as Error)?.message ?? err) });
      }
    }
    return { sections: out, degraded };
  }

  /** null = a section without data (location header, search). */
  private async items(s: HomeSection, a: FeedAudience, vendors: () => Promise<Map<string, VendorInfo>>): Promise<any[] | null> {
    const src = s.source;
    switch (src.kind) {
      case "NONE":
        return null;
      case "PLACEMENT":
        return this.d.ads.servable(src.placementKey, s.limit);
      case "CATEGORIES": {
        const all = await this.d.catalog.globalCategories();
        const picked = src.mode === "SELECTED" ? src.categoryIds.map((id) => all.find((c) => c.id === id)).filter((c): c is NonNullable<typeof c> => !!c) : all;
        return picked.slice(0, s.limit);
      }
      case "STORES": {
        if (src.mode === "NEARBY") {
          // No location: the section falls back to all stores (the client asks for location)
          if (a.lat === null || a.lng === null) return [...(await vendors()).values()].slice(0, s.limit).map(storeView);
          return (await this.d.vendors.nearby(a.lat, a.lng, src.radiusKm, s.limit)).map(storeView);
        }
        const all = [...(await vendors()).values()];
        if (src.mode === "BY_TYPE") return all.filter((v) => v.type === src.vendorType).slice(0, s.limit).map(storeView);
        if (src.mode === "SELECTED") {
          const map = await vendors();
          return src.vendorIds.map((id) => map.get(id)).filter((v): v is VendorInfo => !!v).slice(0, s.limit).map(storeView);
        }
        return all
          .sort((x, y) => y.averageRating - x.averageRating || y.totalRatings - x.totalRatings)
          .slice(0, s.limit)
          .map(storeView);
      }
      case "PRODUCTS": {
        let products: CatalogProduct[];
        if (src.mode === "BEST_SELLING") products = await this.d.catalog.bestSelling(src.days, Math.min(50, s.limit * 2));
        else if (src.mode === "CATEGORY") products = await this.d.catalog.search({ globalCategoryId: src.categoryId, available: "true", limit: s.limit * 2 });
        else if (src.mode === "SELECTED") {
          const byId = new Map((await this.d.catalog.productsByIds(src.productIds)).map((p) => [p.id, p]));
          products = src.productIds.map((id) => byId.get(id)).filter((p): p is CatalogProduct => !!p && p.isAvailable);
        } else products = await this.d.catalog.search({ available: "true", limit: s.limit * 2 });
        return this.withOffers(products, await vendors(), s.limit);
      }
      case "OFFERS":
        return this.offerItems(src.mode === "CAMPAIGN" ? src.campaignId : null, s.limit, await vendors());
      case "CAMPAIGN": {
        const c = await this.d.repo.findCampaign(src.campaignId);
        const now = this.clock();
        if (!c || c.status !== CampaignStatus.PUBLISHED || !c.customerVisible || now < c.startsAt || now >= c.endsAt) return [];
        return [
          {
            id: c.id,
            title: { ar: c.titleAr, en: c.titleEn },
            description: { ar: c.descriptionAr, en: c.descriptionEn },
            bannerImageUrl: this.d.media.publicUrl(c.bannerImageKey),
            offerKind: c.offerKind,
            endsAt: new Date(c.endsAt).toISOString(),
            offers: await this.offerItems(c.id, s.limit, await vendors()),
          },
        ];
      }
    }
  }

  private async withOffers(products: CatalogProduct[], visible: Map<string, VendorInfo>, limit: number) {
    const shown = products.filter((p) => p.isAvailable && visible.has(p.vendorId)).slice(0, limit);
    const lines = await this.d.offers.customerLines(
      shown.map((p) => p.id),
      new Map(shown.map((p) => [p.id, p])),
    );
    return shown.map((p) => productView(p, lines.get(p.id)));
  }

  private async offerItems(campaignId: string | null, limit: number, visible: Map<string, VendorInfo>) {
    // Over-fetch: lines whose product changed price or became unavailable are dropped
    const lines = await this.d.repo.servableLines(this.clock(), campaignId, Math.min(200, limit * 3));
    const seen = new Set<string>();
    const unique = lines.filter((l) => (seen.has(l.vendorProductId) ? false : (seen.add(l.vendorProductId), true)));
    if (unique.length === 0) return [];
    const products = new Map((await this.d.catalog.productsByIds(unique.map((l) => l.vendorProductId))).map((p) => [p.id, p]));
    const out = [];
    for (const l of unique) {
      const p = products.get(l.vendorProductId);
      if (!p || !p.isAvailable || !visible.has(p.vendorId) || Math.round(p.price * 100) !== Math.round(l.referencePrice * 100)) continue;
      const v = visible.get(p.vendorId)!;
      out.push({ ...productView(p, l), shopName: v.shopName, offerImageUrl: this.d.media.publicUrl(l.publicImageKey), offerTitle: l.titleAr || l.titleEn ? { ar: l.titleAr ?? l.titleEn, en: l.titleEn ?? l.titleAr } : null });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ── other customer reads ──

  /** Active offers (all, or one campaign), paged by limit only (the list is short-lived). */
  async activeOffers(campaignId: string | null, limit: number) {
    const generation = await contentGeneration(this.d.cache);
    const key = `mem:mkt:v1:offers:${generation}:${campaignId ?? "all"}:${limit}`;
    return this.d.cache.readThrough(key, FEED_TTL_S, async () => {
      const vendors = new Map((await this.d.vendors.allVisible()).map((v) => [v.id, v]));
      return { items: await this.offerItems(campaignId, limit, vendors) };
    });
  }

  async customerCampaign(id: string) {
    const c = await this.d.repo.findCampaign(id);
    const now = this.clock();
    if (!c || c.status !== CampaignStatus.PUBLISHED || !c.customerVisible || now < c.startsAt || now >= c.endsAt) throw new NotFoundError("campaign_not_found");
    const offers = await this.activeOffers(c.id, 50);
    return {
      id: c.id,
      title: { ar: c.titleAr, en: c.titleEn },
      description: { ar: c.descriptionAr, en: c.descriptionEn },
      terms: { ar: c.termsAr, en: c.termsEn },
      bannerImageUrl: this.d.media.publicUrl(c.bannerImageKey),
      offerKind: c.offerKind,
      startsAt: new Date(c.startsAt).toISOString(),
      endsAt: new Date(c.endsAt).toISOString(),
      offers: offers.items,
    };
  }

  /** Offer badges for products a client already shows (store pages, search, cart). */
  async lookup(productIds: string[]) {
    const lines = await this.d.offers.customerLines(productIds);
    return {
      items: [...lines.values()].map((l) => ({
        vendorProductId: l.vendorProductId,
        offerId: l.offerId,
        campaignId: l.campaignId,
        referencePrice: l.referencePrice,
        salePrice: l.salePrice,
        discountPct: l.discountPct,
        endsAt: new Date(l.endsAt).toISOString(),
      })),
    };
  }

  static readonly sectionTypes = Object.values(HomeSectionType);
}
