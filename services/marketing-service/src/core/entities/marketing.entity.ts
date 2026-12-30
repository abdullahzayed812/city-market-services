import {
  AdDestinationType,
  AdSource,
  AdStatus,
  CampaignOfferKind,
  CampaignStatus,
  HomeSection,
  OfferDiscountType,
  OfferPauseReason,
  OfferStatus,
} from "@city-market/shared";

// MEM marketing rows as the service uses them. Instants are epoch milliseconds.

export interface Bilingual {
  ar: string | null;
  en: string | null;
}

export interface CampaignFields {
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
  offerKind: CampaignOfferKind;
  startsAt: number;
  endsAt: number;
  participationDeadline: number;
  minDiscountPct: number;
  maxDiscountPct: number;
  maxProductsPerVendor: number | null;
  eligibleVendorTypes: string[];
  eligibleVendorIds: string[];
  eligibleCategoryIds: string[];
  customerVisible: boolean;
  featured: boolean;
}

export interface Campaign extends CampaignFields {
  id: string;
  status: CampaignStatus;
  revision: number;
  publishedAt: number | null;
  createdBy: string;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AdFields {
  source: AdSource;
  vendorId: string | null;
  campaignId: string | null;
  placementKey: string;
  titleAr: string | null;
  titleEn: string | null;
  subtitleAr: string | null;
  subtitleEn: string | null;
  imageKey: string;
  imageWidth: number | null;
  imageHeight: number | null;
  destinationType: AdDestinationType;
  destinationRef: string | null;
  startsAt: number;
  endsAt: number | null;
  priority: number;
}

export interface Ad extends AdFields {
  id: string;
  status: AdStatus;
  revision: number;
  createdBy: string;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PlacementSettings {
  placementKey: string;
  isEnabled: boolean;
  maxItems: number;
  revision: number;
  updatedBy: string | null;
}

export interface OfferItem {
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

export interface Offer {
  id: string;
  campaignId: string;
  vendorId: string;
  vendorUserId: string;
  status: OfferStatus;
  revision: number;
  startsAt: number;
  endsAt: number;
  titleAr: string | null;
  titleEn: string | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  imageKey: string | null;
  publicImageKey: string | null;
  pauseReason: OfferPauseReason | null;
  reviewNote: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  submittedAt: number | null;
  createdAt: number;
  updatedAt: number;
  items: OfferItem[];
}

export interface OfferHistoryEntry {
  id: string;
  offerId: string;
  action: string;
  status: string;
  revision: number;
  note: string | null;
  actorUserId: string | null;
  actorRole: string;
  snapshot: unknown;
  createdAt: number;
}

export interface HomeLayout {
  appKey: string;
  draftSections: HomeSection[];
  draftRevision: number;
  publishedVersion: number | null;
  updatedBy: string | null;
  updatedAt: number | null;
}

export interface HomeLayoutVersion {
  appKey: string;
  version: number;
  sections: HomeSection[];
  note: string | null;
  publishedBy: string;
  publishedAt: number;
}

/** Who did something, for audit and history rows. */
export interface Actor {
  userId: string | null;
  role: string;
  ip?: string | null;
  userAgent?: string | null;
  correlationId?: string | null;
}

/** A servable offer line, as order-service and the customer feed need it. */
export interface ServableOfferLine {
  offerId: string;
  offerRevision: number;
  campaignId: string;
  vendorId: string;
  vendorProductId: string;
  discountType: OfferDiscountType;
  discountValue: number;
  referencePrice: number;
  salePrice: number;
  discountPct: number;
  startsAt: number;
  endsAt: number;
  publicImageKey: string | null;
  titleAr: string | null;
  titleEn: string | null;
}

export const MarketingEntity = {
  CAMPAIGN: "CAMPAIGN",
  AD: "AD",
  OFFER: "OFFER",
  PLACEMENT: "PLACEMENT",
  HOME_LAYOUT: "HOME_LAYOUT",
} as const;
