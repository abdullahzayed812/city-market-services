// MEM marketing: campaigns, offers, ads, homepage sections. Values are stored in marketing_db.

/** Stored campaign status. SCHEDULED / LIVE / ENDED are derived from the window on read. */
export enum CampaignStatus {
  DRAFT = "DRAFT",
  PUBLISHED = "PUBLISHED",
  PAUSED = "PAUSED",
  ARCHIVED = "ARCHIVED",
}

/** STANDARD offers last at most 30 days, FLASH offers at most 24 hours. */
export enum CampaignOfferKind {
  STANDARD = "STANDARD",
  FLASH = "FLASH",
}

/** Stored offer status. SCHEDULED / ACTIVE / EXPIRED are derived from time (see offerDisplayStatus). */
export enum OfferStatus {
  DRAFT = "DRAFT",
  PENDING_REVIEW = "PENDING_REVIEW",
  APPROVED = "APPROVED",
  REJECTED = "REJECTED",
  PAUSED = "PAUSED",
  WITHDRAWN = "WITHDRAWN",
}

/** What clients show: the stored status, with APPROVED split by time. */
export enum OfferDisplayStatus {
  DRAFT = "DRAFT",
  PENDING_REVIEW = "PENDING_REVIEW",
  APPROVED = "APPROVED",
  REJECTED = "REJECTED",
  SCHEDULED = "SCHEDULED",
  ACTIVE = "ACTIVE",
  PAUSED = "PAUSED",
  EXPIRED = "EXPIRED",
  WITHDRAWN = "WITHDRAWN",
}

export enum OfferPauseReason {
  VENDOR = "VENDOR",
  ADMIN = "ADMIN",
  /** The product's price no longer equals the reference price the offer was approved with. */
  PRICE_CHANGED = "PRICE_CHANGED",
}

/** V1: a percentage off, or an explicit promotional price (both merchant-funded). */
export enum OfferDiscountType {
  PERCENTAGE = "PERCENTAGE",
  FIXED_PRICE = "FIXED_PRICE",
}

/** Stored ad status. SCHEDULED / LIVE / ENDED are derived from the window on read. */
export enum AdStatus {
  DRAFT = "DRAFT",
  ACTIVE = "ACTIVE",
  PAUSED = "PAUSED",
  ARCHIVED = "ARCHIVED",
}

export enum AdSource {
  PLATFORM = "PLATFORM",
  /** Merchant-created ads may only use Customer-app placements. */
  MERCHANT = "MERCHANT",
}

export enum AdDestinationType {
  NONE = "NONE",
  CAMPAIGN = "CAMPAIGN",
  VENDOR = "VENDOR",
  PRODUCT = "PRODUCT",
  CATEGORY = "CATEGORY",
  /** https only; platform ads only */
  URL = "URL",
}

/** Derived display state of a campaign or an ad. */
export enum ScheduleDisplayStatus {
  DRAFT = "DRAFT",
  SCHEDULED = "SCHEDULED",
  LIVE = "LIVE",
  PAUSED = "PAUSED",
  ENDED = "ENDED",
  ARCHIVED = "ARCHIVED",
}

/** The apps a placement can belong to. */
export enum MarketingApp {
  CUSTOMER = "CUSTOMER",
  VENDOR = "VENDOR",
}

export enum HomeSectionType {
  LOCATION_HEADER = "LOCATION_HEADER",
  SEARCH = "SEARCH",
  BANNER_CAROUSEL = "BANNER_CAROUSEL",
  BANNER = "BANNER",
  CATEGORIES = "CATEGORIES",
  STORES = "STORES",
  PRODUCTS = "PRODUCTS",
  OFFERS = "OFFERS",
  CAMPAIGN = "CAMPAIGN",
}

export enum HomeSectionStyle {
  CAROUSEL = "CAROUSEL",
  GRID = "GRID",
  LIST = "LIST",
  CHIPS = "CHIPS",
}

export enum MarketingEventType {
  IMPRESSION = "IMPRESSION",
  CLICK = "CLICK",
}
