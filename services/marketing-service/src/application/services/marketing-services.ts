import { ICache } from "../../core/interfaces/cache";
import { IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { CatalogPort, MediaPort, VendorPort } from "../../infrastructure/http/service-clients";
import { AdService } from "./ad.service";
import { CampaignService } from "./campaign.service";
import { EventDispatcher } from "./event-relay.service";
import { HomeFeedService } from "./home-feed.service";
import { HomeLayoutService } from "./home-layout.service";
import { MarketingStatsService } from "./marketing-stats.service";
import { OfferService } from "./offer.service";

// The marketing platform's services, built once (server.ts) and shared by the HTTP layer and
// the price-change consumer.

export interface MarketingPlatformDeps {
  repo: IMarketingRepository;
  catalog: CatalogPort;
  vendors: VendorPort;
  media: MediaPort;
  cache: ICache;
  dispatcher?: EventDispatcher;
  clock?: () => number;
}

export interface MarketingServices {
  campaigns: CampaignService;
  ads: AdService;
  offers: OfferService;
  layout: HomeLayoutService;
  feed: HomeFeedService;
  stats: MarketingStatsService;
  vendors: VendorPort;
}

export function createMarketingServices(d: MarketingPlatformDeps): MarketingServices {
  const offers = new OfferService(d);
  const ads = new AdService(d);
  const layout = new HomeLayoutService(d);
  return {
    campaigns: new CampaignService(d),
    ads,
    offers,
    layout,
    feed: new HomeFeedService({ ...d, ads, offers, layout }),
    stats: new MarketingStatsService(d),
    vendors: d.vendors,
  };
}
