import { useTranslation } from "react-i18next";
import { MarketingMerchantQueryKeys, OfferDisplayStatus } from "@city-market/shared";

export const offerKeys = {
  root: [MarketingMerchantQueryKeys.root] as const,
  campaigns: () => [MarketingMerchantQueryKeys.root, "campaigns"] as const,
  campaign: (id: string) => [MarketingMerchantQueryKeys.root, "campaign", id] as const,
  offers: (filter: string, page: number) => [MarketingMerchantQueryKeys.root, "offers", filter, page] as const,
  offer: (id: string) => [MarketingMerchantQueryKeys.root, "offer", id] as const,
  products: (vendorId: string) => ["vendor-products", "offer-picker", vendorId] as const,
};

export const OFFER_BADGE: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  [OfferDisplayStatus.DRAFT]: "secondary",
  [OfferDisplayStatus.PENDING_REVIEW]: "outline",
  [OfferDisplayStatus.APPROVED]: "default",
  [OfferDisplayStatus.SCHEDULED]: "default",
  [OfferDisplayStatus.ACTIVE]: "default",
  [OfferDisplayStatus.REJECTED]: "destructive",
  [OfferDisplayStatus.PAUSED]: "secondary",
  [OfferDisplayStatus.EXPIRED]: "secondary",
  [OfferDisplayStatus.WITHDRAWN]: "secondary",
};

/** API error code → readable text (offers.errors.*), the generic message otherwise. */
export const useOfferErrorText = () => {
  const { t } = useTranslation();
  return (error: unknown): string => {
    const code = (error as { response?: { data?: { message?: unknown } } } | null)?.response?.data?.message;
    const raw = typeof code === "string" ? code : error instanceof Error ? error.message : "";
    return raw ? t(`offers.errors.${raw}`, { defaultValue: t("offers.errors.generic") }) : t("offers.errors.generic");
  };
};

/** The text in the UI language (Arabic or English), the other one as a fallback. */
export const pickLang = (lang: string, ar: string | null | undefined, en: string | null | undefined) =>
  (lang.startsWith("ar") ? ar || en : en || ar) ?? "";

export const money = (n: number, lang: string) =>
  new Intl.NumberFormat(lang.startsWith("ar") ? "ar-EG" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

export const fmtDateTime = (iso: string | null | undefined, lang: string) => (iso ? new Date(iso).toLocaleString(lang) : "—");

const pad = (n: number) => String(n).padStart(2, "0");
/** ms → the value of an <input type="datetime-local"> in the browser's zone. */
export const toLocalInput = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** datetime-local value (browser zone) → ms; NaN when empty or invalid. */
export const fromLocalInput = (v: string) => (v ? new Date(v).getTime() : NaN);
