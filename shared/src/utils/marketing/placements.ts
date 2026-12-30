import { AdDestinationType, MarketingApp } from "../../enums/marketing.enum.js";

// Image rules per use. Checked by media-service on upload (decoded size and aspect ratio) and
// shown by the admin/vendor clients next to the picker. Aspect ratio = width / height; an
// upload may differ from it by at most `aspectTolerance` (relative), because banners are drawn
// with "cover" cropping into a box of exactly this ratio.
export enum MarketingImagePurpose {
  HERO_BANNER = "HERO_BANNER",
  STRIP_BANNER = "STRIP_BANNER",
  CAMPAIGN_BANNER = "CAMPAIGN_BANNER",
  OFFER_IMAGE = "OFFER_IMAGE",
  ANNOUNCEMENT_IMAGE = "ANNOUNCEMENT_IMAGE",
}

export interface MarketingImageRule {
  aspectRatio: number;
  /** "16:9", for display */
  aspectLabel: string;
  minWidth: number;
  minHeight: number;
  recommendedWidth: number;
  recommendedHeight: number;
  aspectTolerance: number;
}

export const MARKETING_IMAGE_RULES: Record<MarketingImagePurpose, MarketingImageRule> = {
  [MarketingImagePurpose.HERO_BANNER]: { aspectRatio: 16 / 9, aspectLabel: "16:9", minWidth: 960, minHeight: 540, recommendedWidth: 1600, recommendedHeight: 900, aspectTolerance: 0.1 },
  [MarketingImagePurpose.STRIP_BANNER]: { aspectRatio: 3, aspectLabel: "3:1", minWidth: 900, minHeight: 300, recommendedWidth: 1500, recommendedHeight: 500, aspectTolerance: 0.1 },
  [MarketingImagePurpose.CAMPAIGN_BANNER]: { aspectRatio: 16 / 9, aspectLabel: "16:9", minWidth: 960, minHeight: 540, recommendedWidth: 1600, recommendedHeight: 900, aspectTolerance: 0.1 },
  [MarketingImagePurpose.OFFER_IMAGE]: { aspectRatio: 1, aspectLabel: "1:1", minWidth: 600, minHeight: 600, recommendedWidth: 1000, recommendedHeight: 1000, aspectTolerance: 0.1 },
  [MarketingImagePurpose.ANNOUNCEMENT_IMAGE]: { aspectRatio: 16 / 9, aspectLabel: "16:9", minWidth: 960, minHeight: 540, recommendedWidth: 1600, recommendedHeight: 900, aspectTolerance: 0.15 },
};

export const MARKETING_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export const isMarketingImagePurpose = (v: unknown): v is MarketingImagePurpose =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(MARKETING_IMAGE_RULES, v);

/** null = the image fits the rule; otherwise the error code (i18n key). */
export function checkMarketingImage(purpose: MarketingImagePurpose, width: number, height: number): "image_too_small" | "image_aspect_ratio_mismatch" | null {
  const rule = MARKETING_IMAGE_RULES[purpose];
  if (width < rule.minWidth || height < rule.minHeight) return "image_too_small";
  const ratio = width / height;
  if (Math.abs(ratio - rule.aspectRatio) / rule.aspectRatio > rule.aspectTolerance) return "image_aspect_ratio_mismatch";
  return null;
}

// Ad placements. Code-defined, because a placement only exists where a client renders it; the
// admin can enable/disable one and change its item limit (stored in marketing_db), never add one.
// A homepage BANNER / BANNER_CAROUSEL section shows the ads of the placement it names, so the
// admin decides WHERE on the homepage each placement appears through the homepage layout.
export interface PlacementDefinition {
  key: string;
  app: MarketingApp;
  purpose: MarketingImagePurpose;
  /** Default and upper bound of the admin-set item limit. */
  defaultMaxItems: number;
  maxItemsLimit: number;
  destinations: readonly AdDestinationType[];
  /** May merchant-created ads use it? Only Customer-app placements ever may (approved rule). */
  allowMerchant: boolean;
  descriptionEn: string;
  descriptionAr: string;
}

const CUSTOMER_DESTINATIONS = [
  AdDestinationType.NONE,
  AdDestinationType.CAMPAIGN,
  AdDestinationType.VENDOR,
  AdDestinationType.PRODUCT,
  AdDestinationType.CATEGORY,
  AdDestinationType.URL,
] as const;

export const AD_PLACEMENTS: readonly PlacementDefinition[] = [
  {
    key: "CUSTOMER_HOME_HERO",
    app: MarketingApp.CUSTOMER,
    purpose: MarketingImagePurpose.HERO_BANNER,
    defaultMaxItems: 5,
    maxItemsLimit: 10,
    destinations: CUSTOMER_DESTINATIONS,
    allowMerchant: true,
    descriptionEn: "Customer home: main banner carousel",
    descriptionAr: "الصفحة الرئيسية للعميل: شريط الإعلانات الرئيسي",
  },
  ...[1, 2, 3].map(
    (n): PlacementDefinition => ({
      key: `CUSTOMER_HOME_INLINE_${n}`,
      app: MarketingApp.CUSTOMER,
      purpose: MarketingImagePurpose.STRIP_BANNER,
      defaultMaxItems: 3,
      maxItemsLimit: 5,
      destinations: CUSTOMER_DESTINATIONS,
      allowMerchant: true,
      descriptionEn: `Customer home: inline banner ${n}`,
      descriptionAr: `الصفحة الرئيسية للعميل: إعلان داخلي ${n}`,
    }),
  ),
  {
    key: "VENDOR_DASHBOARD_BANNER",
    app: MarketingApp.VENDOR,
    purpose: MarketingImagePurpose.STRIP_BANNER,
    defaultMaxItems: 3,
    maxItemsLimit: 5,
    destinations: [AdDestinationType.NONE, AdDestinationType.CAMPAIGN, AdDestinationType.URL],
    allowMerchant: false,
    descriptionEn: "Vendor dashboard banner (platform announcements and campaign invitations)",
    descriptionAr: "إعلان لوحة التاجر (إعلانات المنصة ودعوات الحملات)",
  },
];

export const findPlacement = (key: unknown): PlacementDefinition | undefined =>
  typeof key === "string" ? AD_PLACEMENTS.find((p) => p.key === key) : undefined;
