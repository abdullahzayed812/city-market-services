import { createHash } from "crypto";
import {
  AppError,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceMode,
  AppExperienceModeSource,
  AppExperienceRuleInput,
  resolveAppExperience,
} from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { ICache } from "../../core/interfaces/cache";
import { IAppExperienceConfigRepository } from "../../core/interfaces/app-experience-config.repository";
import { IAppExperienceRuleRepository } from "../../core/interfaces/app-experience-rule.repository";
import { PublicAppConfig, toPublicAppConfig } from "../dto/public-app-config.dto";

// Approved cache policy (plan §2.4, Q-2)
/** HTTP Cache-Control max-age, further capped by the next rule start/end. */
export const HTTP_MAX_AGE_SECONDS = 30;
/** How often a running client re-fetches (client contract; mobile/web implement it later). */
export const REFRESH_INTERVAL_SECONDS = 5 * 60;
/** Offline cap for a cached MAINTENANCE / COMING_SOON / EMERGENCY (and NORMAL) response. */
export const MAX_STALE_SECONDS = 24 * 60 * 60;
/** Offline cap for a cached FORCE_UPDATE; the client re-checks its installed version too. */
export const MAX_STALE_FORCE_UPDATE_SECONDS = 7 * 24 * 60 * 60;
/** Redis lifetime of one app's raw snapshot (config + live rules, never a resolved result). */
export const SNAPSHOT_TTL_SECONDS = 30;

/** Redis key of an app's snapshot ("mem:" is added by the cache). Writes (P1-06) delete it. */
export const appConfigSnapshotKey = (appKey: AppExperienceKey) => `appcfg:v1:${appKey}`;

/**
 * Lifetime of an app's version fence (mem:appcfg:v1:{appKey}:fence), renewed by every admin
 * write. Far longer than any request, so a delayed snapshot write is always judged against
 * it; short enough that the fence clears itself after a database reset (config_version
 * starting again at 1), which until then only costs cache hits, never correctness.
 */
export const SNAPSHOT_FENCE_TTL_SECONDS = 60 * 60;

/**
 * Exactly what resolution needs, and nothing an admin wrote for other admins: no emergency
 * reason, no set-by / updated-by, no rule status history. Rule instants are epoch ms.
 */
export interface AppConfigSnapshot {
  v: 1;
  config: {
    appKey: AppExperienceKey;
    minVersionAndroid: string | null;
    minVersionIos: string | null;
    latestVersionAndroid: string | null;
    latestVersionIos: string | null;
    storeUrlAndroid: string | null;
    storeUrlIos: string | null;
    emergencyMode: AppExperienceEmergencyMode;
    emergencyBlockNewWork: boolean;
    configVersion: number;
  };
  rules: AppExperienceRuleInput[];
}

export interface PublicAppConfigResult {
  body: PublicAppConfig;
  etag: string;
  /** Cache-Control max-age for this response. */
  maxAgeSeconds: number;
}

/** 503: the configuration could not be read. Clients keep a valid cache, or fall back to NORMAL. */
export class AppConfigUnavailableError extends AppError {
  constructor() {
    super(503, "app_config_unavailable");
  }
}

const isSnapshot = (x: any, appKey: AppExperienceKey): x is AppConfigSnapshot =>
  !!x &&
  x.v === 1 &&
  !!x.config &&
  x.config.appKey === appKey &&
  Number.isFinite(x.config.configVersion) &&
  typeof x.config.emergencyMode === "string" &&
  Array.isArray(x.rules);

export interface PublicAppConfigServiceDeps {
  configs: IAppExperienceConfigRepository;
  rules: IAppExperienceRuleRepository;
  cache: ICache;
  /** Epoch ms. Read exactly once per request. */
  clock?: () => number;
}

// The read path of App Experience Control. The time-dependent part (which rule is active,
// what starts next) is always computed per request from `now`, so an ended maintenance or
// emergency is never served from a cache entry, and a rule starting at T applies from T
// without any write. Only the raw rows are cached, for at most SNAPSHOT_TTL_SECONDS.
export class PublicAppConfigService {
  private readonly clock: () => number;

  constructor(private readonly deps: PublicAppConfigServiceDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  async get(appKey: AppExperienceKey, client: { platform: string | null; version: string | null }): Promise<PublicAppConfigResult> {
    const now = this.clock();
    const snapshot = await this.loadSnapshot(appKey, now);

    // The one shared resolver (P1-01): precedence, windows, ties, version gating
    const resolution = resolveAppExperience(snapshot.config, snapshot.rules, { now, platform: client.platform, version: client.version });

    const body = toPublicAppConfig(resolution, {
      configVersion: snapshot.config.configVersion,
      refreshIntervalSeconds: REFRESH_INTERVAL_SECONDS,
      maxStaleSeconds: maxStaleSeconds(resolution.effective.mode, resolution.effective.source, resolution.effective.endsAt, now),
    });

    let maxAgeSeconds = HTTP_MAX_AGE_SECONDS;
    if (body.nextTransitionAt) {
      maxAgeSeconds = Math.max(0, Math.min(maxAgeSeconds, Math.floor((Date.parse(body.nextTransitionAt) - now) / 1000)));
    }
    return { body, etag: etagOf(body), maxAgeSeconds };
  }

  private async loadSnapshot(appKey: AppExperienceKey, now: number): Promise<AppConfigSnapshot> {
    const key = appConfigSnapshotKey(appKey);
    const cached = await this.deps.cache.getJson<unknown>(key);
    if (isSnapshot(cached, appKey)) return cached;
    // A malformed entry is treated as a miss and overwritten below

    let snapshot: AppConfigSnapshot;
    try {
      // Config first, rules second (not in parallel): every write bumps config_version in the
      // same transaction as its change, so rules read after the config row are at least as new
      // as its version. The snapshot's version label is then never NEWER than its data, which
      // is what lets the version fence (setVersioned) refuse every stale snapshot.
      const config = await this.deps.configs.findByKey(appKey);
      if (!config) {
        // A valid key without its baseline row: the seed is missing. Never guess a mode.
        Logger.error(`[marketing] app_experience_configs has no row for ${appKey}; run the marketing seed`);
        throw new AppConfigUnavailableError();
      }
      const rules = await this.deps.rules.findLiveByAppKey(appKey, now);
      snapshot = {
        v: 1,
        config: {
          appKey: config.appKey,
          minVersionAndroid: config.minVersionAndroid,
          minVersionIos: config.minVersionIos,
          latestVersionAndroid: config.latestVersionAndroid,
          latestVersionIos: config.latestVersionIos,
          storeUrlAndroid: config.storeUrlAndroid,
          storeUrlIos: config.storeUrlIos,
          emergencyMode: config.emergencyMode,
          emergencyBlockNewWork: config.emergencyBlockNewWork,
          configVersion: config.configVersion,
        },
        rules: rules.map((r) => ({
          id: r.id,
          appKey: r.appKey,
          mode: r.mode,
          status: r.status,
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          priority: r.priority,
          allowActiveWork: r.allowActiveWork,
          blockNewWork: r.blockNewWork,
          dismissible: r.dismissible,
          titleAr: r.titleAr,
          titleEn: r.titleEn,
          bodyAr: r.bodyAr,
          bodyEn: r.bodyEn,
          imageUrl: r.imageUrl,
          countdownTo: r.countdownTo,
          ctaLabelAr: r.ctaLabelAr,
          ctaLabelEn: r.ctaLabelEn,
          ctaUrl: r.ctaUrl,
        })),
      };
    } catch (err) {
      if (err instanceof AppConfigUnavailableError) throw err;
      Logger.warn(`[marketing] app config read failed for ${appKey}`, { error: err instanceof Error ? err.message : String(err) });
      throw new AppConfigUnavailableError();
    }

    // Refused when an admin write has committed a newer version since these rows were read
    // (the snapshot is still used for this one request, which started before that commit)
    await this.deps.cache.setVersioned(key, snapshot, SNAPSHOT_TTL_SECONDS, snapshot.config.configVersion);
    return snapshot;
  }
}

/**
 * Offline lifetime of a response (Q-2). A rule-driven block never outlives its rule's end;
 * an emergency (no end time) is capped at 24 h; a force update at 7 days.
 */
export function maxStaleSeconds(mode: AppExperienceMode, source: AppExperienceModeSource, endsAt: string | null, now: number): number {
  if (mode === AppExperienceMode.FORCE_UPDATE) return MAX_STALE_FORCE_UPDATE_SECONDS;
  if (source === AppExperienceModeSource.RULE && endsAt) {
    return Math.max(0, Math.min(MAX_STALE_SECONDS, Math.floor((Date.parse(endsAt) - now) / 1000)));
  }
  return MAX_STALE_SECONDS;
}

/**
 * Strong ETag of the resolved payload. serverTime and maxStaleSeconds change with the clock
 * alone, so they are left out: the tag changes only when what the client must show changes.
 */
export function etagOf(body: PublicAppConfig): string {
  const { serverTime: _t, maxStaleSeconds: _s, ...stable } = body;
  return `"${createHash("sha256").update(JSON.stringify(stable)).digest("base64url").slice(0, 32)}"`;
}
