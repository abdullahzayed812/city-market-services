import { MarketingEventType } from "@city-market/shared";
import { IMarketingRepository } from "../../core/interfaces/marketing.repository";
import { StatEventInput } from "../validation/marketing.validation";

// Impressions and clicks per day (UTC), aggregated in the batch before one upsert per key.
// Counts only: no user id, device or location is stored.

export class MarketingStatsService {
  constructor(private readonly d: { repo: IMarketingRepository; clock?: () => number }) {}

  async record(events: StatEventInput[]): Promise<number> {
    if (events.length === 0) return 0;
    const date = new Date((this.d.clock ?? Date.now)()).toISOString().slice(0, 10);
    const rows = new Map<string, { date: string; entityType: StatEventInput["entityType"]; entityId: string; placementKey: string; impressions: number; clicks: number }>();
    for (const e of events) {
      const key = `${e.entityType}:${e.entityId}:${e.placementKey}`;
      const row = rows.get(key) ?? { date, entityType: e.entityType, entityId: e.entityId, placementKey: e.placementKey, impressions: 0, clicks: 0 };
      if (e.type === MarketingEventType.IMPRESSION) row.impressions++;
      else row.clicks++;
      rows.set(key, row);
    }
    await this.d.repo.addStats([...rows.values()]);
    return events.length;
  }

  async summary(entityType: StatEventInput["entityType"], ids: string[], from: string, to: string) {
    const rows = await this.d.repo.statsFor(entityType, ids, from, to);
    return rows.map((r) => ({ ...r, ctr: r.impressions > 0 ? Math.round((r.clicks / r.impressions) * 10000) / 100 : 0 }));
  }
}
