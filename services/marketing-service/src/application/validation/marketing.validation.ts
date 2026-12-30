import {
  AdDestinationType,
  AdSource,
  MarketingEventType,
  AppError,
  CampaignOfferKind,
  findPlacement,
  MARKETING_LIMITS,
  OfferDiscountType,
  validateHomeSections,
  VendorType,
} from "@city-market/shared";
import { AdFields, CampaignFields } from "../../core/entities/marketing.entity";

// Input rules for the marketing API. Pure: no I/O, no clock (time rules that need "now" live
// in the services). Every failure is a 400 with a stable snake_case code; input values are
// never echoed back.

const bad = (code: string) => new AppError(400, code);
type Body = Record<string, unknown>;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Admin uploads (public) */
export const MARKETING_IMAGE_KEY_RE = /^marketing\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/i;
/** Merchant uploads (private), owner id in the key */
export const OFFER_IMAGE_KEY_RE = /^offer-images\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/i;

export const MARKETING_LIMITS_API = {
  shortText: 160,
  longText: 4000,
  noteMin: 5,
  noteMax: 1000,
  idListMax: 200,
  listLimitDefault: 50,
  listLimitMax: 200,
  listOffsetMax: 100_000,
  priorityMin: -1000,
  priorityMax: 1000,
  maxProductsPerVendor: 500,
  earliestInstant: Date.parse("2000-01-01T00:00:00Z"),
  latestInstant: Date.parse("2038-01-19T03:14:07Z"),
} as const;
const L = MARKETING_LIMITS_API;

export const asBody = (raw: unknown): Body => {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("invalid_body");
  return raw as Body;
};

const snake = (f: string) => f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export function text(b: Body, field: string, max: number, required = false): string | null {
  const v = b[field];
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
    if (required) throw bad(`${snake(field)}_required`);
    return null;
  }
  if (typeof v !== "string") throw bad(`invalid_${snake(field)}`);
  const t = v.trim();
  if (t.length > max) throw bad(`${snake(field)}_too_long`);
  return t;
}

/** ISO-8601 with an explicit zone (Z or ±hh:mm) → epoch ms, whole seconds (TIMESTAMP precision). */
export function instant(b: Body, field: string, required = true): number | null {
  const v = b[field];
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`${snake(field)}_required`);
    return null;
  }
  if (typeof v !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/i.test(v.trim())) throw bad(`invalid_${snake(field)}`);
  const t = Date.parse(v);
  if (!Number.isFinite(t) || t < L.earliestInstant || t > L.latestInstant) throw bad(`invalid_${snake(field)}`);
  return Math.floor(t / 1000) * 1000;
}

const bool = (b: Body, field: string, dflt: boolean): boolean => {
  const v = b[field];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "boolean") throw bad(`invalid_${snake(field)}`);
  return v;
};

const number = (b: Body, field: string, opts: { min: number; max: number; integer?: boolean; dflt?: number | null }): number | null => {
  const v = b[field];
  if (v === undefined || v === null || v === "") {
    if (opts.dflt !== undefined) return opts.dflt;
    throw bad(`${snake(field)}_required`);
  }
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < opts.min || n > opts.max || (opts.integer && !Number.isInteger(n))) throw bad(`invalid_${snake(field)}`);
  return n;
};

const idList = (b: Body, field: string): string[] => {
  const v = b[field];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > L.idListMax || !v.every((x) => typeof x === "string" && UUID_RE.test(x))) throw bad(`invalid_${snake(field)}`);
  return Array.from(new Set((v as string[]).map((x) => x.toLowerCase())));
};

export const uuidParam = (v: unknown, code = "invalid_id"): string => {
  if (typeof v !== "string" || !UUID_RE.test(v)) throw bad(code);
  return v.toLowerCase();
};

export const expectedRevision = (b: Body): number => {
  const v = b.expectedRevision;
  if (v === undefined || v === null) throw bad("expected_revision_required");
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw bad("invalid_expected_revision");
  return v;
};

export function listParams(q: Record<string, unknown>): { limit: number; offset: number } {
  const limit = q.limit === undefined ? L.listLimitDefault : Number(q.limit);
  const offset = q.offset === undefined ? 0 : Number(q.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > L.listLimitMax) throw bad("invalid_limit");
  if (!Number.isInteger(offset) || offset < 0 || offset > L.listOffsetMax) throw bad("invalid_offset");
  return { limit, offset };
}

export function enumValue<T extends string>(v: unknown, values: readonly T[], code: string): T | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !values.includes(v as T)) throw bad(code);
  return v as T;
}

const imageKey = (b: Body, field: string, re: RegExp, required: boolean): string | null => {
  const v = b[field];
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`${snake(field)}_required`);
    return null;
  }
  if (typeof v !== "string" || !re.test(v)) throw bad(`invalid_${snake(field)}`);
  return v;
};

/** Optional review / decision note. */
export function note(b: Body, required: boolean): string | null {
  const n = text(b, "note", L.noteMax, required);
  if (required && n !== null && n.replace(/[^\p{L}\p{N}]/gu, "").length < L.noteMin) throw bad("note_too_short");
  return n;
}

// ── campaigns ──

export function campaignFields(raw: unknown): CampaignFields {
  const b = asBody(raw);
  const offerKind = enumValue(b.offerKind, Object.values(CampaignOfferKind), "invalid_offer_kind") ?? CampaignOfferKind.STANDARD;
  const startsAt = instant(b, "startsAt") as number;
  const endsAt = instant(b, "endsAt") as number;
  const participationDeadline = instant(b, "participationDeadline") as number;
  if (endsAt <= startsAt) throw bad("window_end_before_start");
  if (participationDeadline > endsAt) throw bad("participation_deadline_after_end");
  const maxDiscountPct = number(b, "maxDiscountPct", { min: MARKETING_LIMITS.minDiscountPct, max: MARKETING_LIMITS.maxDiscountPct }) as number;
  const minDiscountPct = number(b, "minDiscountPct", { min: MARKETING_LIMITS.minDiscountPct, max: MARKETING_LIMITS.maxDiscountPct, dflt: MARKETING_LIMITS.minDiscountPct }) as number;
  if (minDiscountPct > maxDiscountPct) throw bad("min_discount_above_max");
  const types = b.eligibleVendorTypes;
  const allTypes = Object.values(VendorType) as string[];
  if (types !== undefined && types !== null && (!Array.isArray(types) || !types.every((t) => typeof t === "string" && allTypes.includes(t)))) {
    throw bad("invalid_eligible_vendor_types");
  }
  return {
    titleAr: text(b, "titleAr", L.shortText, true) as string,
    titleEn: text(b, "titleEn", L.shortText, true) as string,
    descriptionAr: text(b, "descriptionAr", L.longText),
    descriptionEn: text(b, "descriptionEn", L.longText),
    objectivesAr: text(b, "objectivesAr", L.longText),
    objectivesEn: text(b, "objectivesEn", L.longText),
    instructionsAr: text(b, "instructionsAr", L.longText),
    instructionsEn: text(b, "instructionsEn", L.longText),
    termsAr: text(b, "termsAr", L.longText),
    termsEn: text(b, "termsEn", L.longText),
    benefitsAr: text(b, "benefitsAr", L.longText),
    benefitsEn: text(b, "benefitsEn", L.longText),
    bannerImageKey: imageKey(b, "bannerImageKey", MARKETING_IMAGE_KEY_RE, false),
    offerKind,
    startsAt,
    endsAt,
    participationDeadline,
    minDiscountPct,
    maxDiscountPct,
    maxProductsPerVendor: number(b, "maxProductsPerVendor", { min: 1, max: L.maxProductsPerVendor, integer: true, dflt: null }),
    eligibleVendorTypes: Array.from(new Set((types as string[] | undefined) ?? [])),
    eligibleVendorIds: idList(b, "eligibleVendorIds"),
    eligibleCategoryIds: idList(b, "eligibleCategoryIds"),
    customerVisible: bool(b, "customerVisible", true),
    featured: bool(b, "featured", false),
  };
}

// ── ads ──

export function adFields(raw: unknown): Omit<AdFields, "source" | "vendorId"> {
  const b = asBody(raw);
  const placement = findPlacement(b.placementKey);
  if (!placement) throw bad("unknown_placement");
  const destinationType = enumValue(b.destinationType, Object.values(AdDestinationType), "invalid_destination_type") ?? AdDestinationType.NONE;
  if (!placement.destinations.includes(destinationType)) throw bad("destination_not_allowed_for_placement");
  let destinationRef: string | null = null;
  if (destinationType === AdDestinationType.URL) {
    const url = text(b, "destinationRef", 512, true) as string;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw bad("invalid_destination_ref");
    }
    if (parsed.protocol !== "https:") throw bad("destination_url_must_be_https");
    destinationRef = parsed.toString();
  } else if (destinationType !== AdDestinationType.NONE) {
    destinationRef = uuidParam(b.destinationRef, "invalid_destination_ref");
  }
  const startsAt = instant(b, "startsAt") as number;
  const endsAt = instant(b, "endsAt", false);
  if (endsAt !== null && endsAt <= startsAt) throw bad("window_end_before_start");
  const campaignId = b.campaignId === undefined || b.campaignId === null || b.campaignId === "" ? null : uuidParam(b.campaignId, "invalid_campaign_id");
  return {
    campaignId,
    placementKey: placement.key,
    titleAr: text(b, "titleAr", 120),
    titleEn: text(b, "titleEn", 120),
    subtitleAr: text(b, "subtitleAr", 200),
    subtitleEn: text(b, "subtitleEn", 200),
    imageKey: imageKey(b, "imageKey", MARKETING_IMAGE_KEY_RE, true) as string,
    imageWidth: number(b, "imageWidth", { min: 1, max: 20000, integer: true, dflt: null }),
    imageHeight: number(b, "imageHeight", { min: 1, max: 20000, integer: true, dflt: null }),
    destinationType,
    destinationRef,
    startsAt,
    endsAt,
    priority: number(b, "priority", { min: L.priorityMin, max: L.priorityMax, integer: true, dflt: 0 }) as number,
  };
}

export function placementPatch(raw: unknown, maxItemsLimit: number): { isEnabled: boolean | undefined; maxItems: number | undefined; expectedRevision: number } {
  const b = asBody(raw);
  const isEnabled = b.isEnabled === undefined ? undefined : bool(b, "isEnabled", true);
  const maxItems = b.maxItems === undefined ? undefined : (number(b, "maxItems", { min: 1, max: maxItemsLimit, integer: true }) as number);
  if (isEnabled === undefined && maxItems === undefined) throw bad("nothing_to_update");
  return { isEnabled, maxItems, expectedRevision: expectedRevision(b) };
}

// ── offers (merchant input) ──

export interface OfferInput {
  campaignId: string;
  startsAt: number;
  endsAt: number;
  titleAr: string | null;
  titleEn: string | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  imageKey: string | null;
  items: Array<{ vendorProductId: string; discountType: OfferDiscountType; value: number }>;
}

export function offerInput(raw: unknown): OfferInput {
  const b = asBody(raw);
  const startsAt = instant(b, "startsAt") as number;
  const endsAt = instant(b, "endsAt") as number;
  if (endsAt <= startsAt) throw bad("window_end_before_start");
  const items = b.items;
  if (!Array.isArray(items) || items.length === 0) throw bad("offer_items_required");
  if (items.length > MARKETING_LIMITS.maxItemsPerOffer) throw bad("too_many_offer_items");
  const seen = new Set<string>();
  const parsed = items.map((it) => {
    const i = asBody(it);
    const vendorProductId = uuidParam(i.vendorProductId, "invalid_vendor_product_id");
    if (seen.has(vendorProductId)) throw bad("duplicate_offer_item");
    seen.add(vendorProductId);
    const discountType = enumValue(i.discountType, Object.values(OfferDiscountType), "invalid_discount_type");
    if (!discountType) throw bad("discount_type_required");
    const value = number(i, "value", { min: 0.01, max: 1_000_000 }) as number;
    return { vendorProductId, discountType, value };
  });
  return {
    campaignId: uuidParam(b.campaignId, "invalid_campaign_id"),
    startsAt,
    endsAt,
    titleAr: text(b, "titleAr", L.shortText),
    titleEn: text(b, "titleEn", L.shortText),
    descriptionAr: text(b, "descriptionAr", L.longText),
    descriptionEn: text(b, "descriptionEn", L.longText),
    imageKey: imageKey(b, "imageKey", OFFER_IMAGE_KEY_RE, false),
    items: parsed,
  };
}

// ── homepage layout ──

export function homeDraft(raw: unknown) {
  const b = asBody(raw);
  const { sections, issues } = validateHomeSections(b.sections);
  if (issues.length > 0) {
    const err: any = bad("invalid_home_layout");
    // Field paths and codes only (no input values), so the editor can point at each problem
    err.details = issues;
    throw err;
  }
  return { sections, expectedRevision: expectedRevision(b) };
}

/** Full ad input: the admin form, including who the ad is for. */
export function adInput(raw: unknown): AdFields {
  const b = asBody(raw);
  const source = enumValue(b.source, Object.values(AdSource), "invalid_source") ?? AdSource.PLATFORM;
  const vendorId = b.vendorId === undefined || b.vendorId === null || b.vendorId === "" ? null : uuidParam(b.vendorId, "invalid_vendor_id");
  return { ...adFields(b), source, vendorId };
}

// ── analytics events (customer clients) ──

export const STATS_LIMITS = { maxEvents: 50 } as const;

export interface StatEventInput {
  type: MarketingEventType;
  entityType: "AD" | "OFFER" | "CAMPAIGN";
  entityId: string;
  placementKey: string;
}

/** Malformed events are dropped (analytics never fails a client); the batch must be an array. */
export function statEvents(raw: unknown): StatEventInput[] {
  const b = asBody(raw);
  if (!Array.isArray(b.events)) throw bad("events_required");
  if (b.events.length > STATS_LIMITS.maxEvents) throw bad("too_many_events");
  const out: StatEventInput[] = [];
  for (const e of b.events) {
    if (typeof e !== "object" || e === null) continue;
    const x = e as Body;
    if (!Object.values(MarketingEventType).includes(x.type as MarketingEventType)) continue;
    if (!["AD", "OFFER", "CAMPAIGN"].includes(x.entityType as string)) continue;
    if (typeof x.entityId !== "string" || !UUID_RE.test(x.entityId)) continue;
    const placement = typeof x.placementKey === "string" && /^[A-Z0-9_]{1,64}$/.test(x.placementKey) ? x.placementKey : "-";
    out.push({ type: x.type as MarketingEventType, entityType: x.entityType as StatEventInput["entityType"], entityId: x.entityId.toLowerCase(), placementKey: placement });
  }
  return out;
}

export function dateParam(v: unknown, code: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`))) throw bad(code);
  return v;
}
