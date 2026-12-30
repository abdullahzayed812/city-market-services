import { randomUUID } from "crypto";
import {
  AppError,
  CampaignStatus,
  computeOfferLine,
  EventType,
  ForbiddenError,
  isOfferServable,
  MARKETING_LIMITS,
  maxOfferWindowMs,
  NotFoundError,
  OfferDisplayStatus,
  offerDisplayStatus,
  OfferPauseReason,
  OfferStatus,
  roundMoney,
} from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { Actor, Campaign, MarketingEntity, Offer, OfferItem, ServableOfferLine } from "../../core/entities/marketing.entity";
import { AuditContext } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { IMarketingRepository, MarketingTx, OfferStateChange } from "../../core/interfaces/marketing.repository";
import { ICache } from "../../core/interfaces/cache";
import { CatalogPort, CatalogProduct, MediaPort, VendorInfo } from "../../infrastructure/http/service-clients";
import { EventDispatcher } from "./event-relay.service";
import { auditEntry, bumpContentGeneration, dispatchAfterCommit, marketingAdminChanged, marketingEvent } from "./marketing-common";
import { OfferInput, OFFER_IMAGE_KEY_RE } from "../validation/marketing.validation";

// Merchant offers in admin campaigns, and their review.
//
// Lifecycle (stored): DRAFT → PENDING_REVIEW → APPROVED | REJECTED; APPROVED ⇄ PAUSED;
// anything but WITHDRAWN → WITHDRAWN. SCHEDULED / ACTIVE / EXPIRED are derived from time.
// Rules that can't be bypassed:
// - Any edit of the content (products, prices, dates, text, image) puts the offer back to DRAFT
//   with a new revision: an approved offer stops serving until a new revision is approved.
// - Admin decisions name the revision they reviewed (expectedRevision): a stale decision is a 409.
// - The reference price is the product's price at submission and is checked again at approval;
//   when the product's price changes the offer is paused (PRICE_CHANGED) and the merchant must
//   edit and resubmit. order-service also refuses an offer whose reference price differs from
//   the current price, so a lost price event can't let a stale discount through.
// - One live offer per product at a time (pending, approved or paused, overlapping windows),
//   checked under row/gap locks at submission and approval.
// - Prices are computed only by the shared computeOfferLine; order-service computes the order.

export interface OfferServiceDeps {
  repo: IMarketingRepository;
  catalog: CatalogPort;
  media: MediaPort;
  cache: ICache;
  dispatcher?: EventDispatcher;
  clock?: () => number;
}

/** The merchant behind a request, resolved server-side (never from the body). */
export interface MerchantContext {
  userId: string;
  vendor: VendorInfo;
}

const bad = (status: number, code: string) => new AppError(status, code);
const EDITABLE: OfferStatus[] = [OfferStatus.DRAFT, OfferStatus.REJECTED, OfferStatus.PENDING_REVIEW, OfferStatus.APPROVED, OfferStatus.PAUSED];

export const isVendorEligible = (c: Campaign, v: Pick<VendorInfo, "id" | "type">): boolean => {
  if (c.eligibleVendorIds.length > 0 && c.eligibleVendorIds.includes(v.id.toLowerCase())) return true;
  if (c.eligibleVendorTypes.length > 0 && v.type !== null && c.eligibleVendorTypes.includes(v.type)) return true;
  return c.eligibleVendorIds.length === 0 && c.eligibleVendorTypes.length === 0;
};

/** Why a merchant may not submit to this campaign now (null = it may). */
export function campaignSubmissionBlock(c: Campaign, v: Pick<VendorInfo, "id" | "type">, now: number): string | null {
  if (c.status !== CampaignStatus.PUBLISHED) return "campaign_not_open";
  if (now >= c.endsAt) return "campaign_ended";
  if (now > c.participationDeadline) return "participation_deadline_passed";
  if (!isVendorEligible(c, v)) return "vendor_not_eligible";
  return null;
}

export class OfferService {
  private readonly clock: () => number;

  constructor(private readonly d: OfferServiceDeps) {
    this.clock = d.clock ?? Date.now;
  }

  // ── views ──

  displayStatus(o: Offer, c: Campaign | null, now = this.clock()): OfferDisplayStatus {
    return offerDisplayStatus(o, c, now);
  }

  async view(o: Offer, c: Campaign | null, opts: { signImages: boolean }) {
    let imageUrl: string | null = this.d.media.publicUrl(o.publicImageKey);
    if (!imageUrl && o.imageKey && opts.signImages) {
      try {
        imageUrl = (await this.d.media.signOfferImages([o.imageKey]))[o.imageKey] ?? null;
      } catch {
        imageUrl = null;
      }
    }
    return {
      id: o.id,
      campaignId: o.campaignId,
      campaign: c ? { id: c.id, titleAr: c.titleAr, titleEn: c.titleEn, offerKind: c.offerKind, endsAt: new Date(c.endsAt).toISOString() } : null,
      vendorId: o.vendorId,
      status: o.status,
      displayStatus: this.displayStatus(o, c),
      revision: o.revision,
      startsAt: new Date(o.startsAt).toISOString(),
      endsAt: new Date(o.endsAt).toISOString(),
      titleAr: o.titleAr,
      titleEn: o.titleEn,
      descriptionAr: o.descriptionAr,
      descriptionEn: o.descriptionEn,
      imageKey: o.imageKey,
      imageUrl,
      pauseReason: o.pauseReason,
      reviewNote: o.reviewNote,
      reviewedAt: o.reviewedAt ? new Date(o.reviewedAt).toISOString() : null,
      submittedAt: o.submittedAt ? new Date(o.submittedAt).toISOString() : null,
      updatedAt: new Date(o.updatedAt).toISOString(),
      items: o.items.map((i) => ({ ...i })),
    };
  }

  // ── item building (current catalog prices, campaign rules) ──

  /**
   * Prices every line from the product's CURRENT price and checks the campaign's rules.
   * Throws the first problem as a 400/409 with a stable code.
   */
  async buildItems(campaign: Campaign, vendorId: string, lines: OfferInput["items"], existing?: OfferItem[]): Promise<OfferItem[]> {
    if (lines.length === 0) throw bad(400, "offer_items_required");
    if (lines.length > MARKETING_LIMITS.maxItemsPerOffer) throw bad(400, "too_many_offer_items");
    const products = await this.d.catalog.productsByIds(lines.map((l) => l.vendorProductId));
    const byId = new Map<string, CatalogProduct>(products.map((p) => [p.id.toLowerCase(), p]));
    return lines.map((l) => {
      const p = byId.get(l.vendorProductId.toLowerCase());
      // A product of another store is reported exactly like a missing one (no probing)
      if (!p || p.vendorId.toLowerCase() !== vendorId.toLowerCase()) throw bad(400, "offer_product_not_found");
      if (campaign.eligibleCategoryIds.length > 0 && (!p.globalCategoryId || !campaign.eligibleCategoryIds.includes(p.globalCategoryId.toLowerCase()))) {
        throw bad(400, "offer_product_category_not_eligible");
      }
      const priced = computeOfferLine({ referencePrice: p.price, discountType: l.discountType, value: l.value });
      if ("error" in priced) throw bad(400, priced.error);
      if (priced.discountPct > campaign.maxDiscountPct + 1e-9 || priced.discountPct > MARKETING_LIMITS.maxDiscountPct) throw bad(400, "offer_discount_above_max");
      if (priced.discountPct + 1e-9 < campaign.minDiscountPct) throw bad(400, "offer_discount_below_min");
      const prev = existing?.find((e) => e.vendorProductId === p.id);
      return {
        id: prev?.id ?? randomUUID(),
        vendorProductId: p.id,
        productName: p.name.slice(0, 255),
        globalCategoryId: p.globalCategoryId,
        measurementType: p.measurementType,
        discountType: l.discountType,
        discountValue: roundMoney(l.value),
        referencePrice: roundMoney(p.price),
        salePrice: priced.salePrice,
        discountPct: priced.discountPct,
      };
    });
  }

  private checkWindow(c: Campaign, startsAt: number, endsAt: number, now: number) {
    if (endsAt <= startsAt) throw bad(400, "window_end_before_start");
    if (startsAt < c.startsAt || endsAt > c.endsAt) throw bad(400, "offer_window_outside_campaign");
    if (endsAt - startsAt > maxOfferWindowMs(c.offerKind)) throw bad(400, c.offerKind === "FLASH" ? "flash_offer_too_long" : "offer_too_long");
    if (endsAt <= now) throw bad(400, "offer_window_in_past");
  }

  private async checkImage(key: string | null, merchant: MerchantContext) {
    if (!key) return;
    const owner = OFFER_IMAGE_KEY_RE.exec(key)?.[1]?.toLowerCase();
    if (owner !== merchant.userId.toLowerCase()) throw bad(400, "invalid_image_key");
    const stat = await this.d.media.statOfferImage(key);
    if (!stat.exists) throw bad(400, "offer_image_missing");
  }

  private loadCampaign = async (id: string): Promise<Campaign> => {
    const c = await this.d.repo.findCampaign(id);
    if (!c) throw new NotFoundError("campaign_not_found");
    return c;
  };

  // ── merchant ──

  /** Lines priced from current prices, without saving (the merchant's preview). */
  async preview(merchant: MerchantContext, input: OfferInput) {
    const c = await this.loadCampaign(input.campaignId);
    const block = campaignSubmissionBlock(c, merchant.vendor, this.clock());
    if (block) throw bad(409, block);
    this.checkWindow(c, input.startsAt, input.endsAt, this.clock());
    return { items: await this.buildItems(c, merchant.vendor.id, input.items) };
  }

  async create(merchant: MerchantContext, input: OfferInput, opts: { submit: boolean }) {
    const now = this.clock();
    const c = await this.loadCampaign(input.campaignId);
    const block = campaignSubmissionBlock(c, merchant.vendor, now);
    if (block) throw bad(409, block);
    this.checkWindow(c, input.startsAt, input.endsAt, now);
    await this.checkImage(input.imageKey, merchant);
    const items = await this.buildItems(c, merchant.vendor.id, input.items);
    const id = randomUUID();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const lockedCampaign = await tx.lockCampaign(c.id);
      if (!lockedCampaign) throw new NotFoundError("campaign_not_found");
      await tx.insertOffer(
        {
          id,
          campaignId: c.id,
          vendorId: merchant.vendor.id,
          vendorUserId: merchant.userId,
          status: OfferStatus.DRAFT,
          revision: 1,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          titleAr: input.titleAr,
          titleEn: input.titleEn,
          descriptionAr: input.descriptionAr,
          descriptionEn: input.descriptionEn,
          imageKey: input.imageKey,
        },
        items,
      );
      await this.history(tx, id, "CREATED", OfferStatus.DRAFT, 1, null, { userId: merchant.userId, role: "VENDOR" }, { items, startsAt: input.startsAt, endsAt: input.endsAt });
      if (opts.submit) await this.submitLocked(tx, id, 1, lockedCampaign, merchant, now, events);
    });
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.getForMerchant(merchant, id);
  }

  async update(merchant: MerchantContext, offerId: string, input: OfferInput, expected: number, opts: { submit: boolean }) {
    const now = this.clock();
    const current = await this.ownOffer(merchant, offerId);
    if (current.campaignId !== input.campaignId) throw bad(400, "offer_campaign_cannot_change");
    const c = await this.loadCampaign(current.campaignId);
    const block = campaignSubmissionBlock(c, merchant.vendor, now);
    if (block) throw bad(409, block);
    this.checkWindow(c, input.startsAt, input.endsAt, now);
    await this.checkImage(input.imageKey, merchant);
    const items = await this.buildItems(c, merchant.vendor.id, input.items, current.items);
    const events: OutboxEvent[] = [];
    let replacedPublicKey: string | null = null;
    await this.d.repo.transaction(async (tx) => {
      const o = await this.lockOwn(tx, merchant, offerId, expected);
      if (!EDITABLE.includes(o.status)) throw bad(409, "offer_not_editable");
      if (offerDisplayStatus(o, c, now) === OfferDisplayStatus.EXPIRED) throw bad(409, "offer_expired");
      const lockedCampaign = await tx.lockCampaign(c.id);
      if (!lockedCampaign) throw new NotFoundError("campaign_not_found");
      const revision = o.revision + 1;
      replacedPublicKey = o.publicImageKey;
      // A material change: back to DRAFT, an approved offer stops serving until re-approved
      await tx.updateOffer(
        o.id,
        { startsAt: input.startsAt, endsAt: input.endsAt, titleAr: input.titleAr, titleEn: input.titleEn, descriptionAr: input.descriptionAr, descriptionEn: input.descriptionEn, imageKey: input.imageKey },
        items,
        { status: OfferStatus.DRAFT, pauseReason: null, revision, reviewNote: o.status === OfferStatus.REJECTED ? o.reviewNote : null },
      );
      await this.history(tx, o.id, "UPDATED", OfferStatus.DRAFT, revision, null, { userId: merchant.userId, role: "VENDOR" }, { items, from: o.status });
      if (opts.submit) await this.submitLocked(tx, o.id, revision, lockedCampaign, merchant, now, events);
      if (o.status === OfferStatus.APPROVED || o.status === OfferStatus.PAUSED) events.push(marketingAdminChanged(MarketingEntity.OFFER, o.id, "UPDATED", merchant.userId, now));
    });
    if (replacedPublicKey) void this.d.media.deleteObject(replacedPublicKey).catch(() => {});
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.getForMerchant(merchant, offerId);
  }

  async submit(merchant: MerchantContext, offerId: string, expected: number) {
    const now = this.clock();
    const o = await this.ownOffer(merchant, offerId);
    const c = await this.loadCampaign(o.campaignId);
    // Prices are taken again now: the reviewed revision carries today's reference prices
    const items = await this.buildItems(
      c,
      merchant.vendor.id,
      o.items.map((i) => ({ vendorProductId: i.vendorProductId, discountType: i.discountType, value: i.discountValue })),
      o.items,
    );
    if (o.imageKey) await this.checkImage(o.imageKey, merchant);
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const locked = await this.lockOwn(tx, merchant, offerId, expected);
      if (locked.status !== OfferStatus.DRAFT) throw bad(409, "offer_not_draft");
      const lockedCampaign = await tx.lockCampaign(c.id);
      if (!lockedCampaign) throw new NotFoundError("campaign_not_found");
      await tx.updateOffer(
        locked.id,
        {
          startsAt: locked.startsAt,
          endsAt: locked.endsAt,
          titleAr: locked.titleAr,
          titleEn: locked.titleEn,
          descriptionAr: locked.descriptionAr,
          descriptionEn: locked.descriptionEn,
          imageKey: locked.imageKey,
        },
        items,
        { status: OfferStatus.DRAFT, pauseReason: null, revision: locked.revision },
      );
      await this.submitLocked(tx, locked.id, locked.revision, lockedCampaign, merchant, now, events);
    });
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.getForMerchant(merchant, offerId);
  }

  /** DRAFT (revision `revision`, items already priced) → PENDING_REVIEW, inside the caller's transaction. */
  private async submitLocked(tx: MarketingTx, offerId: string, revision: number, c: Campaign, merchant: MerchantContext, now: number, events: OutboxEvent[]) {
    const block = campaignSubmissionBlock(c, merchant.vendor, now);
    if (block) throw bad(409, block);
    const o = await tx.lockOffer(offerId);
    if (!o) throw new NotFoundError("offer_not_found");
    this.checkWindow(c, o.startsAt, o.endsAt, now);
    await this.assertNoOverlap(tx, o);
    if (c.maxProductsPerVendor !== null) {
      const others = await tx.countLiveProducts(c.id, o.vendorId, o.id);
      if (others + o.items.length > c.maxProductsPerVendor) throw bad(409, "campaign_product_limit_reached");
    }
    const next = revision + 1;
    await tx.setOfferState(o.id, { status: OfferStatus.PENDING_REVIEW, pauseReason: null, revision: next, submittedAtMs: now, reviewNote: null });
    await this.history(tx, o.id, "SUBMITTED", OfferStatus.PENDING_REVIEW, next, null, { userId: merchant.userId, role: "VENDOR" }, { items: o.items });
    const ev = [
      marketingEvent(
        EventType.OFFER_SUBMITTED,
        { offerId: o.id, revision: next, campaignId: c.id, campaignTitleAr: c.titleAr, campaignTitleEn: c.titleEn, vendorId: o.vendorId, shopName: merchant.vendor.shopName },
        now,
      ),
    ];
    await tx.enqueueEvents(ev);
    events.push(...ev);
  }

  private async assertNoOverlap(tx: MarketingTx, o: Offer) {
    const conflicts = await tx.overlappingLiveOffers(
      o.items.map((i) => i.vendorProductId),
      o.startsAt,
      o.endsAt,
      o.id,
    );
    if (conflicts.length > 0) throw bad(409, "product_already_in_live_offer");
  }

  async withdraw(merchant: MerchantContext, offerId: string, expected: number) {
    return this.merchantTransition(merchant, offerId, expected, (o) => {
      if (o.status === OfferStatus.WITHDRAWN) throw bad(409, "offer_already_withdrawn");
      return { status: OfferStatus.WITHDRAWN, pauseReason: null, action: "WITHDRAWN" };
    });
  }

  async pause(merchant: MerchantContext, offerId: string, expected: number) {
    return this.merchantTransition(merchant, offerId, expected, (o) => {
      if (o.status !== OfferStatus.APPROVED) throw bad(409, "offer_not_approved");
      return { status: OfferStatus.PAUSED, pauseReason: OfferPauseReason.VENDOR, action: "PAUSED" };
    });
  }

  async resume(merchant: MerchantContext, offerId: string, expected: number) {
    const o = await this.ownOffer(merchant, offerId);
    if (o.status !== OfferStatus.PAUSED || o.pauseReason !== OfferPauseReason.VENDOR) throw bad(409, "offer_not_resumable");
    await this.assertPricesUnchanged(o);
    return this.merchantTransition(merchant, offerId, expected, (locked) => {
      if (locked.status !== OfferStatus.PAUSED || locked.pauseReason !== OfferPauseReason.VENDOR) throw bad(409, "offer_not_resumable");
      return { status: OfferStatus.APPROVED, pauseReason: null, action: "RESUMED" };
    });
  }

  private async merchantTransition(
    merchant: MerchantContext,
    offerId: string,
    expected: number,
    decide: (o: Offer) => { status: OfferStatus; pauseReason: OfferPauseReason | null; action: string },
  ) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const o = await this.lockOwn(tx, merchant, offerId, expected);
      const next = decide(o);
      const revision = o.revision + 1;
      await tx.setOfferState(o.id, { status: next.status, pauseReason: next.pauseReason, revision });
      await this.history(tx, o.id, next.action, next.status, revision, null, { userId: merchant.userId, role: "VENDOR" }, null);
      const ev = [marketingAdminChanged(MarketingEntity.OFFER, o.id, next.action, merchant.userId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.getForMerchant(merchant, offerId);
  }

  async getForMerchant(merchant: MerchantContext, offerId: string) {
    const o = await this.ownOffer(merchant, offerId);
    const c = await this.d.repo.findCampaign(o.campaignId);
    const history = await this.d.repo.offerHistory(o.id);
    return {
      ...(await this.view(o, c, { signImages: true })),
      // The merchant sees decisions and notes, not who reviewed
      history: history.map((h) => ({ action: h.action, status: h.status, revision: h.revision, note: h.note, actorRole: h.actorRole, createdAt: new Date(h.createdAt).toISOString() })),
    };
  }

  async listForMerchant(merchant: MerchantContext, filter: { campaignId?: string; statuses?: OfferStatus[]; limit: number; offset: number }) {
    const page = await this.d.repo.listOffers({ ...filter, vendorId: merchant.vendor.id });
    const campaigns = new Map((await this.d.repo.findCampaigns([...new Set(page.items.map((o) => o.campaignId))])).map((c) => [c.id, c]));
    return { total: page.total, items: await Promise.all(page.items.map((o) => this.view(o, campaigns.get(o.campaignId) ?? null, { signImages: false }))) };
  }

  private async ownOffer(merchant: MerchantContext, offerId: string): Promise<Offer> {
    const o = await this.d.repo.findOffer(offerId);
    // Another store's offer looks exactly like a missing one
    if (!o || o.vendorId.toLowerCase() !== merchant.vendor.id.toLowerCase()) throw new NotFoundError("offer_not_found");
    return o;
  }

  private async lockOwn(tx: MarketingTx, merchant: MerchantContext, offerId: string, expected: number): Promise<Offer> {
    const o = await tx.lockOffer(offerId);
    if (!o || o.vendorId.toLowerCase() !== merchant.vendor.id.toLowerCase()) throw new NotFoundError("offer_not_found");
    if (o.revision !== expected) throw bad(409, "revision_conflict");
    return o;
  }

  // ── admin review ──

  async adminList(filter: { campaignId?: string; vendorId?: string; statuses?: OfferStatus[]; limit: number; offset: number }) {
    const page = await this.d.repo.listOffers(filter);
    const campaigns = new Map((await this.d.repo.findCampaigns([...new Set(page.items.map((o) => o.campaignId))])).map((c) => [c.id, c]));
    return { total: page.total, items: await Promise.all(page.items.map((o) => this.view(o, campaigns.get(o.campaignId) ?? null, { signImages: false }))) };
  }

  async adminGet(offerId: string) {
    const o = await this.d.repo.findOffer(offerId);
    if (!o) throw new NotFoundError("offer_not_found");
    const c = await this.d.repo.findCampaign(o.campaignId);
    const [history, products] = await Promise.all([this.d.repo.offerHistory(o.id), this.currentProducts(o).catch(() => null)]);
    return {
      ...(await this.view(o, c, { signImages: true })),
      vendorUserId: o.vendorUserId,
      reviewedBy: o.reviewedBy,
      // What the reviewer must see: today's price next to the reference price of every line
      currentProducts: products
        ? o.items.map((i) => {
            const p = products.get(i.vendorProductId);
            return {
              vendorProductId: i.vendorProductId,
              exists: !!p,
              currentPrice: p ? p.price : null,
              isAvailable: p ? p.isAvailable : false,
              imageUrl: p?.imageUrl ?? null,
              priceMatchesReference: !!p && Math.round(p.price * 100) === Math.round(i.referencePrice * 100),
            };
          })
        : null,
      history: history.map((h) => ({ ...h, createdAt: new Date(h.createdAt).toISOString() })),
    };
  }

  private async currentProducts(o: Offer): Promise<Map<string, CatalogProduct>> {
    const products = await this.d.catalog.productsByIds(o.items.map((i) => i.vendorProductId));
    return new Map(products.map((p) => [p.id, p]));
  }

  private async assertPricesUnchanged(o: Offer) {
    const products = await this.currentProducts(o);
    for (const i of o.items) {
      const p = products.get(i.vendorProductId);
      if (!p || p.vendorId !== o.vendorId) throw bad(409, "offer_product_not_found");
      if (Math.round(p.price * 100) !== Math.round(i.referencePrice * 100)) throw bad(409, "offer_price_changed");
    }
  }

  async approve(offerId: string, expected: number, note: string | null, ctx: AuditContext) {
    const now = this.clock();
    const o = await this.d.repo.findOffer(offerId);
    if (!o) throw new NotFoundError("offer_not_found");
    if (o.status !== OfferStatus.PENDING_REVIEW) throw bad(409, "offer_not_pending");
    if (o.revision !== expected) throw bad(409, "revision_conflict");
    await this.assertPricesUnchanged(o);
    // Publish the merchant's image before the decision (a failed decision leaves an unused copy)
    const publicImageKey = o.imageKey ? await this.d.media.promoteOfferImage(o.imageKey) : null;
    const events: OutboxEvent[] = [];
    try {
      await this.d.repo.transaction(async (tx) => {
        const locked = await tx.lockOffer(offerId);
        if (!locked) throw new NotFoundError("offer_not_found");
        if (locked.status !== OfferStatus.PENDING_REVIEW) throw bad(409, "offer_not_pending");
        if (locked.revision !== expected) throw bad(409, "revision_conflict");
        const c = await tx.lockCampaign(locked.campaignId);
        if (!c) throw new NotFoundError("campaign_not_found");
        if (c.status !== CampaignStatus.PUBLISHED && c.status !== CampaignStatus.PAUSED) throw bad(409, "campaign_not_open");
        if (now >= locked.endsAt || now >= c.endsAt) throw bad(409, "offer_expired");
        await this.assertNoOverlap(tx, locked);
        const revision = locked.revision + 1;
        await this.decide(tx, locked, { status: OfferStatus.APPROVED, pauseReason: null, revision, reviewNote: note, reviewedBy: ctx.actorUserId, reviewedAtMs: now, publicImageKey }, "APPROVED", note, ctx, now, events);
      });
    } catch (err) {
      if (publicImageKey) void this.d.media.deleteObject(publicImageKey).catch(() => {});
      throw err;
    }
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.adminGet(offerId);
  }

  async reject(offerId: string, expected: number, note: string, ctx: AuditContext) {
    return this.adminTransition(offerId, expected, note, ctx, (o) => {
      if (o.status !== OfferStatus.PENDING_REVIEW) throw bad(409, "offer_not_pending");
      return { status: OfferStatus.REJECTED, pauseReason: null, action: "REJECTED", review: true };
    });
  }

  async adminPause(offerId: string, expected: number, note: string | null, ctx: AuditContext) {
    return this.adminTransition(offerId, expected, note, ctx, (o) => {
      if (o.status !== OfferStatus.APPROVED) throw bad(409, "offer_not_approved");
      return { status: OfferStatus.PAUSED, pauseReason: OfferPauseReason.ADMIN, action: "PAUSED", review: false };
    });
  }

  async adminResume(offerId: string, expected: number, note: string | null, ctx: AuditContext) {
    const o = await this.d.repo.findOffer(offerId);
    if (!o) throw new NotFoundError("offer_not_found");
    if (o.status !== OfferStatus.PAUSED || o.pauseReason !== OfferPauseReason.ADMIN) throw bad(409, "offer_not_resumable");
    await this.assertPricesUnchanged(o);
    return this.adminTransition(offerId, expected, note, ctx, (locked) => {
      if (locked.status !== OfferStatus.PAUSED || locked.pauseReason !== OfferPauseReason.ADMIN) throw bad(409, "offer_not_resumable");
      return { status: OfferStatus.APPROVED, pauseReason: null, action: "RESUMED", review: false };
    });
  }

  private async adminTransition(
    offerId: string,
    expected: number,
    note: string | null,
    ctx: AuditContext,
    decideNext: (o: Offer) => { status: OfferStatus; pauseReason: OfferPauseReason | null; action: string; review: boolean },
  ) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const o = await tx.lockOffer(offerId);
      if (!o) throw new NotFoundError("offer_not_found");
      if (o.revision !== expected) throw bad(409, "revision_conflict");
      const next = decideNext(o);
      const change: OfferStateChange = { status: next.status, pauseReason: next.pauseReason, revision: o.revision + 1 };
      if (next.review) Object.assign(change, { reviewNote: note, reviewedBy: ctx.actorUserId, reviewedAtMs: now });
      await this.decide(tx, o, change, next.action, note, ctx, now, events);
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.adminGet(offerId);
  }

  private async decide(tx: MarketingTx, o: Offer, change: OfferStateChange, action: string, note: string | null, ctx: AuditContext, now: number, events: OutboxEvent[]) {
    await tx.setOfferState(o.id, change);
    await this.history(tx, o.id, action, change.status, change.revision, note, { userId: ctx.actorUserId, role: ctx.actorRole }, null);
    await tx.insertAudit(auditEntry(ctx, MarketingEntity.OFFER, o.id, action, { status: o.status, revision: o.revision }, { status: change.status, revision: change.revision }, note));
    const campaign = await this.d.repo.findCampaign(o.campaignId);
    const ev = [
      marketingEvent(
        EventType.OFFER_STATUS_CHANGED,
        {
          offerId: o.id,
          revision: change.revision,
          campaignId: o.campaignId,
          campaignTitleAr: campaign?.titleAr ?? null,
          campaignTitleEn: campaign?.titleEn ?? null,
          vendorId: o.vendorId,
          vendorUserId: o.vendorUserId,
          status: change.status,
          action,
          reason: change.pauseReason,
          note,
        },
        now,
      ),
      marketingAdminChanged(MarketingEntity.OFFER, o.id, action, ctx.actorUserId, now),
    ];
    await tx.enqueueEvents(ev);
    events.push(...ev);
  }

  private history(tx: MarketingTx, offerId: string, action: string, status: OfferStatus, revision: number, note: string | null, actor: Actor, snapshot: unknown) {
    return tx.insertOfferHistory({ id: randomUUID(), offerId, action, status, revision, note, actorUserId: actor.userId, actorRole: actor.role, snapshot });
  }

  // ── price changes (catalog event) ──

  /**
   * A product's price changed: every pending or approved offer whose line for it no longer
   * matches the new price is paused (PRICE_CHANGED); the merchant is told to edit and resubmit.
   * Idempotent: a redelivered event finds nothing left to pause.
   */
  async onProductPriceChanged(vendorProductId: string, newPrice: number): Promise<number> {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    let paused = 0;
    await this.d.repo.transaction(async (tx) => {
      const offers = await tx.liveOffersWithProduct(vendorProductId, now);
      for (const o of offers) {
        const line = o.items.find((i) => i.vendorProductId === vendorProductId);
        if (!line || Math.round(line.referencePrice * 100) === Math.round(newPrice * 100)) continue;
        const revision = o.revision + 1;
        await tx.setOfferState(o.id, { status: OfferStatus.PAUSED, pauseReason: OfferPauseReason.PRICE_CHANGED, revision });
        await this.history(tx, o.id, "AUTO_PAUSED", OfferStatus.PAUSED, revision, null, { userId: null, role: "SYSTEM" }, { vendorProductId, referencePrice: line.referencePrice, newPrice });
        const ev = [
          marketingEvent(
            EventType.OFFER_STATUS_CHANGED,
            {
              offerId: o.id,
              revision,
              campaignId: o.campaignId,
              vendorId: o.vendorId,
              vendorUserId: o.vendorUserId,
              status: OfferStatus.PAUSED,
              action: "AUTO_PAUSED",
              reason: OfferPauseReason.PRICE_CHANGED,
              productName: line.productName,
            },
            now,
          ),
        ];
        await tx.enqueueEvents(ev);
        events.push(...ev);
        paused++;
      }
    });
    if (paused > 0) {
      Logger.info("[marketing] offers paused after a price change", { vendorProductId, paused });
      await bumpContentGeneration(this.d.cache, now);
    }
    dispatchAfterCommit(this.d.dispatcher, events);
    return paused;
  }

  // ── serving ──

  /**
   * The servable offer line of each product (at most one), as order-service needs it. Pure data:
   * order-service checks the reference price against the current price and computes the order.
   */
  async effectiveLines(productIds: string[]): Promise<ServableOfferLine[]> {
    const now = this.clock();
    const lines = await this.d.repo.servableLinesForProducts(Array.from(new Set(productIds)), now);
    const seen = new Set<string>();
    return lines.filter((l) => (seen.has(l.vendorProductId) ? false : (seen.add(l.vendorProductId), true)));
  }

  /**
   * Customer display: servable lines whose product still has the reference price (what an
   * order placed now would get). Never shows a discount the order wouldn't apply.
   */
  async customerLines(productIds: string[], products?: Map<string, CatalogProduct>): Promise<Map<string, ServableOfferLine>> {
    const lines = await this.effectiveLines(productIds);
    if (lines.length === 0) return new Map();
    const current = products ?? new Map((await this.d.catalog.productsByIds(lines.map((l) => l.vendorProductId))).map((p) => [p.id, p]));
    const out = new Map<string, ServableOfferLine>();
    for (const l of lines) {
      const p = current.get(l.vendorProductId);
      if (p && p.isAvailable && Math.round(p.price * 100) === Math.round(l.referencePrice * 100)) out.set(l.vendorProductId, l);
    }
    return out;
  }

  isServable(o: Offer, c: Campaign, now = this.clock()): boolean {
    return isOfferServable(o, c, now);
  }

  /** Throws unless the caller (merchant) may use the media key. Exposed for the controller tests. */
  static assertOwnImageKey(key: string, userId: string) {
    if (OFFER_IMAGE_KEY_RE.exec(key)?.[1]?.toLowerCase() !== userId.toLowerCase()) throw new ForbiddenError("invalid_image_key");
  }
}
