import { ClientPlatform } from "../../enums/app-experience.enum.js";
import { HomeSectionStyle, HomeSectionType } from "../../enums/marketing.enum.js";
import { VendorType } from "../../enums/vendor-type.enum.js";
import { isVersionBelowMinimum, parseVersion } from "../app-experience/version.js";
import { findPlacement } from "./placements.js";
import { MarketingApp } from "../../enums/marketing.enum.js";

// The Customer homepage as a list of admin-configured sections (marketing-service stores a
// draft and immutable published versions; both customer clients render the published one).
// Clients MUST skip a section whose type they don't know, so new types never break old builds;
// `visibility.minVersion` keeps a section away from builds that can't render it well.

export interface LocalizedText {
  ar: string;
  en: string;
}

export type StoresSource =
  | { mode: "NEARBY"; radiusKm: number }
  | { mode: "ALL" }
  | { mode: "BY_TYPE"; vendorType: VendorType }
  | { mode: "SELECTED"; vendorIds: string[] };

export type ProductsSource =
  | { mode: "BEST_SELLING"; days: number }
  | { mode: "NEW_ARRIVALS" }
  | { mode: "CATEGORY"; categoryId: string }
  | { mode: "SELECTED"; productIds: string[] };

export type OffersSource = { mode: "ALL_ACTIVE" } | { mode: "CAMPAIGN"; campaignId: string };

export type CategoriesSource = { mode: "ALL" } | { mode: "SELECTED"; categoryIds: string[] };

export type HomeSectionSource =
  | { kind: "NONE" }
  | { kind: "PLACEMENT"; placementKey: string }
  | ({ kind: "CATEGORIES" } & CategoriesSource)
  | ({ kind: "STORES" } & StoresSource)
  | ({ kind: "PRODUCTS" } & ProductsSource)
  | ({ kind: "OFFERS" } & OffersSource)
  | { kind: "CAMPAIGN"; campaignId: string };

export interface HomeSectionVisibility {
  /** Empty or missing = every platform. */
  platforms?: ClientPlatform[];
  /** Minimum app version per mobile platform (web has no version). */
  minVersion?: { android?: string; ios?: string };
  /** ISO-8601; the section shows only inside [startsAt, endsAt). */
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface HomeSection {
  id: string;
  type: HomeSectionType;
  enabled: boolean;
  title: LocalizedText | null;
  style: HomeSectionStyle;
  /** Items to show (the "see all" screen pages beyond it). */
  limit: number;
  source: HomeSectionSource;
  visibility: HomeSectionVisibility;
  /** Show a "see all" link (stores, products, offers). */
  showSeeAll: boolean;
}

export const HOME_LAYOUT_LIMITS = {
  maxSections: 30,
  maxLimit: 30,
  maxIds: 30,
  maxTitle: 80,
  maxRadiusKm: 30,
  maxBestSellingDays: 90,
} as const;

/** Allowed source kind and styles per section type. */
export const HOME_SECTION_RULES: Record<HomeSectionType, { source: HomeSectionSource["kind"]; styles: HomeSectionStyle[]; titled: boolean; single?: boolean }> = {
  [HomeSectionType.LOCATION_HEADER]: { source: "NONE", styles: [HomeSectionStyle.LIST], titled: false, single: true },
  [HomeSectionType.SEARCH]: { source: "NONE", styles: [HomeSectionStyle.LIST], titled: false, single: true },
  [HomeSectionType.BANNER_CAROUSEL]: { source: "PLACEMENT", styles: [HomeSectionStyle.CAROUSEL], titled: false },
  [HomeSectionType.BANNER]: { source: "PLACEMENT", styles: [HomeSectionStyle.LIST, HomeSectionStyle.CAROUSEL], titled: false },
  [HomeSectionType.CATEGORIES]: { source: "CATEGORIES", styles: [HomeSectionStyle.CAROUSEL, HomeSectionStyle.GRID, HomeSectionStyle.CHIPS], titled: true },
  [HomeSectionType.STORES]: { source: "STORES", styles: [HomeSectionStyle.CAROUSEL, HomeSectionStyle.GRID, HomeSectionStyle.LIST], titled: true },
  [HomeSectionType.PRODUCTS]: { source: "PRODUCTS", styles: [HomeSectionStyle.CAROUSEL, HomeSectionStyle.GRID], titled: true },
  [HomeSectionType.OFFERS]: { source: "OFFERS", styles: [HomeSectionStyle.CAROUSEL, HomeSectionStyle.GRID], titled: true },
  [HomeSectionType.CAMPAIGN]: { source: "CAMPAIGN", styles: [HomeSectionStyle.LIST], titled: false },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The source a new section of `type` starts with (editors then let the admin change it). */
export function defaultHomeSectionSource(type: HomeSectionType): HomeSectionSource {
  switch (HOME_SECTION_RULES[type].source) {
    case "PLACEMENT":
      return { kind: "PLACEMENT", placementKey: type === HomeSectionType.BANNER_CAROUSEL ? "CUSTOMER_HOME_HERO" : "CUSTOMER_HOME_INLINE_1" };
    case "CATEGORIES":
      return { kind: "CATEGORIES", mode: "ALL" };
    case "STORES":
      return { kind: "STORES", mode: "NEARBY", radiusKm: 10 };
    case "PRODUCTS":
      return { kind: "PRODUCTS", mode: "BEST_SELLING", days: 30 };
    case "OFFERS":
      return { kind: "OFFERS", mode: "ALL_ACTIVE" };
    case "CAMPAIGN":
      return { kind: "CAMPAIGN", campaignId: "" };
    default:
      return { kind: "NONE" };
  }
}

/** A new, enabled section of `type` with that type's first style; `id` must be a fresh UUID. */
export function newHomeSection(type: HomeSectionType, id: string): HomeSection {
  const rule = HOME_SECTION_RULES[type];
  return {
    id,
    type,
    enabled: true,
    title: rule.titled ? { ar: "", en: "" } : null,
    style: rule.styles[0],
    limit: 10,
    source: defaultHomeSectionSource(type),
    visibility: {},
    showSeeAll: false,
  };
}

/** The source's mode options for a section kind (kinds without modes: none). */
export const HOME_SOURCE_MODES: Partial<Record<HomeSectionSource["kind"], readonly string[]>> = {
  CATEGORIES: ["ALL", "SELECTED"],
  STORES: ["NEARBY", "ALL", "BY_TYPE", "SELECTED"],
  PRODUCTS: ["BEST_SELLING", "NEW_ARRIVALS", "CATEGORY", "SELECTED"],
  OFFERS: ["ALL_ACTIVE", "CAMPAIGN"],
};

/** A source of `kind` switched to `mode`, with that mode's own fields at safe defaults. */
export function homeSourceWithMode(kind: HomeSectionSource["kind"], mode: string): HomeSectionSource {
  const extra: Record<string, unknown> =
    mode === "NEARBY"
      ? { radiusKm: 10 }
      : mode === "BY_TYPE"
        ? { vendorType: VendorType.Supermarket }
        : mode === "BEST_SELLING"
          ? { days: 30 }
          : mode === "SELECTED"
            ? { [kind === "STORES" ? "vendorIds" : kind === "PRODUCTS" ? "productIds" : "categoryIds"]: [] }
            : mode === "CATEGORY"
              ? { categoryId: "" }
              : mode === "CAMPAIGN"
                ? { campaignId: "" }
                : {};
  return { kind, mode, ...extra } as HomeSectionSource;
}

export interface HomeLayoutIssue {
  /** Index of the section, or -1 for the whole layout. */
  index: number;
  field: string;
  code: string;
}

function idList(v: unknown, field: string, index: number, issues: HomeLayoutIssue[]): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > HOME_LAYOUT_LIMITS.maxIds || !v.every((x) => typeof x === "string" && UUID.test(x))) {
    issues.push({ index, field, code: "invalid_id_list" });
    return [];
  }
  return Array.from(new Set(v as string[]));
}

function parseSource(type: HomeSectionType, raw: unknown, index: number, issues: HomeLayoutIssue[]): HomeSectionSource {
  const kind = HOME_SECTION_RULES[type].source;
  const s = isObj(raw) ? raw : {};
  const bad = (field: string, code = "invalid_source") => issues.push({ index, field: `source.${field}`, code });
  switch (kind) {
    case "NONE":
      return { kind: "NONE" };
    case "PLACEMENT": {
      const p = findPlacement(s.placementKey);
      if (!p || p.app !== MarketingApp.CUSTOMER) bad("placementKey", "unknown_placement");
      return { kind, placementKey: String(s.placementKey ?? "") };
    }
    case "CAMPAIGN":
      if (typeof s.campaignId !== "string" || !UUID.test(s.campaignId)) bad("campaignId");
      return { kind, campaignId: String(s.campaignId ?? "") };
    case "CATEGORIES":
      if (s.mode === "SELECTED") return { kind, mode: "SELECTED", categoryIds: idList(s.categoryIds, "source.categoryIds", index, issues) };
      if (s.mode !== "ALL") bad("mode");
      return { kind, mode: "ALL" };
    case "STORES":
      if (s.mode === "NEARBY") {
        const r = Number(s.radiusKm);
        if (!Number.isFinite(r) || r <= 0 || r > HOME_LAYOUT_LIMITS.maxRadiusKm) bad("radiusKm");
        return { kind, mode: "NEARBY", radiusKm: r };
      }
      if (s.mode === "BY_TYPE") {
        if (!(Object.values(VendorType) as string[]).includes(s.vendorType)) bad("vendorType");
        return { kind, mode: "BY_TYPE", vendorType: s.vendorType };
      }
      if (s.mode === "SELECTED") return { kind, mode: "SELECTED", vendorIds: idList(s.vendorIds, "source.vendorIds", index, issues) };
      if (s.mode !== "ALL") bad("mode");
      return { kind, mode: "ALL" };
    case "PRODUCTS":
      if (s.mode === "BEST_SELLING") {
        const d = Number(s.days);
        if (!Number.isInteger(d) || d < 1 || d > HOME_LAYOUT_LIMITS.maxBestSellingDays) bad("days");
        return { kind, mode: "BEST_SELLING", days: d };
      }
      if (s.mode === "CATEGORY") {
        if (typeof s.categoryId !== "string" || !UUID.test(s.categoryId)) bad("categoryId");
        return { kind, mode: "CATEGORY", categoryId: String(s.categoryId ?? "") };
      }
      if (s.mode === "SELECTED") return { kind, mode: "SELECTED", productIds: idList(s.productIds, "source.productIds", index, issues) };
      if (s.mode !== "NEW_ARRIVALS") bad("mode");
      return { kind, mode: "NEW_ARRIVALS" };
    case "OFFERS":
      if (s.mode === "CAMPAIGN") {
        if (typeof s.campaignId !== "string" || !UUID.test(s.campaignId)) bad("campaignId");
        return { kind, mode: "CAMPAIGN", campaignId: String(s.campaignId ?? "") };
      }
      if (s.mode !== "ALL_ACTIVE") bad("mode");
      return { kind, mode: "ALL_ACTIVE" };
  }
}

function parseTitle(raw: unknown, required: boolean, index: number, issues: HomeLayoutIssue[]): LocalizedText | null {
  if (raw === null || raw === undefined) {
    if (required) issues.push({ index, field: "title", code: "title_required" });
    return null;
  }
  if (!isObj(raw)) {
    issues.push({ index, field: "title", code: "invalid_title" });
    return null;
  }
  const ar = typeof raw.ar === "string" ? raw.ar.trim() : "";
  const en = typeof raw.en === "string" ? raw.en.trim() : "";
  if (required && (!ar || !en)) issues.push({ index, field: "title", code: "title_required" });
  if (ar.length > HOME_LAYOUT_LIMITS.maxTitle || en.length > HOME_LAYOUT_LIMITS.maxTitle) issues.push({ index, field: "title", code: "title_too_long" });
  return { ar, en };
}

function parseIso(v: unknown, field: string, index: number, issues: HomeLayoutIssue[]): string | null {
  if (v === null || v === undefined || v === "") return null;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) {
    issues.push({ index, field, code: "invalid_date" });
    return null;
  }
  return new Date(t).toISOString();
}

function parseVisibility(raw: unknown, index: number, issues: HomeLayoutIssue[]): HomeSectionVisibility {
  const v = isObj(raw) ? raw : {};
  const out: HomeSectionVisibility = {};
  if (v.platforms !== undefined && v.platforms !== null) {
    const all = Object.values(ClientPlatform) as string[];
    if (!Array.isArray(v.platforms) || !v.platforms.every((p: unknown) => typeof p === "string" && all.includes(p))) {
      issues.push({ index, field: "visibility.platforms", code: "invalid_platforms" });
    } else if (v.platforms.length > 0) out.platforms = Array.from(new Set(v.platforms as ClientPlatform[]));
  }
  if (isObj(v.minVersion)) {
    const mv: { android?: string; ios?: string } = {};
    for (const p of ["android", "ios"] as const) {
      const x = v.minVersion[p];
      if (x === undefined || x === null || x === "") continue;
      if (!parseVersion(x)) issues.push({ index, field: `visibility.minVersion.${p}`, code: "invalid_version" });
      else mv[p] = String(x);
    }
    if (mv.android || mv.ios) out.minVersion = mv;
  }
  out.startsAt = parseIso(v.startsAt, "visibility.startsAt", index, issues);
  out.endsAt = parseIso(v.endsAt, "visibility.endsAt", index, issues);
  if (out.startsAt && out.endsAt && Date.parse(out.endsAt) <= Date.parse(out.startsAt)) {
    issues.push({ index, field: "visibility.endsAt", code: "window_end_before_start" });
  }
  return out;
}

/**
 * Checks and normalizes a full section list (what the admin saves as the draft). Unknown keys
 * are dropped. Returns every problem found, so the editor can show them all at once.
 */
export function validateHomeSections(input: unknown): { sections: HomeSection[]; issues: HomeLayoutIssue[] } {
  const issues: HomeLayoutIssue[] = [];
  if (!Array.isArray(input)) return { sections: [], issues: [{ index: -1, field: "sections", code: "sections_must_be_an_array" }] };
  if (input.length > HOME_LAYOUT_LIMITS.maxSections) issues.push({ index: -1, field: "sections", code: "too_many_sections" });
  const ids = new Set<string>();
  const singles = new Set<HomeSectionType>();
  const sections: HomeSection[] = [];
  input.slice(0, HOME_LAYOUT_LIMITS.maxSections).forEach((raw, index) => {
    if (!isObj(raw)) {
      issues.push({ index, field: "", code: "invalid_section" });
      return;
    }
    const type = raw.type as HomeSectionType;
    const rule = HOME_SECTION_RULES[type];
    if (!rule) {
      issues.push({ index, field: "type", code: "unknown_section_type" });
      return;
    }
    const id = typeof raw.id === "string" && UUID.test(raw.id) ? raw.id.toLowerCase() : "";
    if (!id) issues.push({ index, field: "id", code: "invalid_id" });
    else if (ids.has(id)) issues.push({ index, field: "id", code: "duplicate_id" });
    ids.add(id);
    if (rule.single) {
      if (singles.has(type)) issues.push({ index, field: "type", code: "section_type_only_once" });
      singles.add(type);
    }
    const style = rule.styles.includes(raw.style) ? (raw.style as HomeSectionStyle) : rule.styles[0];
    if (raw.style !== undefined && !rule.styles.includes(raw.style)) issues.push({ index, field: "style", code: "invalid_style" });
    const limit = raw.limit === undefined ? 10 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > HOME_LAYOUT_LIMITS.maxLimit) issues.push({ index, field: "limit", code: "invalid_limit" });
    sections.push({
      id,
      type,
      enabled: raw.enabled !== false,
      title: rule.titled ? parseTitle(raw.title, true, index, issues) : null,
      style,
      limit: Number.isInteger(limit) ? limit : 10,
      source: parseSource(type, raw.source, index, issues),
      visibility: parseVisibility(raw.visibility, index, issues),
      showSeeAll: raw.showSeeAll === true,
    });
  });
  return { sections, issues };
}

export interface SectionAudience {
  platform: ClientPlatform | null;
  version: string | null;
  now: number;
}

/** Should this client see the section now? Unknown platform/version fail open, like App Experience. */
export function isHomeSectionVisible(section: HomeSection, a: SectionAudience): boolean {
  if (!section.enabled) return false;
  const v = section.visibility ?? {};
  if (v.platforms && v.platforms.length > 0 && a.platform && !v.platforms.includes(a.platform)) return false;
  if (a.platform === ClientPlatform.ANDROID && v.minVersion?.android && isVersionBelowMinimum(a.version, v.minVersion.android)) return false;
  if (a.platform === ClientPlatform.IOS && v.minVersion?.ios && isVersionBelowMinimum(a.version, v.minVersion.ios)) return false;
  if (v.startsAt && a.now < Date.parse(v.startsAt)) return false;
  if (v.endsAt && a.now >= Date.parse(v.endsAt)) return false;
  return true;
}
