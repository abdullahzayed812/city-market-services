import { AdStatus, CampaignStatus, HomeSection, OfferPauseReason, OfferStatus } from "@city-market/shared";
import {
  Ad,
  AdFields,
  Campaign,
  CampaignFields,
  HomeLayout,
  HomeLayoutVersion,
  Offer,
  OfferHistoryEntry,
  OfferItem,
  PlacementSettings,
  ServableOfferLine,
} from "../entities/marketing.entity";
import { AuditEntry } from "../entities/app-experience-admin.entity";
import { OutboxEvent } from "../entities/app-experience-events.entity";

export interface Page<T> {
  items: T[];
  total: number;
}

export interface CampaignFilter {
  status?: CampaignStatus;
  limit: number;
  offset: number;
}

export interface AdFilter {
  placementKey?: string;
  status?: AdStatus;
  campaignId?: string;
  limit: number;
  offset: number;
}

export interface OfferFilter {
  vendorId?: string;
  campaignId?: string;
  statuses?: OfferStatus[];
  limit: number;
  offset: number;
}

export interface OfferStateChange {
  status: OfferStatus;
  pauseReason: OfferPauseReason | null;
  revision: number;
  reviewNote?: string | null;
  reviewedBy?: string | null;
  reviewedAtMs?: number | null;
  submittedAtMs?: number | null;
  publicImageKey?: string | null;
}

export interface OfferEdit {
  startsAt: number;
  endsAt: number;
  titleAr: string | null;
  titleEn: string | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  imageKey: string | null;
}

/** Writes, inside one transaction (see IMarketingRepository.transaction). */
export interface MarketingTx {
  ensurePlacements(defaults: Array<{ key: string; maxItems: number }>): Promise<void>;
  lockPlacement(key: string): Promise<PlacementSettings | null>;
  updatePlacement(key: string, isEnabled: boolean, maxItems: number, actorUserId: string): Promise<void>;

  lockCampaign(id: string): Promise<Campaign | null>;
  insertCampaign(id: string, fields: CampaignFields, actorUserId: string): Promise<void>;
  updateCampaign(id: string, fields: CampaignFields, revision: number, actorUserId: string): Promise<void>;
  setCampaignStatus(id: string, status: CampaignStatus, revision: number, actorUserId: string, publishedAtMs?: number): Promise<void>;

  lockAd(id: string): Promise<Ad | null>;
  insertAd(id: string, fields: AdFields, actorUserId: string): Promise<void>;
  updateAd(id: string, fields: AdFields, revision: number, actorUserId: string): Promise<void>;
  setAdStatus(id: string, status: AdStatus, revision: number, actorUserId: string): Promise<void>;

  lockOffer(id: string): Promise<Offer | null>;
  insertOffer(offer: Omit<Offer, "createdAt" | "updatedAt" | "items" | "reviewNote" | "reviewedBy" | "reviewedAt" | "submittedAt" | "publicImageKey" | "pauseReason">, items: OfferItem[]): Promise<void>;
  updateOffer(id: string, edit: OfferEdit, items: OfferItem[], change: OfferStateChange): Promise<void>;
  setOfferState(id: string, change: OfferStateChange): Promise<void>;
  /**
   * Locking read: other offers (not `excludeOfferId`) with a product in `productIds` that are
   * pending, approved or paused and whose window overlaps [startsAt, endsAt). Returns
   * offer id → conflicting product ids.
   */
  overlappingLiveOffers(productIds: string[], startsAt: number, endsAt: number, excludeOfferId: string | null): Promise<Array<{ offerId: string; vendorProductId: string }>>;
  /** Products in this vendor's pending/approved/paused offers of the campaign (other than excludeOfferId). */
  countLiveProducts(campaignId: string, vendorId: string, excludeOfferId: string | null): Promise<number>;
  /** Offers (pending / approved, not ended) with this product, locked. */
  liveOffersWithProduct(vendorProductId: string, nowMs: number): Promise<Offer[]>;
  insertOfferHistory(e: Omit<OfferHistoryEntry, "createdAt">): Promise<void>;

  lockHomeLayout(appKey: string): Promise<HomeLayout | null>;
  insertHomeLayout(appKey: string, sections: HomeSection[], actorUserId: string | null): Promise<void>;
  saveHomeDraft(appKey: string, sections: HomeSection[], revision: number, actorUserId: string): Promise<void>;
  insertHomeVersion(appKey: string, version: number, sections: HomeSection[], note: string | null, actorUserId: string): Promise<void>;
  setPublishedVersion(appKey: string, version: number, draftRevision: number, actorUserId: string): Promise<void>;
  maxHomeVersion(appKey: string): Promise<number>;

  insertAudit(e: AuditEntry): Promise<void>;
  enqueueEvents(events: readonly OutboxEvent[]): Promise<void>;
}

export interface IMarketingRepository {
  transaction<T>(fn: (tx: MarketingTx) => Promise<T>): Promise<T>;

  listPlacements(): Promise<PlacementSettings[]>;

  findCampaign(id: string): Promise<Campaign | null>;
  findCampaigns(ids: string[]): Promise<Campaign[]>;
  listCampaigns(filter: CampaignFilter): Promise<Page<Campaign>>;
  /** Published, not ended and not archived campaigns (merchant side filters eligibility). */
  listOpenCampaigns(nowMs: number): Promise<Campaign[]>;

  findAd(id: string): Promise<Ad | null>;
  listAds(filter: AdFilter): Promise<Page<Ad>>;
  /** ACTIVE ads of the placement whose window contains now, best first. */
  listServableAds(placementKey: string, nowMs: number, limit: number): Promise<Ad[]>;

  findOffer(id: string): Promise<Offer | null>;
  listOffers(filter: OfferFilter): Promise<Page<Offer>>;
  offerHistory(offerId: string): Promise<OfferHistoryEntry[]>;
  /** Approved, in-window offer lines of published, running campaigns, for these products. */
  servableLinesForProducts(productIds: string[], nowMs: number): Promise<ServableOfferLine[]>;
  /** Approved, in-window offer lines of published, running, customer-visible campaigns. */
  servableLines(nowMs: number, campaignId: string | null, limit: number): Promise<ServableOfferLine[]>;

  findHomeLayout(appKey: string): Promise<HomeLayout | null>;
  findHomeVersion(appKey: string, version: number): Promise<HomeLayoutVersion | null>;
  listHomeVersions(appKey: string, limit: number): Promise<Array<Omit<HomeLayoutVersion, "sections"> & { sectionCount: number }>>;

  addStats(rows: Array<{ date: string; entityType: "AD" | "OFFER" | "CAMPAIGN"; entityId: string; placementKey: string; impressions: number; clicks: number }>): Promise<void>;
  statsFor(entityType: "AD" | "OFFER" | "CAMPAIGN", entityIds: string[], fromDate: string, toDate: string): Promise<Array<{ entityId: string; impressions: number; clicks: number }>>;
  entityAudit(entityType: string, entityId: string, limit: number): Promise<AuditEntry[]>;
}
