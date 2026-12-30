import { PoolConnection, RowDataPacket } from "mysql2/promise";
import { AdStatus, CampaignStatus, HomeSection, OfferStatus } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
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
} from "../../core/entities/marketing.entity";
import { AdFilter, CampaignFilter, IMarketingRepository, MarketingTx, OfferEdit, OfferFilter, OfferStateChange, Page } from "../../core/interfaces/marketing.repository";
import { AuditEntry } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { msFromSeconds, runUtcTransaction, secondsFromMs } from "../database/utc-transaction";
import { toAudit } from "./app-experience-admin.repository";

// MySQL side of the marketing platform. Instants: UNIX_TIMESTAMP() on read, FROM_UNIXTIME()
// on write, always inside a UTC session (runUtcTransaction for writes; reads only compare
// instants through UNIX_TIMESTAMP, which doesn't depend on the session zone).

const parseJson = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
};
const num = (v: unknown): number => Number(v);
const ms = (v: unknown): number => msFromSeconds(v) as number;
const msOrNull = (v: unknown): number | null => msFromSeconds(v);
const secs = (v: number | null): number | null => secondsFromMs(v);

const CAMPAIGN_COLUMNS = `id, title_ar, title_en, description_ar, description_en, objectives_ar, objectives_en, instructions_ar,
  instructions_en, terms_ar, terms_en, benefits_ar, benefits_en, banner_image_key, offer_kind,
  UNIX_TIMESTAMP(starts_at) AS starts_at_s, UNIX_TIMESTAMP(ends_at) AS ends_at_s, UNIX_TIMESTAMP(participation_deadline) AS deadline_s,
  min_discount_pct, max_discount_pct, max_products_per_vendor, eligible_vendor_types, eligible_vendor_ids, eligible_category_ids,
  customer_visible, featured, status, revision, UNIX_TIMESTAMP(published_at) AS published_at_s, created_by, updated_by,
  UNIX_TIMESTAMP(created_at) AS created_at_s, UNIX_TIMESTAMP(updated_at) AS updated_at_s`;

const toCampaign = (r: RowDataPacket): Campaign => ({
  id: r.id,
  titleAr: r.title_ar,
  titleEn: r.title_en,
  descriptionAr: r.description_ar ?? null,
  descriptionEn: r.description_en ?? null,
  objectivesAr: r.objectives_ar ?? null,
  objectivesEn: r.objectives_en ?? null,
  instructionsAr: r.instructions_ar ?? null,
  instructionsEn: r.instructions_en ?? null,
  termsAr: r.terms_ar ?? null,
  termsEn: r.terms_en ?? null,
  benefitsAr: r.benefits_ar ?? null,
  benefitsEn: r.benefits_en ?? null,
  bannerImageKey: r.banner_image_key ?? null,
  offerKind: r.offer_kind,
  startsAt: ms(r.starts_at_s),
  endsAt: ms(r.ends_at_s),
  participationDeadline: ms(r.deadline_s),
  minDiscountPct: num(r.min_discount_pct),
  maxDiscountPct: num(r.max_discount_pct),
  maxProductsPerVendor: r.max_products_per_vendor === null ? null : num(r.max_products_per_vendor),
  eligibleVendorTypes: parseJson<string[]>(r.eligible_vendor_types, []),
  eligibleVendorIds: parseJson<string[]>(r.eligible_vendor_ids, []),
  eligibleCategoryIds: parseJson<string[]>(r.eligible_category_ids, []),
  customerVisible: Boolean(r.customer_visible),
  featured: Boolean(r.featured),
  status: r.status as CampaignStatus,
  revision: num(r.revision),
  publishedAt: msOrNull(r.published_at_s),
  createdBy: r.created_by,
  updatedBy: r.updated_by ?? null,
  createdAt: ms(r.created_at_s),
  updatedAt: ms(r.updated_at_s),
});

const campaignValues = (f: CampaignFields) => [
  f.titleAr,
  f.titleEn,
  f.descriptionAr,
  f.descriptionEn,
  f.objectivesAr,
  f.objectivesEn,
  f.instructionsAr,
  f.instructionsEn,
  f.termsAr,
  f.termsEn,
  f.benefitsAr,
  f.benefitsEn,
  f.bannerImageKey,
  f.offerKind,
  secs(f.startsAt),
  secs(f.endsAt),
  secs(f.participationDeadline),
  f.minDiscountPct,
  f.maxDiscountPct,
  f.maxProductsPerVendor,
  JSON.stringify(f.eligibleVendorTypes),
  JSON.stringify(f.eligibleVendorIds),
  JSON.stringify(f.eligibleCategoryIds),
  f.customerVisible,
  f.featured,
];

const CAMPAIGN_SET = `title_ar = ?, title_en = ?, description_ar = ?, description_en = ?, objectives_ar = ?, objectives_en = ?,
  instructions_ar = ?, instructions_en = ?, terms_ar = ?, terms_en = ?, benefits_ar = ?, benefits_en = ?, banner_image_key = ?,
  offer_kind = ?, starts_at = FROM_UNIXTIME(?), ends_at = FROM_UNIXTIME(?), participation_deadline = FROM_UNIXTIME(?),
  min_discount_pct = ?, max_discount_pct = ?, max_products_per_vendor = ?, eligible_vendor_types = ?, eligible_vendor_ids = ?,
  eligible_category_ids = ?, customer_visible = ?, featured = ?`;

const AD_COLUMNS = `id, source, vendor_id, campaign_id, placement_key, title_ar, title_en, subtitle_ar, subtitle_en, image_key, image_width,
  image_height, destination_type, destination_ref, UNIX_TIMESTAMP(starts_at) AS starts_at_s, UNIX_TIMESTAMP(ends_at) AS ends_at_s,
  priority, status, revision, created_by, updated_by, UNIX_TIMESTAMP(created_at) AS created_at_s, UNIX_TIMESTAMP(updated_at) AS updated_at_s`;

const toAd = (r: RowDataPacket): Ad => ({
  id: r.id,
  source: r.source,
  vendorId: r.vendor_id ?? null,
  campaignId: r.campaign_id ?? null,
  placementKey: r.placement_key,
  titleAr: r.title_ar ?? null,
  titleEn: r.title_en ?? null,
  subtitleAr: r.subtitle_ar ?? null,
  subtitleEn: r.subtitle_en ?? null,
  imageKey: r.image_key,
  imageWidth: r.image_width === null ? null : num(r.image_width),
  imageHeight: r.image_height === null ? null : num(r.image_height),
  destinationType: r.destination_type,
  destinationRef: r.destination_ref ?? null,
  startsAt: ms(r.starts_at_s),
  endsAt: msOrNull(r.ends_at_s),
  priority: num(r.priority),
  status: r.status as AdStatus,
  revision: num(r.revision),
  createdBy: r.created_by,
  updatedBy: r.updated_by ?? null,
  createdAt: ms(r.created_at_s),
  updatedAt: ms(r.updated_at_s),
});

const adValues = (f: AdFields) => [
  f.source,
  f.vendorId,
  f.campaignId,
  f.placementKey,
  f.titleAr,
  f.titleEn,
  f.subtitleAr,
  f.subtitleEn,
  f.imageKey,
  f.imageWidth,
  f.imageHeight,
  f.destinationType,
  f.destinationRef,
  secs(f.startsAt),
  secs(f.endsAt),
  f.priority,
];

const AD_SET = `source = ?, vendor_id = ?, campaign_id = ?, placement_key = ?, title_ar = ?, title_en = ?, subtitle_ar = ?, subtitle_en = ?,
  image_key = ?, image_width = ?, image_height = ?, destination_type = ?, destination_ref = ?, starts_at = FROM_UNIXTIME(?),
  ends_at = FROM_UNIXTIME(?), priority = ?`;

const OFFER_COLUMNS = `o.id, o.campaign_id, o.vendor_id, o.vendor_user_id, o.status, o.revision, UNIX_TIMESTAMP(o.starts_at) AS starts_at_s,
  UNIX_TIMESTAMP(o.ends_at) AS ends_at_s, o.title_ar, o.title_en, o.description_ar, o.description_en, o.image_key, o.public_image_key,
  o.pause_reason, o.review_note, o.reviewed_by, UNIX_TIMESTAMP(o.reviewed_at) AS reviewed_at_s, UNIX_TIMESTAMP(o.submitted_at) AS submitted_at_s,
  UNIX_TIMESTAMP(o.created_at) AS created_at_s, UNIX_TIMESTAMP(o.updated_at) AS updated_at_s`;

const toOffer = (r: RowDataPacket, items: OfferItem[]): Offer => ({
  id: r.id,
  campaignId: r.campaign_id,
  vendorId: r.vendor_id,
  vendorUserId: r.vendor_user_id,
  status: r.status as OfferStatus,
  revision: num(r.revision),
  startsAt: ms(r.starts_at_s),
  endsAt: ms(r.ends_at_s),
  titleAr: r.title_ar ?? null,
  titleEn: r.title_en ?? null,
  descriptionAr: r.description_ar ?? null,
  descriptionEn: r.description_en ?? null,
  imageKey: r.image_key ?? null,
  publicImageKey: r.public_image_key ?? null,
  pauseReason: r.pause_reason ?? null,
  reviewNote: r.review_note ?? null,
  reviewedBy: r.reviewed_by ?? null,
  reviewedAt: msOrNull(r.reviewed_at_s),
  submittedAt: msOrNull(r.submitted_at_s),
  createdAt: ms(r.created_at_s),
  updatedAt: ms(r.updated_at_s),
  items,
});

const toItem = (r: RowDataPacket): OfferItem => ({
  id: r.id,
  vendorProductId: r.vendor_product_id,
  productName: r.product_name,
  globalCategoryId: r.global_category_id ?? null,
  measurementType: r.measurement_type,
  discountType: r.discount_type,
  discountValue: num(r.discount_value),
  referencePrice: num(r.reference_price),
  salePrice: num(r.sale_price),
  discountPct: num(r.discount_pct),
});

const ITEM_COLUMNS = `id, offer_id, vendor_product_id, product_name, global_category_id, measurement_type, discount_type, discount_value,
  reference_price, sale_price, discount_pct`;

type Queryable = Pick<PoolConnection, "query">;

async function loadItems(q: Queryable, offerIds: string[]): Promise<Map<string, OfferItem[]>> {
  const map = new Map<string, OfferItem[]>();
  if (offerIds.length === 0) return map;
  const [rows] = await q.query<RowDataPacket[]>(`SELECT ${ITEM_COLUMNS} FROM offer_items WHERE offer_id IN (?) ORDER BY product_name, id`, [offerIds]);
  for (const r of rows) {
    const list = map.get(r.offer_id) ?? [];
    list.push(toItem(r));
    map.set(r.offer_id, list);
  }
  return map;
}

async function loadOffers(q: Queryable, where: string, params: unknown[], suffix = ""): Promise<Offer[]> {
  const [rows] = await q.query<RowDataPacket[]>(`SELECT ${OFFER_COLUMNS} FROM offers o WHERE ${where} ${suffix}`, params);
  const items = await loadItems(
    q,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toOffer(r, items.get(r.id) ?? []));
}

const toPlacement = (r: RowDataPacket): PlacementSettings => ({
  placementKey: r.placement_key,
  isEnabled: Boolean(r.is_enabled),
  maxItems: num(r.max_items),
  revision: num(r.revision),
  updatedBy: r.updated_by ?? null,
});

const toLayout = (r: RowDataPacket): HomeLayout => ({
  appKey: r.app_key,
  draftSections: parseJson<HomeSection[]>(r.draft_sections, []),
  draftRevision: num(r.draft_revision),
  publishedVersion: r.published_version === null ? null : num(r.published_version),
  updatedBy: r.updated_by ?? null,
  updatedAt: msOrNull(r.updated_at_s),
});

const insertItems = async (conn: Queryable, offerId: string, items: OfferItem[]) => {
  for (const i of items) {
    await conn.query(
      `INSERT INTO offer_items (${ITEM_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [i.id, offerId, i.vendorProductId, i.productName, i.globalCategoryId, i.measurementType, i.discountType, i.discountValue, i.referencePrice, i.salePrice, i.discountPct],
    );
  }
};

// Live = still counts against "one offer per product at a time" and the per-vendor limit
const LIVE_STATUSES = [OfferStatus.PENDING_REVIEW, OfferStatus.APPROVED, OfferStatus.PAUSED];

class MySqlMarketingTx implements MarketingTx {
  constructor(private readonly conn: PoolConnection) {}

  async ensurePlacements(defaults: Array<{ key: string; maxItems: number }>): Promise<void> {
    for (const d of defaults) {
      await this.conn.query(`INSERT IGNORE INTO ad_placements (placement_key, max_items) VALUES (?, ?)`, [d.key, d.maxItems]);
    }
  }

  async lockPlacement(key: string): Promise<PlacementSettings | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT * FROM ad_placements WHERE placement_key = ? FOR UPDATE`, [key]);
    return rows[0] ? toPlacement(rows[0]) : null;
  }

  async updatePlacement(key: string, isEnabled: boolean, maxItems: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE ad_placements SET is_enabled = ?, max_items = ?, revision = revision + 1, updated_by = ? WHERE placement_key = ?`, [
      isEnabled,
      maxItems,
      actorUserId,
      key,
    ]);
  }

  async lockCampaign(id: string): Promise<Campaign | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = ? FOR UPDATE`, [id]);
    return rows[0] ? toCampaign(rows[0]) : null;
  }

  async insertCampaign(id: string, f: CampaignFields, actorUserId: string): Promise<void> {
    await this.conn.query(`INSERT INTO campaigns SET id = ?, ${CAMPAIGN_SET}, created_by = ?`, [id, ...campaignValues(f), actorUserId]);
  }

  async updateCampaign(id: string, f: CampaignFields, revision: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE campaigns SET ${CAMPAIGN_SET}, revision = ?, updated_by = ? WHERE id = ?`, [...campaignValues(f), revision, actorUserId, id]);
  }

  async setCampaignStatus(id: string, status: CampaignStatus, revision: number, actorUserId: string, publishedAtMs?: number): Promise<void> {
    await this.conn.query(
      `UPDATE campaigns SET status = ?, revision = ?, updated_by = ?, published_at = COALESCE(published_at, FROM_UNIXTIME(?)) WHERE id = ?`,
      [status, revision, actorUserId, publishedAtMs === undefined ? null : secs(publishedAtMs), id],
    );
  }

  async lockAd(id: string): Promise<Ad | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT ${AD_COLUMNS} FROM ads WHERE id = ? FOR UPDATE`, [id]);
    return rows[0] ? toAd(rows[0]) : null;
  }

  async insertAd(id: string, f: AdFields, actorUserId: string): Promise<void> {
    await this.conn.query(`INSERT INTO ads SET id = ?, ${AD_SET}, created_by = ?`, [id, ...adValues(f), actorUserId]);
  }

  async updateAd(id: string, f: AdFields, revision: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE ads SET ${AD_SET}, revision = ?, updated_by = ? WHERE id = ?`, [...adValues(f), revision, actorUserId, id]);
  }

  async setAdStatus(id: string, status: AdStatus, revision: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE ads SET status = ?, revision = ?, updated_by = ? WHERE id = ?`, [status, revision, actorUserId, id]);
  }

  async lockOffer(id: string): Promise<Offer | null> {
    const [offer] = await loadOffers(this.conn, `o.id = ?`, [id], "FOR UPDATE");
    return offer ?? null;
  }

  async insertOffer(o: Parameters<MarketingTx["insertOffer"]>[0], items: OfferItem[]): Promise<void> {
    await this.conn.query(
      `INSERT INTO offers (id, campaign_id, vendor_id, vendor_user_id, status, revision, starts_at, ends_at, title_ar, title_en,
         description_ar, description_en, image_key)
       VALUES (?, ?, ?, ?, ?, ?, FROM_UNIXTIME(?), FROM_UNIXTIME(?), ?, ?, ?, ?, ?)`,
      [o.id, o.campaignId, o.vendorId, o.vendorUserId, o.status, o.revision, secs(o.startsAt), secs(o.endsAt), o.titleAr, o.titleEn, o.descriptionAr, o.descriptionEn, o.imageKey],
    );
    await insertItems(this.conn, o.id, items);
  }

  async updateOffer(id: string, e: OfferEdit, items: OfferItem[], change: OfferStateChange): Promise<void> {
    await this.conn.query(
      `UPDATE offers SET starts_at = FROM_UNIXTIME(?), ends_at = FROM_UNIXTIME(?), title_ar = ?, title_en = ?, description_ar = ?,
         description_en = ?, image_key = ?, public_image_key = NULL WHERE id = ?`,
      [secs(e.startsAt), secs(e.endsAt), e.titleAr, e.titleEn, e.descriptionAr, e.descriptionEn, e.imageKey, id],
    );
    await this.conn.query(`DELETE FROM offer_items WHERE offer_id = ?`, [id]);
    await insertItems(this.conn, id, items);
    await this.setOfferState(id, change);
  }

  async setOfferState(id: string, c: OfferStateChange): Promise<void> {
    const sets = ["status = ?", "pause_reason = ?", "revision = ?"];
    const params: unknown[] = [c.status, c.pauseReason, c.revision];
    if (c.reviewNote !== undefined) {
      sets.push("review_note = ?");
      params.push(c.reviewNote);
    }
    if (c.reviewedBy !== undefined) {
      sets.push("reviewed_by = ?");
      params.push(c.reviewedBy);
    }
    if (c.reviewedAtMs !== undefined) {
      sets.push("reviewed_at = FROM_UNIXTIME(?)");
      params.push(secs(c.reviewedAtMs));
    }
    if (c.submittedAtMs !== undefined) {
      sets.push("submitted_at = FROM_UNIXTIME(?)");
      params.push(secs(c.submittedAtMs));
    }
    if (c.publicImageKey !== undefined) {
      sets.push("public_image_key = ?");
      params.push(c.publicImageKey);
    }
    await this.conn.query(`UPDATE offers SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  }

  async overlappingLiveOffers(productIds: string[], startsAt: number, endsAt: number, excludeOfferId: string | null) {
    if (productIds.length === 0) return [];
    // Locks the index range of these products (and the offers read), so two concurrent
    // submissions with the same product serialize; the second one sees the first.
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT i.offer_id, i.vendor_product_id
         FROM offer_items i JOIN offers o ON o.id = i.offer_id
        WHERE i.vendor_product_id IN (?) AND o.status IN (?) AND o.id <> ?
          AND o.starts_at < FROM_UNIXTIME(?) AND o.ends_at > FROM_UNIXTIME(?)
        FOR UPDATE`,
      [productIds, LIVE_STATUSES, excludeOfferId ?? "", secs(endsAt), secs(startsAt)],
    );
    return rows.map((r) => ({ offerId: r.offer_id as string, vendorProductId: r.vendor_product_id as string }));
  }

  async countLiveProducts(campaignId: string, vendorId: string, excludeOfferId: string | null): Promise<number> {
    const [[row]] = await this.conn.query<RowDataPacket[]>(
      `SELECT COUNT(DISTINCT i.vendor_product_id) AS n
         FROM offer_items i JOIN offers o ON o.id = i.offer_id
        WHERE o.campaign_id = ? AND o.vendor_id = ? AND o.status IN (?) AND o.id <> ?
        FOR UPDATE`,
      [campaignId, vendorId, LIVE_STATUSES, excludeOfferId ?? ""],
    );
    return num(row.n);
  }

  async liveOffersWithProduct(vendorProductId: string, nowMs: number): Promise<Offer[]> {
    return loadOffers(
      this.conn,
      `o.status IN (?) AND o.ends_at > FROM_UNIXTIME(?) AND o.id IN (SELECT offer_id FROM offer_items WHERE vendor_product_id = ?)`,
      [[OfferStatus.PENDING_REVIEW, OfferStatus.APPROVED], secs(nowMs), vendorProductId],
      "FOR UPDATE",
    );
  }

  async insertOfferHistory(e: Omit<OfferHistoryEntry, "createdAt">): Promise<void> {
    await this.conn.query(
      `INSERT INTO offer_history (id, offer_id, action, status, revision, note, actor_user_id, actor_role, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.offerId, e.action, e.status, e.revision, e.note, e.actorUserId, e.actorRole, e.snapshot === undefined ? null : JSON.stringify(e.snapshot)],
    );
  }

  async lockHomeLayout(appKey: string): Promise<HomeLayout | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT app_key, draft_sections, draft_revision, published_version, updated_by, UNIX_TIMESTAMP(updated_at) AS updated_at_s
         FROM home_layouts WHERE app_key = ? FOR UPDATE`,
      [appKey],
    );
    return rows[0] ? toLayout(rows[0]) : null;
  }

  async insertHomeLayout(appKey: string, sections: HomeSection[], actorUserId: string | null): Promise<void> {
    await this.conn.query(`INSERT INTO home_layouts (app_key, draft_sections, updated_by) VALUES (?, ?, ?)`, [appKey, JSON.stringify(sections), actorUserId]);
  }

  async saveHomeDraft(appKey: string, sections: HomeSection[], revision: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE home_layouts SET draft_sections = ?, draft_revision = ?, updated_by = ? WHERE app_key = ?`, [
      JSON.stringify(sections),
      revision,
      actorUserId,
      appKey,
    ]);
  }

  async insertHomeVersion(appKey: string, version: number, sections: HomeSection[], note: string | null, actorUserId: string): Promise<void> {
    await this.conn.query(`INSERT INTO home_layout_versions (app_key, version, sections, note, published_by) VALUES (?, ?, ?, ?, ?)`, [
      appKey,
      version,
      JSON.stringify(sections),
      note,
      actorUserId,
    ]);
  }

  async setPublishedVersion(appKey: string, version: number, draftRevision: number, actorUserId: string): Promise<void> {
    await this.conn.query(`UPDATE home_layouts SET published_version = ?, draft_revision = ?, updated_by = ? WHERE app_key = ?`, [
      version,
      draftRevision,
      actorUserId,
      appKey,
    ]);
  }

  async maxHomeVersion(appKey: string): Promise<number> {
    const [[row]] = await this.conn.query<RowDataPacket[]>(`SELECT COALESCE(MAX(version), 0) AS v FROM home_layout_versions WHERE app_key = ?`, [appKey]);
    return num(row.v);
  }

  async insertAudit(e: AuditEntry): Promise<void> {
    await this.conn.query(
      `INSERT INTO admin_audit_log
         (id, actor_user_id, actor_role, entity_type, entity_id, action, before_data, after_data, reason, ip, user_agent, correlation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        e.id,
        e.actorUserId,
        e.actorRole,
        e.entityType,
        e.entityId,
        e.action,
        e.before === null ? null : JSON.stringify(e.before),
        e.after === null ? null : JSON.stringify(e.after),
        e.reason,
        e.ip,
        e.userAgent,
        e.correlationId,
      ],
    );
  }

  async enqueueEvents(events: readonly OutboxEvent[]): Promise<void> {
    for (const e of events) {
      await this.conn.query(
        `INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
        [e.eventId, e.type, e.appKey, JSON.stringify(e.payload), e.availableAt, e.createdAt],
      );
    }
  }
}

// A servable offer line: approved, inside its window, campaign published and running.
// Equal instants compare as seconds (TIMESTAMP precision).
const SERVABLE_SQL = `
  SELECT o.id AS offer_id, o.revision, o.campaign_id, o.vendor_id, o.public_image_key, o.title_ar, o.title_en,
         UNIX_TIMESTAMP(o.starts_at) AS starts_at_s, UNIX_TIMESTAMP(o.ends_at) AS ends_at_s,
         i.vendor_product_id, i.discount_type, i.discount_value, i.reference_price, i.sale_price, i.discount_pct
    FROM offers o
    JOIN campaigns c ON c.id = o.campaign_id
    JOIN offer_items i ON i.offer_id = o.id
   WHERE o.status = 'APPROVED' AND c.status = 'PUBLISHED'
     AND UNIX_TIMESTAMP(o.starts_at) <= ? AND UNIX_TIMESTAMP(o.ends_at) > ?
     AND UNIX_TIMESTAMP(c.starts_at) <= ? AND UNIX_TIMESTAMP(c.ends_at) > ?`;

const toLine = (r: RowDataPacket): ServableOfferLine => ({
  offerId: r.offer_id,
  offerRevision: num(r.revision),
  campaignId: r.campaign_id,
  vendorId: r.vendor_id,
  vendorProductId: r.vendor_product_id,
  discountType: r.discount_type,
  discountValue: num(r.discount_value),
  referencePrice: num(r.reference_price),
  salePrice: num(r.sale_price),
  discountPct: num(r.discount_pct),
  startsAt: ms(r.starts_at_s),
  endsAt: ms(r.ends_at_s),
  publicImageKey: r.public_image_key ?? null,
  titleAr: r.title_ar ?? null,
  titleEn: r.title_en ?? null,
});

export class MarketingRepository implements IMarketingRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  transaction<T>(fn: (tx: MarketingTx) => Promise<T>): Promise<T> {
    return runUtcTransaction(this.db, (conn) => fn(new MySqlMarketingTx(conn)));
  }

  private get pool() {
    return this.db.getPool();
  }

  async listPlacements(): Promise<PlacementSettings[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT * FROM ad_placements ORDER BY placement_key`);
    return rows.map(toPlacement);
  }

  async findCampaign(id: string): Promise<Campaign | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = ?`, [id]);
    return rows[0] ? toCampaign(rows[0]) : null;
  }

  async findCampaigns(ids: string[]): Promise<Campaign[]> {
    if (ids.length === 0) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id IN (?)`, [ids]);
    return rows.map(toCampaign);
  }

  async listCampaigns(f: CampaignFilter): Promise<Page<Campaign>> {
    const where = f.status ? `status = ?` : `1 = 1`;
    const params = f.status ? [f.status] : [];
    const [[count]] = await this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM campaigns WHERE ${where}`, params);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      [...params, f.limit, f.offset],
    );
    return { items: rows.map(toCampaign), total: num(count.n) };
  }

  async listOpenCampaigns(nowMs: number): Promise<Campaign[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE status = 'PUBLISHED' AND UNIX_TIMESTAMP(ends_at) > ? ORDER BY starts_at, id LIMIT 200`,
      [Math.floor(nowMs / 1000)],
    );
    return rows.map(toCampaign);
  }

  async findAd(id: string): Promise<Ad | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT ${AD_COLUMNS} FROM ads WHERE id = ?`, [id]);
    return rows[0] ? toAd(rows[0]) : null;
  }

  async listAds(f: AdFilter): Promise<Page<Ad>> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.placementKey) {
      where.push("placement_key = ?");
      params.push(f.placementKey);
    }
    if (f.status) {
      where.push("status = ?");
      params.push(f.status);
    }
    if (f.campaignId) {
      where.push("campaign_id = ?");
      params.push(f.campaignId);
    }
    const w = where.length ? where.join(" AND ") : "1 = 1";
    const [[count]] = await this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ads WHERE ${w}`, params);
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT ${AD_COLUMNS} FROM ads WHERE ${w} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`, [
      ...params,
      f.limit,
      f.offset,
    ]);
    return { items: rows.map(toAd), total: num(count.n) };
  }

  async listServableAds(placementKey: string, nowMs: number, limit: number): Promise<Ad[]> {
    const now = Math.floor(nowMs / 1000);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${AD_COLUMNS} FROM ads
        WHERE placement_key = ? AND status = 'ACTIVE' AND UNIX_TIMESTAMP(starts_at) <= ? AND (ends_at IS NULL OR UNIX_TIMESTAMP(ends_at) > ?)
        ORDER BY priority DESC, starts_at DESC, id LIMIT ?`,
      [placementKey, now, now, limit],
    );
    return rows.map(toAd);
  }

  async findOffer(id: string): Promise<Offer | null> {
    const [offer] = await loadOffers(this.pool, `o.id = ?`, [id]);
    return offer ?? null;
  }

  async listOffers(f: OfferFilter): Promise<Page<Offer>> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.vendorId) {
      where.push("o.vendor_id = ?");
      params.push(f.vendorId);
    }
    if (f.campaignId) {
      where.push("o.campaign_id = ?");
      params.push(f.campaignId);
    }
    if (f.statuses && f.statuses.length) {
      where.push("o.status IN (?)");
      params.push(f.statuses);
    }
    const w = where.length ? where.join(" AND ") : "1 = 1";
    const [[count]] = await this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM offers o WHERE ${w}`, params);
    // Review queue order: oldest submission first for pending; otherwise newest first
    const order = f.statuses?.length === 1 && f.statuses[0] === OfferStatus.PENDING_REVIEW ? `o.submitted_at ASC, o.id` : `o.updated_at DESC, o.id`;
    const items = await loadOffers(this.pool, w, params, `ORDER BY ${order} LIMIT ${Number(f.limit)} OFFSET ${Number(f.offset)}`);
    return { items, total: num(count.n) };
  }

  async offerHistory(offerId: string): Promise<OfferHistoryEntry[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, offer_id, action, status, revision, note, actor_user_id, actor_role, snapshot, UNIX_TIMESTAMP(created_at) AS created_at_s
         FROM offer_history WHERE offer_id = ? ORDER BY created_at DESC, id DESC LIMIT 200`,
      [offerId],
    );
    return rows.map((r) => ({
      id: r.id,
      offerId: r.offer_id,
      action: r.action,
      status: r.status,
      revision: num(r.revision),
      note: r.note ?? null,
      actorUserId: r.actor_user_id ?? null,
      actorRole: r.actor_role,
      snapshot: parseJson(r.snapshot, null),
      createdAt: ms(r.created_at_s),
    }));
  }

  async servableLinesForProducts(productIds: string[], nowMs: number): Promise<ServableOfferLine[]> {
    if (productIds.length === 0) return [];
    const now = Math.floor(nowMs / 1000);
    const [rows] = await this.pool.query<RowDataPacket[]>(`${SERVABLE_SQL} AND i.vendor_product_id IN (?) ORDER BY o.reviewed_at DESC, o.id`, [
      now,
      now,
      now,
      now,
      productIds,
    ]);
    return rows.map(toLine);
  }

  async servableLines(nowMs: number, campaignId: string | null, limit: number): Promise<ServableOfferLine[]> {
    const now = Math.floor(nowMs / 1000);
    const extra = campaignId ? `AND o.campaign_id = ?` : ``;
    const params: unknown[] = [now, now, now, now];
    if (campaignId) params.push(campaignId);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `${SERVABLE_SQL} AND c.customer_visible = TRUE ${extra} ORDER BY c.featured DESC, i.discount_pct DESC, o.ends_at ASC, i.id LIMIT ?`,
      [...params, limit],
    );
    return rows.map(toLine);
  }

  async findHomeLayout(appKey: string): Promise<HomeLayout | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT app_key, draft_sections, draft_revision, published_version, updated_by, UNIX_TIMESTAMP(updated_at) AS updated_at_s
         FROM home_layouts WHERE app_key = ?`,
      [appKey],
    );
    return rows[0] ? toLayout(rows[0]) : null;
  }

  async findHomeVersion(appKey: string, version: number): Promise<HomeLayoutVersion | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT app_key, version, sections, note, published_by, UNIX_TIMESTAMP(published_at) AS published_at_s
         FROM home_layout_versions WHERE app_key = ? AND version = ?`,
      [appKey, version],
    );
    const r = rows[0];
    return r
      ? { appKey: r.app_key, version: num(r.version), sections: parseJson<HomeSection[]>(r.sections, []), note: r.note ?? null, publishedBy: r.published_by, publishedAt: ms(r.published_at_s) }
      : null;
  }

  async listHomeVersions(appKey: string, limit: number) {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT app_key, version, note, published_by, UNIX_TIMESTAMP(published_at) AS published_at_s, JSON_LENGTH(sections) AS n
         FROM home_layout_versions WHERE app_key = ? ORDER BY version DESC LIMIT ?`,
      [appKey, limit],
    );
    return rows.map((r) => ({ appKey: r.app_key, version: num(r.version), note: r.note ?? null, publishedBy: r.published_by, publishedAt: ms(r.published_at_s), sectionCount: num(r.n) }));
  }

  async addStats(rows: Array<{ date: string; entityType: "AD" | "OFFER" | "CAMPAIGN"; entityId: string; placementKey: string; impressions: number; clicks: number }>): Promise<void> {
    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO marketing_daily_stats (stat_date, entity_type, entity_id, placement_key, impressions, clicks) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE impressions = impressions + VALUES(impressions), clicks = clicks + VALUES(clicks)`,
        [r.date, r.entityType, r.entityId, r.placementKey, r.impressions, r.clicks],
      );
    }
  }

  async statsFor(entityType: "AD" | "OFFER" | "CAMPAIGN", entityIds: string[], fromDate: string, toDate: string) {
    if (entityIds.length === 0) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT entity_id, SUM(impressions) AS impressions, SUM(clicks) AS clicks FROM marketing_daily_stats
        WHERE entity_type = ? AND entity_id IN (?) AND stat_date BETWEEN ? AND ? GROUP BY entity_id`,
      [entityType, entityIds, fromDate, toDate],
    );
    return rows.map((r) => ({ entityId: r.entity_id as string, impressions: num(r.impressions), clicks: num(r.clicks) }));
  }

  async entityAudit(entityType: string, entityId: string, limit: number): Promise<AuditEntry[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, actor_user_id, actor_role, entity_type, entity_id, action, before_data, after_data, reason, ip, user_agent,
              correlation_id, UNIX_TIMESTAMP(created_at) AS created_at_s
         FROM admin_audit_log WHERE entity_type = ? AND entity_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      [entityType, entityId, limit],
    );
    return rows.map(toAudit);
  }
}
