import { randomUUID } from "crypto";
import { AppError, CampaignStatus, EventType, NotFoundError, scheduleDisplayStatus } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { AuditContext } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { Campaign, CampaignFields, MarketingEntity } from "../../core/entities/marketing.entity";
import { ICache } from "../../core/interfaces/cache";
import { CampaignFilter, IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { MediaPort, VendorInfo, VendorPort } from "../../infrastructure/http/service-clients";
import { EventDispatcher } from "./event-relay.service";
import { auditEntry, bumpContentGeneration, deleteReplacedImage, dispatchAfterCommit, marketingAdminChanged, marketingEvent } from "./marketing-common";
import { campaignSubmissionBlock, isVendorEligible } from "./offer.service";

// Admin campaigns. DRAFT → PUBLISHED ⇄ PAUSED → ARCHIVED (final). Running / ended are derived
// from the window. Once published, the rules merchants submitted against (window, discount
// bounds, eligibility, offer kind, product limit) are frozen: only presentation fields and a
// later participation deadline may change. Pausing a campaign stops all its offers serving.

export interface CampaignServiceDeps {
  repo: IMarketingRepository;
  vendors: VendorPort;
  media: MediaPort;
  cache: ICache;
  dispatcher?: EventDispatcher;
  clock?: () => number;
}

const bad = (status: number, code: string) => new AppError(status, code);

/** Fields a published campaign may still change. */
const PRESENTATION_FIELDS: Array<keyof CampaignFields> = [
  "titleAr",
  "titleEn",
  "descriptionAr",
  "descriptionEn",
  "objectivesAr",
  "objectivesEn",
  "instructionsAr",
  "instructionsEn",
  "termsAr",
  "termsEn",
  "benefitsAr",
  "benefitsEn",
  "bannerImageKey",
  "customerVisible",
  "featured",
  "participationDeadline",
];

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class CampaignService {
  private readonly clock: () => number;

  constructor(private readonly d: CampaignServiceDeps) {
    this.clock = d.clock ?? Date.now;
  }

  view(c: Campaign, now = this.clock()) {
    return {
      ...c,
      startsAt: new Date(c.startsAt).toISOString(),
      endsAt: new Date(c.endsAt).toISOString(),
      participationDeadline: new Date(c.participationDeadline).toISOString(),
      publishedAt: c.publishedAt ? new Date(c.publishedAt).toISOString() : null,
      createdAt: new Date(c.createdAt).toISOString(),
      updatedAt: new Date(c.updatedAt).toISOString(),
      bannerImageUrl: this.d.media.publicUrl(c.bannerImageKey),
      displayStatus: scheduleDisplayStatus(c.status, { startsAt: c.startsAt, endsAt: c.endsAt }, now),
      participationOpen: c.status === CampaignStatus.PUBLISHED && now <= c.participationDeadline && now < c.endsAt,
    };
  }

  async list(filter: CampaignFilter) {
    const page = await this.d.repo.listCampaigns(filter);
    return { total: page.total, items: page.items.map((c) => this.view(c)) };
  }

  async get(id: string) {
    const c = await this.d.repo.findCampaign(id);
    if (!c) throw new NotFoundError("campaign_not_found");
    return this.view(c);
  }

  async create(fields: CampaignFields, ctx: AuditContext) {
    const now = this.clock();
    if (fields.endsAt <= now) throw bad(400, "campaign_window_in_past");
    const id = randomUUID();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      await tx.insertCampaign(id, fields, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.CAMPAIGN, id, "CREATED", null, fields));
      const ev = [marketingAdminChanged(MarketingEntity.CAMPAIGN, id, "CREATED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  async update(id: string, fields: CampaignFields, expected: number, ctx: AuditContext) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    let oldBanner: string | null = null;
    await this.d.repo.transaction(async (tx) => {
      const c = await tx.lockCampaign(id);
      if (!c) throw new NotFoundError("campaign_not_found");
      if (c.revision !== expected) throw bad(409, "revision_conflict");
      if (c.status === CampaignStatus.ARCHIVED) throw bad(409, "campaign_archived");
      if (c.status !== CampaignStatus.DRAFT) {
        for (const key of Object.keys(fields) as Array<keyof CampaignFields>) {
          if (!PRESENTATION_FIELDS.includes(key) && !sameValue(fields[key], c[key])) throw bad(409, "campaign_rules_frozen");
        }
        if (fields.participationDeadline < c.participationDeadline) throw bad(409, "participation_deadline_cannot_move_earlier");
      } else if (fields.endsAt <= now) {
        throw bad(400, "campaign_window_in_past");
      }
      oldBanner = c.bannerImageKey;
      await tx.updateCampaign(id, fields, c.revision + 1, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.CAMPAIGN, id, "UPDATED", c, fields));
      const ev = [marketingAdminChanged(MarketingEntity.CAMPAIGN, id, "UPDATED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    deleteReplacedImage(this.d.media, oldBanner, fields.bannerImageKey);
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  async publish(id: string, expected: number, ctx: AuditContext) {
    const now = this.clock();
    const current = await this.d.repo.findCampaign(id);
    if (!current) throw new NotFoundError("campaign_not_found");
    const firstPublish = current.status === CampaignStatus.DRAFT;
    // Who to tell: the eligible stores (operational notification, D-P7), resolved before the write
    let recipients: VendorInfo[] = [];
    if (firstPublish) {
      try {
        recipients = (await this.d.vendors.allVisible()).filter((v) => isVendorEligible(current, v));
      } catch (err) {
        // Publishing doesn't depend on the notification; merchants still see the campaign
        Logger.warn("[marketing] could not resolve campaign recipients", { campaignId: id, error: String((err as Error)?.message ?? err) });
      }
    }
    return this.transition(id, expected, ctx, "PUBLISHED", (c) => {
      if (c.status !== CampaignStatus.DRAFT && c.status !== CampaignStatus.PAUSED) throw bad(409, "campaign_not_publishable");
      if (c.endsAt <= now) throw bad(409, "campaign_window_in_past");
      const events =
        c.status === CampaignStatus.DRAFT && recipients.length > 0
          ? [
              marketingEvent(
                EventType.CAMPAIGN_PUBLISHED,
                {
                  campaignId: c.id,
                  revision: c.revision + 1,
                  campaignTitleAr: c.titleAr,
                  campaignTitleEn: c.titleEn,
                  participationDeadline: new Date(c.participationDeadline).toISOString(),
                  vendorUserIds: recipients.filter((v) => campaignSubmissionBlock({ ...c, status: CampaignStatus.PUBLISHED }, v, now) === null).map((v) => v.userId),
                },
                now,
              ),
            ]
          : [];
      return { status: CampaignStatus.PUBLISHED, events, publishedAt: now };
    });
  }

  async pause(id: string, expected: number, ctx: AuditContext) {
    return this.transition(id, expected, ctx, "PAUSED", (c) => {
      if (c.status !== CampaignStatus.PUBLISHED) throw bad(409, "campaign_not_published");
      return { status: CampaignStatus.PAUSED, events: [] };
    });
  }

  async archive(id: string, expected: number, ctx: AuditContext) {
    return this.transition(id, expected, ctx, "ARCHIVED", (c) => {
      if (c.status === CampaignStatus.ARCHIVED) throw bad(409, "campaign_archived");
      return { status: CampaignStatus.ARCHIVED, events: [] };
    });
  }

  private async transition(
    id: string,
    expected: number,
    ctx: AuditContext,
    action: string,
    decide: (c: Campaign) => { status: CampaignStatus; events: OutboxEvent[]; publishedAt?: number },
  ) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      const c = await tx.lockCampaign(id);
      if (!c) throw new NotFoundError("campaign_not_found");
      if (c.revision !== expected) throw bad(409, "revision_conflict");
      const next = decide(c);
      await tx.setCampaignStatus(id, next.status, c.revision + 1, ctx.actorUserId, next.publishedAt);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.CAMPAIGN, id, action, { status: c.status }, { status: next.status }));
      const ev = [...next.events, marketingAdminChanged(MarketingEntity.CAMPAIGN, id, action, ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.get(id);
  }

  // ── merchant side ──

  /** Published campaigns this store may join (or has joined), newest deadline first. */
  async openForVendor(vendor: VendorInfo) {
    const now = this.clock();
    const campaigns = await this.d.repo.listOpenCampaigns(now);
    return campaigns
      .filter((c) => isVendorEligible(c, vendor))
      .map((c) => ({ ...this.view(c, now), submissionBlock: campaignSubmissionBlock(c, vendor, now), eligibleVendorIds: undefined, createdBy: undefined, updatedBy: undefined }));
  }

  async getForVendor(vendor: VendorInfo, id: string) {
    const c = await this.d.repo.findCampaign(id);
    // Drafts, archived and not-eligible campaigns don't exist for a merchant
    if (!c || c.status === CampaignStatus.DRAFT || c.status === CampaignStatus.ARCHIVED || !isVendorEligible(c, vendor)) throw new NotFoundError("campaign_not_found");
    const now = this.clock();
    return { ...this.view(c, now), submissionBlock: campaignSubmissionBlock(c, vendor, now), eligibleVendorIds: undefined, createdBy: undefined, updatedBy: undefined };
  }
}
