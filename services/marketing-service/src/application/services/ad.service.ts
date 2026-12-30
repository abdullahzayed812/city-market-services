import { randomUUID } from "crypto";
import { AD_PLACEMENTS, AdDestinationType, AdSource, AdStatus, AppError, findPlacement, NotFoundError, scheduleDisplayStatus } from "@city-market/shared";
import { AuditContext } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { Ad, AdFields, MarketingEntity, PlacementSettings } from "../../core/entities/marketing.entity";
import { ICache } from "../../core/interfaces/cache";
import { AdFilter, IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { CatalogPort, MediaPort, VendorPort } from "../../infrastructure/http/service-clients";
import { EventDispatcher } from "./event-relay.service";
import { auditEntry, bumpContentGeneration, deleteReplacedImage, dispatchAfterCommit, marketingAdminChanged } from "./marketing-common";

// Ads in fixed placements (shared AD_PLACEMENTS), and the admin settings of each placement.
// Admin-created only in V1: source PLATFORM, or MERCHANT for an ad an admin places for a store
// (vendorId required, only on placements that allow merchants). Images are uploaded through
// media-service (marketing/{uuid}.webp); no typed URLs.

export interface AdServiceDeps {
  repo: IMarketingRepository;
  catalog: CatalogPort;
  vendors: VendorPort;
  media: MediaPort;
  cache: ICache;
  dispatcher?: EventDispatcher;
  clock?: () => number;
}

const bad = (status: number, code: string) => new AppError(status, code);

export const placementDefaults = () => AD_PLACEMENTS.map((p) => ({ key: p.key, maxItems: p.defaultMaxItems }));

export class AdService {
  private readonly clock: () => number;

  constructor(private readonly d: AdServiceDeps) {
    this.clock = d.clock ?? Date.now;
  }

  /** Placement rows exist for every defined placement (startup; idempotent). */
  async ensurePlacements(): Promise<void> {
    await this.d.repo.transaction((tx) => tx.ensurePlacements(placementDefaults()));
  }

  view(a: Ad, now = this.clock()) {
    return {
      ...a,
      startsAt: new Date(a.startsAt).toISOString(),
      endsAt: a.endsAt ? new Date(a.endsAt).toISOString() : null,
      createdAt: new Date(a.createdAt).toISOString(),
      updatedAt: new Date(a.updatedAt).toISOString(),
      imageUrl: this.d.media.publicUrl(a.imageKey),
      displayStatus: scheduleDisplayStatus(a.status === AdStatus.ACTIVE ? "PUBLISHED" : a.status, { startsAt: a.startsAt, endsAt: a.endsAt }, now),
    };
  }

  async listPlacements() {
    const rows = new Map((await this.d.repo.listPlacements()).map((p) => [p.placementKey, p]));
    return AD_PLACEMENTS.map((def) => {
      const row: PlacementSettings = rows.get(def.key) ?? { placementKey: def.key, isEnabled: true, maxItems: def.defaultMaxItems, revision: 0, updatedBy: null };
      return { ...def, isEnabled: row.isEnabled, maxItems: row.maxItems, revision: row.revision };
    });
  }

  async updatePlacement(key: string, patch: { isEnabled?: boolean; maxItems?: number; expectedRevision: number }, ctx: AuditContext) {
    const def = findPlacement(key);
    if (!def) throw new NotFoundError("placement_not_found");
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      await tx.ensurePlacements(placementDefaults());
      const p = await tx.lockPlacement(key);
      if (!p) throw new NotFoundError("placement_not_found");
      if (p.revision !== patch.expectedRevision) throw bad(409, "revision_conflict");
      const next = { isEnabled: patch.isEnabled ?? p.isEnabled, maxItems: Math.min(patch.maxItems ?? p.maxItems, def.maxItemsLimit) };
      await tx.updatePlacement(key, next.isEnabled, next.maxItems, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.PLACEMENT, key, "UPDATED", { isEnabled: p.isEnabled, maxItems: p.maxItems }, next));
      const ev = [marketingAdminChanged(MarketingEntity.PLACEMENT, key, "UPDATED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return (await this.listPlacements()).find((p) => p.key === key);
  }

  async list(filter: AdFilter) {
    const page = await this.d.repo.listAds(filter);
    return { total: page.total, items: page.items.map((a) => this.view(a)) };
  }

  async get(id: string) {
    const a = await this.d.repo.findAd(id);
    if (!a) throw new NotFoundError("ad_not_found");
    return this.view(a);
  }

  /** Source rules and destination existence (cross-service lookups run before the write). */
  private async checkFields(f: AdFields) {
    const def = findPlacement(f.placementKey);
    if (!def) throw bad(400, "unknown_placement");
    if (f.source === AdSource.MERCHANT) {
      if (!def.allowMerchant) throw bad(400, "placement_not_for_merchant_ads");
      if (!f.vendorId) throw bad(400, "vendor_id_required");
      const [v] = await this.d.vendors.vendorsByIds([f.vendorId]);
      if (!v) throw bad(400, "vendor_not_found");
    } else if (f.vendorId) {
      throw bad(400, "vendor_id_only_for_merchant_ads");
    }
    if (f.campaignId && !(await this.d.repo.findCampaign(f.campaignId))) throw bad(400, "campaign_not_found");
    switch (f.destinationType) {
      case AdDestinationType.CAMPAIGN:
        if (!(await this.d.repo.findCampaign(f.destinationRef as string))) throw bad(400, "destination_not_found");
        break;
      case AdDestinationType.VENDOR:
        if ((await this.d.vendors.vendorsByIds([f.destinationRef as string])).length === 0) throw bad(400, "destination_not_found");
        break;
      case AdDestinationType.PRODUCT:
        if ((await this.d.catalog.productsByIds([f.destinationRef as string])).length === 0) throw bad(400, "destination_not_found");
        break;
      case AdDestinationType.CATEGORY:
        if (!(await this.d.catalog.globalCategories()).some((c) => c.id === f.destinationRef)) throw bad(400, "destination_not_found");
        break;
      default:
        break;
    }
  }

  async create(f: AdFields, ctx: AuditContext) {
    await this.checkFields(f);
    const now = this.clock();
    const id = randomUUID();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      await tx.ensurePlacements(placementDefaults());
      await tx.insertAd(id, f, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.AD, id, "CREATED", null, f));
      const ev = [marketingAdminChanged(MarketingEntity.AD, id, "CREATED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  async update(id: string, f: AdFields, expected: number, ctx: AuditContext) {
    await this.checkFields(f);
    const now = this.clock();
    const events: OutboxEvent[] = [];
    let oldImage: string | null = null;
    await this.d.repo.transaction(async (tx) => {
      const a = await tx.lockAd(id);
      if (!a) throw new NotFoundError("ad_not_found");
      if (a.revision !== expected) throw bad(409, "revision_conflict");
      if (a.status === AdStatus.ARCHIVED) throw bad(409, "ad_archived");
      oldImage = a.imageKey;
      await tx.updateAd(id, f, a.revision + 1, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.AD, id, "UPDATED", a, f));
      const ev = [marketingAdminChanged(MarketingEntity.AD, id, "UPDATED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    deleteReplacedImage(this.d.media, oldImage, f.imageKey);
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  async setStatus(id: string, status: AdStatus, expected: number, ctx: AuditContext) {
    const allowed: Record<AdStatus, AdStatus[]> = {
      [AdStatus.DRAFT]: [],
      [AdStatus.ACTIVE]: [AdStatus.DRAFT, AdStatus.PAUSED],
      [AdStatus.PAUSED]: [AdStatus.ACTIVE],
      [AdStatus.ARCHIVED]: [AdStatus.DRAFT, AdStatus.ACTIVE, AdStatus.PAUSED],
    };
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const a = await tx.lockAd(id);
      if (!a) throw new NotFoundError("ad_not_found");
      if (a.revision !== expected) throw bad(409, "revision_conflict");
      if (!allowed[status].includes(a.status)) throw bad(409, "ad_status_transition_not_allowed");
      if (status === AdStatus.ACTIVE && a.endsAt !== null && a.endsAt <= now) throw bad(409, "ad_window_in_past");
      await tx.setAdStatus(id, status, a.revision + 1, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.AD, id, status, { status: a.status }, { status }));
      const ev = [marketingAdminChanged(MarketingEntity.AD, id, status, ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  /** What a placement shows now: [] when disabled; at most min(placement max, limit). */
  async servable(placementKey: string, limit?: number) {
    const def = findPlacement(placementKey);
    if (!def) return [];
    const settings = (await this.d.repo.listPlacements()).find((p) => p.placementKey === placementKey);
    if (settings && !settings.isEnabled) return [];
    const max = Math.min(settings?.maxItems ?? def.defaultMaxItems, limit ?? Number.MAX_SAFE_INTEGER);
    const ads = await this.d.repo.listServableAds(placementKey, this.clock(), max);
    return ads.map((a) => ({
      id: a.id,
      placementKey: a.placementKey,
      source: a.source,
      vendorId: a.vendorId,
      campaignId: a.campaignId,
      title: a.titleAr || a.titleEn ? { ar: a.titleAr ?? a.titleEn, en: a.titleEn ?? a.titleAr } : null,
      subtitle: a.subtitleAr || a.subtitleEn ? { ar: a.subtitleAr ?? a.subtitleEn, en: a.subtitleEn ?? a.subtitleAr } : null,
      imageUrl: this.d.media.publicUrl(a.imageKey),
      imageWidth: a.imageWidth,
      imageHeight: a.imageHeight,
      destination: { type: a.destinationType, ref: a.destinationRef },
      sponsored: a.source === AdSource.MERCHANT,
    }));
  }
}
