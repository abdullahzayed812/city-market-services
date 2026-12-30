import { randomUUID } from "crypto";
import { AppError, HomeSection, HomeSectionStyle, HomeSectionType, MarketingApp, NotFoundError } from "@city-market/shared";
import { AuditContext } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { MarketingEntity } from "../../core/entities/marketing.entity";
import { ICache } from "../../core/interfaces/cache";
import { IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { EventDispatcher } from "./event-relay.service";
import { auditEntry, bumpContentGeneration, dispatchAfterCommit, marketingAdminChanged } from "./marketing-common";

// The Customer homepage layout: one editable draft and immutable published versions. Publish
// copies the draft into a new version; rollback publishes an old version's sections as a new
// version (history never rewritten). Until the first publish, customers get DEFAULT_HOME_SECTIONS
// (today's homepage), so nothing changes for them before an admin publishes.

export const HOME_APP = MarketingApp.CUSTOMER;

/** Fixed ids: the default layout is stable across restarts (clients may key on section ids). */
export const DEFAULT_HOME_SECTIONS: HomeSection[] = [
  { id: "00000000-0000-4000-8000-000000000001", type: HomeSectionType.LOCATION_HEADER, enabled: true, title: null, style: HomeSectionStyle.LIST, limit: 1, source: { kind: "NONE" }, visibility: {}, showSeeAll: false },
  { id: "00000000-0000-4000-8000-000000000002", type: HomeSectionType.SEARCH, enabled: true, title: null, style: HomeSectionStyle.LIST, limit: 1, source: { kind: "NONE" }, visibility: {}, showSeeAll: false },
  {
    id: "00000000-0000-4000-8000-000000000003",
    type: HomeSectionType.BANNER_CAROUSEL,
    enabled: true,
    title: null,
    style: HomeSectionStyle.CAROUSEL,
    limit: 10,
    source: { kind: "PLACEMENT", placementKey: "CUSTOMER_HOME_HERO" },
    visibility: {},
    showSeeAll: false,
  },
  {
    id: "00000000-0000-4000-8000-000000000004",
    type: HomeSectionType.CATEGORIES,
    enabled: true,
    title: { ar: "الأقسام", en: "Categories" },
    style: HomeSectionStyle.CAROUSEL,
    limit: 20,
    source: { kind: "CATEGORIES", mode: "ALL" },
    visibility: {},
    showSeeAll: false,
  },
  {
    id: "00000000-0000-4000-8000-000000000005",
    type: HomeSectionType.OFFERS,
    enabled: true,
    title: { ar: "العروض", en: "Offers" },
    style: HomeSectionStyle.CAROUSEL,
    limit: 10,
    source: { kind: "OFFERS", mode: "ALL_ACTIVE" },
    visibility: {},
    showSeeAll: true,
  },
  {
    id: "00000000-0000-4000-8000-000000000006",
    type: HomeSectionType.STORES,
    enabled: true,
    title: { ar: "المتاجر القريبة", en: "Nearby stores" },
    style: HomeSectionStyle.CAROUSEL,
    limit: 10,
    source: { kind: "STORES", mode: "NEARBY", radiusKm: 10 },
    visibility: {},
    showSeeAll: true,
  },
  {
    id: "00000000-0000-4000-8000-000000000007",
    type: HomeSectionType.PRODUCTS,
    enabled: true,
    title: { ar: "الأكثر مبيعاً", en: "Best sellers" },
    style: HomeSectionStyle.CAROUSEL,
    limit: 10,
    source: { kind: "PRODUCTS", mode: "BEST_SELLING", days: 30 },
    visibility: {},
    showSeeAll: false,
  },
  {
    id: "00000000-0000-4000-8000-000000000008",
    type: HomeSectionType.STORES,
    enabled: true,
    title: { ar: "كل المتاجر", en: "All stores" },
    style: HomeSectionStyle.LIST,
    limit: 20,
    source: { kind: "STORES", mode: "ALL" },
    visibility: {},
    showSeeAll: true,
  },
];

export interface HomeLayoutServiceDeps {
  repo: IMarketingRepository;
  cache: ICache;
  dispatcher?: EventDispatcher;
  clock?: () => number;
}

const bad = (status: number, code: string) => new AppError(status, code);
const PUBLISHED_CACHE_TTL_S = 30;

export class HomeLayoutService {
  private readonly clock: () => number;

  constructor(private readonly d: HomeLayoutServiceDeps) {
    this.clock = d.clock ?? Date.now;
  }

  async getDraft() {
    const layout = await this.d.repo.findHomeLayout(HOME_APP);
    if (!layout) return { appKey: HOME_APP, sections: DEFAULT_HOME_SECTIONS, draftRevision: 0, publishedVersion: null, updatedAt: null, isDefault: true };
    return {
      appKey: HOME_APP,
      sections: layout.draftSections,
      draftRevision: layout.draftRevision,
      publishedVersion: layout.publishedVersion,
      updatedAt: layout.updatedAt ? new Date(layout.updatedAt).toISOString() : null,
      isDefault: false,
    };
  }

  /** expectedRevision 0 = the first save (no draft row yet). */
  async saveDraft(sections: HomeSection[], expected: number, ctx: AuditContext) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    await this.d.repo.transaction(async (tx) => {
      let layout = await tx.lockHomeLayout(HOME_APP);
      if (!layout) {
        if (expected !== 0) throw bad(409, "revision_conflict");
        await tx.insertHomeLayout(HOME_APP, DEFAULT_HOME_SECTIONS, ctx.actorUserId);
        layout = await tx.lockHomeLayout(HOME_APP);
        expected = layout!.draftRevision;
      }
      if (layout!.draftRevision !== expected) throw bad(409, "revision_conflict");
      await tx.saveHomeDraft(HOME_APP, sections, layout!.draftRevision + 1, ctx.actorUserId);
      await tx.insertAudit(auditEntry(ctx, MarketingEntity.HOME_LAYOUT, HOME_APP, "DRAFT_SAVED", { draftRevision: layout!.draftRevision }, { draftRevision: layout!.draftRevision + 1, sectionCount: sections.length }));
      const ev = [marketingAdminChanged(MarketingEntity.HOME_LAYOUT, HOME_APP, "DRAFT_SAVED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
    });
    dispatchAfterCommit(this.d.dispatcher, events);
    return this.getDraft();
  }

  async publish(expected: number, note: string | null, ctx: AuditContext) {
    return this.publishSections(expected, note, ctx, null);
  }

  /** Publishes an old version's sections as a new version (and makes them the draft). */
  async rollback(version: number, expected: number, note: string | null, ctx: AuditContext) {
    const old = await this.d.repo.findHomeVersion(HOME_APP, version);
    if (!old) throw new NotFoundError("home_layout_version_not_found");
    return this.publishSections(expected, note ?? `rollback to v${version}`, ctx, old.sections);
  }

  private async publishSections(expected: number, note: string | null, ctx: AuditContext, override: HomeSection[] | null) {
    const now = this.clock();
    const events: OutboxEvent[] = [];
    let published = 0;
    await this.d.repo.transaction(async (tx) => {
      const layout = await tx.lockHomeLayout(HOME_APP);
      if (!layout) throw bad(409, "home_layout_draft_missing");
      if (layout.draftRevision !== expected) throw bad(409, "revision_conflict");
      const sections = override ?? layout.draftSections;
      const version = (await tx.maxHomeVersion(HOME_APP)) + 1;
      const draftRevision = layout.draftRevision + 1;
      if (override) await tx.saveHomeDraft(HOME_APP, sections, draftRevision, ctx.actorUserId);
      await tx.insertHomeVersion(HOME_APP, version, sections, note ? note.slice(0, 255) : null, ctx.actorUserId);
      await tx.setPublishedVersion(HOME_APP, version, draftRevision, ctx.actorUserId);
      await tx.insertAudit(
        auditEntry(ctx, MarketingEntity.HOME_LAYOUT, HOME_APP, override ? "ROLLED_BACK" : "PUBLISHED", { publishedVersion: layout.publishedVersion }, { publishedVersion: version, sectionCount: sections.length }, note),
      );
      const ev = [marketingAdminChanged(MarketingEntity.HOME_LAYOUT, HOME_APP, "PUBLISHED", ctx.actorUserId, now)];
      await tx.enqueueEvents(ev);
      events.push(...ev);
      published = version;
    });
    await bumpContentGeneration(this.d.cache, now);
    dispatchAfterCommit(this.d.dispatcher, events);
    return { ...(await this.getDraft()), publishedVersion: published };
  }

  async versions(limit = 50) {
    return (await this.d.repo.listHomeVersions(HOME_APP, limit)).map((v) => ({ ...v, publishedAt: new Date(v.publishedAt).toISOString() }));
  }

  async version(version: number) {
    const v = await this.d.repo.findHomeVersion(HOME_APP, version);
    if (!v) throw new NotFoundError("home_layout_version_not_found");
    return { ...v, publishedAt: new Date(v.publishedAt).toISOString() };
  }

  /** The published layout customers get (default until the first publish). Cached briefly. */
  async published(generation: number): Promise<{ version: number; sections: HomeSection[] }> {
    const key = `mem:mkt:v1:home-layout:${generation}`;
    const cached = await this.d.cache.getJson<{ version: number; sections: HomeSection[] }>(key);
    if (cached) return cached;
    const layout = await this.d.repo.findHomeLayout(HOME_APP);
    let out = { version: 0, sections: DEFAULT_HOME_SECTIONS };
    if (layout?.publishedVersion) {
      const v = await this.d.repo.findHomeVersion(HOME_APP, layout.publishedVersion);
      if (v) out = { version: v.version, sections: v.sections };
    }
    await this.d.cache.setJson(key, out, PUBLISHED_CACHE_TTL_S);
    return out;
  }
}

export const newSectionId = () => randomUUID();
