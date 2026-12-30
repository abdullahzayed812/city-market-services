import { AdminPermission } from "../../enums/admin-permission.enum.js";
import {
  AdDestinationType,
  AdSource,
  AdStatus,
  CampaignOfferKind,
  CampaignStatus,
  OfferDiscountType,
  OfferDisplayStatus,
  OfferPauseReason,
  OfferStatus,
  ScheduleDisplayStatus,
} from "../../enums/marketing.enum.js";
import type { MemAdminHttp } from "../app-experience/admin-client.js";
import type { HomeLayoutIssue, HomeSection } from "./home-layout.js";

/**
 * Uploads must go as multipart: an axios instance defaulting to JSON would turn the FormData
 * into JSON and drop the file (media-service then answers no_file_provided). The browser
 * replaces this with the multipart type and its boundary.
 */
export const MULTIPART = { headers: { "Content-Type": "multipart/form-data" } };
import type { MarketingImagePurpose, PlacementDefinition } from "./placements.js";

// Admin client of the marketing platform (campaigns, ads, placements, offer review, homepage),
// shared by the admin web dashboard and the admin mobile app. Every rule is enforced by
// marketing-service; the client only shapes requests and responses. Paths are relative to the
// API base (…/api/v1).

const M = "/marketing/admin/marketing";

export interface MarketingCampaign {
  id: string;
  titleAr: string;
  titleEn: string;
  descriptionAr: string | null;
  descriptionEn: string | null;
  objectivesAr: string | null;
  objectivesEn: string | null;
  instructionsAr: string | null;
  instructionsEn: string | null;
  termsAr: string | null;
  termsEn: string | null;
  benefitsAr: string | null;
  benefitsEn: string | null;
  bannerImageKey: string | null;
  bannerImageUrl: string | null;
  offerKind: CampaignOfferKind;
  startsAt: string;
  endsAt: string;
  participationDeadline: string;
  minDiscountPct: number;
  maxDiscountPct: number;
  maxProductsPerVendor: number | null;
  eligibleVendorTypes: string[];
  eligibleVendorIds: string[];
  eligibleCategoryIds: string[];
  customerVisible: boolean;
  featured: boolean;
  status: CampaignStatus;
  displayStatus: ScheduleDisplayStatus;
  participationOpen: boolean;
  revision: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the campaign form sends (instants as ISO-8601 with a zone). */
export type MarketingCampaignInput = Pick<
  MarketingCampaign,
  | "titleAr"
  | "titleEn"
  | "descriptionAr"
  | "descriptionEn"
  | "objectivesAr"
  | "objectivesEn"
  | "instructionsAr"
  | "instructionsEn"
  | "termsAr"
  | "termsEn"
  | "benefitsAr"
  | "benefitsEn"
  | "bannerImageKey"
  | "offerKind"
  | "startsAt"
  | "endsAt"
  | "participationDeadline"
  | "minDiscountPct"
  | "maxDiscountPct"
  | "maxProductsPerVendor"
  | "eligibleVendorTypes"
  | "eligibleVendorIds"
  | "eligibleCategoryIds"
  | "customerVisible"
  | "featured"
>;

export interface MarketingAd {
  id: string;
  source: AdSource;
  vendorId: string | null;
  campaignId: string | null;
  placementKey: string;
  titleAr: string | null;
  titleEn: string | null;
  subtitleAr: string | null;
  subtitleEn: string | null;
  imageKey: string;
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  destinationType: AdDestinationType;
  destinationRef: string | null;
  startsAt: string;
  endsAt: string | null;
  priority: number;
  status: AdStatus;
  displayStatus: ScheduleDisplayStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type MarketingAdInput = Pick<
  MarketingAd,
  | "source"
  | "vendorId"
  | "campaignId"
  | "placementKey"
  | "titleAr"
  | "titleEn"
  | "subtitleAr"
  | "subtitleEn"
  | "imageKey"
  | "imageWidth"
  | "imageHeight"
  | "destinationType"
  | "destinationRef"
  | "startsAt"
  | "endsAt"
  | "priority"
>;

export interface MarketingPlacement extends PlacementDefinition {
  isEnabled: boolean;
  maxItems: number;
  revision: number;
}

export interface MarketingOfferItem {
  id: string;
  vendorProductId: string;
  productName: string;
  globalCategoryId: string | null;
  measurementType: "UNIT" | "WEIGHT";
  discountType: OfferDiscountType;
  discountValue: number;
  referencePrice: number;
  salePrice: number;
  discountPct: number;
}

export interface MarketingOffer {
  id: string;
  campaignId: string;
  campaign: { id: string; titleAr: string; titleEn: string; offerKind: CampaignOfferKind; endsAt: string } | null;
  vendorId: string;
  status: OfferStatus;
  displayStatus: OfferDisplayStatus;
  revision: number;
  startsAt: string;
  endsAt: string;
  titleAr: string | null;
  titleEn: string | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  imageKey: string | null;
  imageUrl: string | null;
  pauseReason: OfferPauseReason | null;
  reviewNote: string | null;
  reviewedAt: string | null;
  submittedAt: string | null;
  updatedAt: string;
  items: MarketingOfferItem[];
}

export interface MarketingOfferDetail extends MarketingOffer {
  vendorUserId: string;
  reviewedBy: string | null;
  /** Today's catalog price next to each line's reference price (null: catalog unavailable). */
  currentProducts: Array<{ vendorProductId: string; exists: boolean; currentPrice: number | null; isAvailable: boolean; imageUrl: string | null; priceMatchesReference: boolean }> | null;
  history: Array<{ id: string; action: string; status: string; revision: number; note: string | null; actorUserId: string | null; actorRole: string; createdAt: string }>;
}

export interface MarketingHomeDraft {
  appKey: string;
  sections: HomeSection[];
  /** 0 = nothing saved yet (the sections are the default layout). */
  draftRevision: number;
  publishedVersion: number | null;
  updatedAt: string | null;
  isDefault: boolean;
}

export interface MarketingHomeVersion {
  appKey: string;
  version: number;
  note: string | null;
  publishedBy: string;
  publishedAt: string;
  sectionCount: number;
}

export interface MarketingImageUpload {
  key: string;
  url: string;
  width: number;
  height: number;
  bytes: number;
}

export interface MarketingStat {
  entityId: string;
  impressions: number;
  clicks: number;
  ctr: number;
}

export interface MarketingPage<T> {
  items: T[];
  total: number;
}

/** Thrown by saveHomeDraft / previewHome when the layout is invalid: one entry per problem. */
export class MarketingHomeLayoutError extends Error {
  constructor(readonly issues: HomeLayoutIssue[]) {
    super("invalid_home_layout");
    this.name = "MarketingHomeLayoutError";
  }
}

const data = (r: { data: any }, what: string) => {
  const body = r?.data;
  if (!body || typeof body !== "object" || body.success !== true || body.data === undefined) throw new Error(`unexpected_response:${what}`);
  return body.data;
};

const layoutErrors = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (err: any) {
    const issues = err?.response?.data?.data?.issues;
    if (err?.response?.status === 400 && Array.isArray(issues)) throw new MarketingHomeLayoutError(issues);
    throw err;
  }
};

const rev = (expectedRevision: number, extra: Record<string, unknown> = {}) => ({ ...extra, expectedRevision });

export const createMarketingAdminApi = (http: MemAdminHttp) => ({
  // ── campaigns ──
  listCampaigns: async (q: { status?: CampaignStatus; limit?: number; offset?: number } = {}): Promise<MarketingPage<MarketingCampaign>> =>
    data(await http.get(`${M}/campaigns`, { params: q }), "campaigns"),
  getCampaign: async (id: string): Promise<MarketingCampaign> => data(await http.get(`${M}/campaigns/${id}`), "campaign"),
  createCampaign: async (input: MarketingCampaignInput): Promise<MarketingCampaign> => data(await http.post(`${M}/campaigns`, input), "campaign"),
  updateCampaign: async (id: string, input: MarketingCampaignInput, expectedRevision: number): Promise<MarketingCampaign> =>
    data(await http.put(`${M}/campaigns/${id}`, rev(expectedRevision, input as unknown as Record<string, unknown>)), "campaign"),
  campaignAction: async (id: string, action: "publish" | "pause" | "archive", expectedRevision: number): Promise<MarketingCampaign> =>
    data(await http.post(`${M}/campaigns/${id}/${action}`, rev(expectedRevision)), "campaign"),

  // ── placements and ads ──
  listPlacements: async (): Promise<MarketingPlacement[]> => data(await http.get(`${M}/placements`), "placements"),
  updatePlacement: async (key: string, patch: { isEnabled?: boolean; maxItems?: number }, expectedRevision: number): Promise<MarketingPlacement> =>
    data(await http.put(`${M}/placements/${key}`, rev(expectedRevision, patch)), "placement"),
  listAds: async (q: { placementKey?: string; status?: AdStatus; campaignId?: string; limit?: number; offset?: number } = {}): Promise<MarketingPage<MarketingAd>> =>
    data(await http.get(`${M}/ads`, { params: q }), "ads"),
  getAd: async (id: string): Promise<MarketingAd> => data(await http.get(`${M}/ads/${id}`), "ad"),
  createAd: async (input: MarketingAdInput): Promise<MarketingAd> => data(await http.post(`${M}/ads`, input), "ad"),
  updateAd: async (id: string, input: MarketingAdInput, expectedRevision: number): Promise<MarketingAd> =>
    data(await http.put(`${M}/ads/${id}`, rev(expectedRevision, input as unknown as Record<string, unknown>)), "ad"),
  setAdStatus: async (id: string, status: AdStatus.ACTIVE | AdStatus.PAUSED | AdStatus.ARCHIVED, expectedRevision: number): Promise<MarketingAd> =>
    data(await http.post(`${M}/ads/${id}/status`, rev(expectedRevision, { status })), "ad"),

  // ── offers (review) ──
  listOffers: async (q: { status?: OfferStatus[]; campaignId?: string; vendorId?: string; limit?: number; offset?: number } = {}): Promise<MarketingPage<MarketingOffer>> =>
    data(await http.get(`${M}/offers`, { params: { ...q, status: q.status?.length ? q.status.join(",") : undefined } }), "offers"),
  getOffer: async (id: string): Promise<MarketingOfferDetail> => data(await http.get(`${M}/offers/${id}`), "offer"),
  /** reject needs a note (shown to the merchant); the others take an optional one. */
  offerDecision: async (id: string, action: "approve" | "reject" | "pause" | "resume", expectedRevision: number, note?: string | null): Promise<MarketingOfferDetail> =>
    data(await http.post(`${M}/offers/${id}/${action}`, rev(expectedRevision, note ? { note } : {})), "offer"),

  // ── homepage ──
  getHomeDraft: async (): Promise<MarketingHomeDraft> => data(await http.get(`${M}/home`), "home"),
  saveHomeDraft: (sections: HomeSection[], expectedRevision: number): Promise<MarketingHomeDraft> =>
    layoutErrors((async () => data(await http.put(`${M}/home`, { sections, expectedRevision }), "home"))()),
  publishHome: async (expectedRevision: number, note?: string | null): Promise<MarketingHomeDraft> =>
    data(await http.post(`${M}/home/publish`, rev(expectedRevision, note ? { note } : {})), "home"),
  rollbackHome: async (version: number, expectedRevision: number, note?: string | null): Promise<MarketingHomeDraft> =>
    data(await http.post(`${M}/home/rollback`, rev(expectedRevision, { version, ...(note ? { note } : {}) })), "home"),
  /** Resolves `sections` (default: the saved draft) as a customer would get them. */
  previewHome: (sections?: HomeSection[], q: { platform?: string; version?: string; lat?: number; lng?: number } = {}): Promise<{ sections: Array<HomeSection & { items: any[]; visibleNow: boolean }> }> => {
    const query = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]): [string, string] => [k, String(v)])).toString();
    return layoutErrors((async () => data(await http.post(`${M}/home/preview${query ? `?${query}` : ""}`, sections ? { sections } : {}), "preview"))());
  },
  listHomeVersions: async (): Promise<MarketingHomeVersion[]> => data(await http.get(`${M}/home/versions`), "versions"),
  getHomeVersion: async (version: number): Promise<MarketingHomeVersion & { sections: HomeSection[] }> => data(await http.get(`${M}/home/versions/${version}`), "version"),

  stats: async (entityType: "AD" | "OFFER" | "CAMPAIGN", ids: string[], from?: string, to?: string): Promise<MarketingStat[]> =>
    ids.length === 0 ? [] : data(await http.get(`${M}/stats`, { params: { entityType, ids: ids.join(","), from, to } }), "stats"),

  /** Admin image upload (R2, public): validated and normalized by media-service for `purpose`. */
  uploadImage: async (file: unknown, purpose: MarketingImagePurpose): Promise<MarketingImageUpload> => {
    const form = new FormData();
    form.append("purpose", purpose);
    form.append("file", file as Blob);
    return data(await http.post(`/media/marketing-images`, form, MULTIPART), "upload");
  },
});

export type MarketingAdminApi = ReturnType<typeof createMarketingAdminApi>;

export const MarketingAdminQueryKeys = {
  /** Same root as the realtime invalidations (AdminQueryKeys.marketing). */
  root: "memMarketing",
} as const;

export interface MarketingAdminCapabilities {
  /** Campaigns and offers (read) */
  canRead: boolean;
  /** Campaigns, ads, placements, homepage, stats */
  canManage: boolean;
  /** Offer decisions */
  canApprove: boolean;
}

export const marketingAdminCapabilities = (permissions: readonly string[] | null | undefined): MarketingAdminCapabilities => {
  const canManage = !!permissions?.includes(AdminPermission.MARKETING_MANAGE);
  const canApprove = !!permissions?.includes(AdminPermission.MARKETING_APPROVE);
  return { canRead: canManage || canApprove, canManage, canApprove };
};

/** Conflicts the UI resolves by re-reading (someone else changed the record). */
export const isMarketingConflict = (err: unknown): boolean => {
  const e = err as { response?: { status?: number; data?: { message?: unknown } } } | null;
  return e?.response?.status === 409 && (e.response.data?.message === "revision_conflict" || e.response.data?.message === "concurrent_modification");
};

/** Offer states that still need an admin decision or may be paused/resumed. */
export const offerAdminActions = (o: Pick<MarketingOffer, "status" | "pauseReason" | "displayStatus">) => ({
  approve: o.status === OfferStatus.PENDING_REVIEW && o.displayStatus !== OfferDisplayStatus.EXPIRED,
  reject: o.status === OfferStatus.PENDING_REVIEW,
  pause: o.status === OfferStatus.APPROVED && o.displayStatus !== OfferDisplayStatus.EXPIRED,
  resume: o.status === OfferStatus.PAUSED && o.pauseReason === OfferPauseReason.ADMIN && o.displayStatus !== OfferDisplayStatus.EXPIRED,
});

export const campaignAdminActions = (c: Pick<MarketingCampaign, "status" | "endsAt">, now = Date.now()) => ({
  publish: (c.status === CampaignStatus.DRAFT || c.status === CampaignStatus.PAUSED) && Date.parse(c.endsAt) > now,
  pause: c.status === CampaignStatus.PUBLISHED,
  archive: c.status !== CampaignStatus.ARCHIVED,
  /** Draft: everything; published/paused: presentation fields and a later deadline only. */
  edit: c.status !== CampaignStatus.ARCHIVED,
  rulesLocked: c.status !== CampaignStatus.DRAFT,
});

export const adAdminActions = (a: Pick<MarketingAd, "status">) => ({
  activate: a.status === AdStatus.DRAFT || a.status === AdStatus.PAUSED,
  pause: a.status === AdStatus.ACTIVE,
  archive: a.status !== AdStatus.ARCHIVED,
  edit: a.status !== AdStatus.ARCHIVED,
});
