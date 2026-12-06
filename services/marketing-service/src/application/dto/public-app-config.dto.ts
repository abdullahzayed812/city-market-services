import {
  AppExperienceBlockingMode,
  AppExperienceContent,
  AppExperienceForceUpdate,
  AppExperienceKey,
  AppExperienceModeSource,
  AppExperienceResolution,
  AppExperienceRuleMode,
  ClientPlatform,
} from "@city-market/shared";

// The public response of GET /public/app-config/:appKey (docs/mem-public-app-config.md).
// Built field by field from the resolver's output: never by spreading a row or entity, so a
// column added later (admin notes, emergency reason, created_by, audit data) can't leak.

export interface PublicAppConfigEffective {
  mode: AppExperienceBlockingMode;
  source: AppExperienceModeSource;
  blocking: boolean;
  blockNewWork: boolean;
  allowActiveWork: boolean;
  ruleId: string | null;
  endsAt: string | null;
  content: AppExperienceContent | null;
  forceUpdate: AppExperienceForceUpdate | null;
}

export interface PublicAppConfigAnnouncement {
  ruleId: string;
  startsAt: string;
  endsAt: string | null;
  dismissible: boolean;
  content: AppExperienceContent;
}

export interface PublicAppConfigUpcoming {
  ruleId: string;
  mode: AppExperienceRuleMode;
  startsAt: string;
  endsAt: string | null;
}

export interface PublicAppConfig {
  appKey: AppExperienceKey;
  configVersion: number;
  /** Server clock when the response was built (ISO-8601 UTC). Lets clients correct skew. */
  serverTime: string;
  effective: PublicAppConfigEffective;
  announcement: PublicAppConfigAnnouncement | null;
  upcoming: PublicAppConfigUpcoming[];
  nextTransitionAt: string | null;
  client: { platform: ClientPlatform | null; version: string | null };
  /** How often a running client re-fetches. */
  refreshIntervalSeconds: number;
  /** How long, from fetch time, a client may keep using this response when it can't refresh. */
  maxStaleSeconds: number;
}

/** At most this many upcoming rules are listed (earliest first). */
export const MAX_PUBLIC_UPCOMING = 10;

const content = (c: AppExperienceContent): AppExperienceContent => ({
  titleAr: c.titleAr,
  titleEn: c.titleEn,
  bodyAr: c.bodyAr,
  bodyEn: c.bodyEn,
  imageUrl: c.imageUrl,
  countdownTo: c.countdownTo,
  ctaLabelAr: c.ctaLabelAr,
  ctaLabelEn: c.ctaLabelEn,
  ctaUrl: c.ctaUrl,
});

export const toPublicAppConfig = (
  r: AppExperienceResolution,
  meta: { configVersion: number; refreshIntervalSeconds: number; maxStaleSeconds: number },
): PublicAppConfig => {
  const e = r.effective;
  const fu = e.forceUpdate;
  const a = r.announcement;
  return {
    appKey: r.appKey,
    configVersion: meta.configVersion,
    serverTime: r.evaluatedAt,
    effective: {
      mode: e.mode,
      source: e.source,
      blocking: e.blocking,
      blockNewWork: e.blockNewWork,
      allowActiveWork: e.allowActiveWork,
      ruleId: e.ruleId,
      endsAt: e.endsAt,
      content: e.content ? content(e.content) : null,
      forceUpdate: fu ? { platform: fu.platform, minVersion: fu.minVersion, latestVersion: fu.latestVersion, storeUrl: fu.storeUrl } : null,
    },
    announcement: a ? { ruleId: a.ruleId, startsAt: a.startsAt, endsAt: a.endsAt, dismissible: a.dismissible, content: content(a.content) } : null,
    upcoming: r.upcoming.slice(0, MAX_PUBLIC_UPCOMING).map((u) => ({ ruleId: u.ruleId, mode: u.mode, startsAt: u.startsAt, endsAt: u.endsAt })),
    nextTransitionAt: r.nextTransitionAt,
    client: { platform: r.client.platform, version: r.client.version },
    refreshIntervalSeconds: meta.refreshIntervalSeconds,
    maxStaleSeconds: meta.maxStaleSeconds,
  };
};
