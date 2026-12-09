// App Experience client core (MEM P1-18.3): the platform-neutral rules every gated app
// (mobile and web) applies to the public app config. Pure functions only: no clock, no I/O,
// no React, no React Native, no DOM. The caller passes `now` (device epoch ms).
//
// Contract: docs/mem/mem-public-app-config.md (P1-05) §3–§5. The server is authoritative; a
// client gate is UX, never a security boundary.
//
// Time model:
//   - `fetchedAt` and every `*At` returned by this module are DEVICE epoch milliseconds.
//   - Server instants (`endsAt`, `nextTransitionAt`, announcement window) are converted with
//     `skewMs = serverTime − deviceNowAtFetch`: deviceInstant = serverInstant − skewMs.

import { AppExperienceKey, AppExperienceMode, AppExperienceModeSource, AppExperienceRuleMode, ClientPlatform } from "../../enums/app-experience.enum.js";
import { APP_EXPERIENCE_HEADERS } from "./headers.js";
import { AppExperienceContent, parseAppExperienceKey, parseClientPlatform, toEpochMillis } from "./resolve.js";
import { compareVersions } from "./version.js";

// ---------------------------------------------------------------------------
// Constants (approved P1-18 decisions)

/** Longest the app waits for the first config answer before it starts anyway (decision 2.5). */
export const APP_CONFIG_STARTUP_TIMEOUT_MS = 2_000;
/** A single config request is abandoned after this long (then treated as a failure). */
export const APP_CONFIG_FETCH_TIMEOUT_MS = 10_000;
/** Used when a response carries no usable refreshIntervalSeconds (server default, contract §3). */
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 300;
/** Bounds for the server-provided refresh interval, so a bad value can't cause a storm. */
export const MIN_REFRESH_INTERVAL_SECONDS = 30;
export const MAX_REFRESH_INTERVAL_SECONDS = 3_600;
/** Failure backoff: base, doubled per consecutive failure, capped. */
export const FAILURE_BACKOFF_BASE_MS = 15_000;
export const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
/** Longest Retry-After honoured. */
export const MAX_RETRY_AFTER_MS = 60 * 60_000;
/** Fetch this long after a server transition instant, so the server has crossed it too. */
export const TRANSITION_GRACE_MS = 1_000;
/** Longest a client sleeps between local re-evaluations (guards against device clock jumps). */
export const MAX_WAKE_DELAY_MS = 60_000;
export const MIN_WAKE_DELAY_MS = 250;
/** Polling jitter (± fraction of the interval), so devices behind one NAT don't sync up. */
export const REFRESH_JITTER_FRACTION = 0.1;
/** Same limits as the server's ?version= check (public-app-config.controller.ts). */
const MAX_VERSION_PARAM_LENGTH = 64;
const VERSION_CHARS = /^[\x21-\x7e]+$/;

/** Stable error code of the backend's new-work refusal (AppUnavailableError.CODE). */
export const APP_UNAVAILABLE_CODE = "app_unavailable";

/** Version of the persisted cache record layout. A different value is discarded. */
export const APP_CONFIG_CACHE_SCHEMA = 1;

// ---------------------------------------------------------------------------
// Public response types (mirror of services/marketing-service/src/application/dto/public-app-config.dto.ts;
// kept in step by services/marketing-service/src/__tests__/client-contract.test.ts)

export type PublicAppConfigBlockingMode =
  | AppExperienceMode.NORMAL
  | AppExperienceMode.COMING_SOON
  | AppExperienceMode.MAINTENANCE
  | AppExperienceMode.FORCE_UPDATE;

export interface PublicAppConfigForceUpdate {
  platform: ClientPlatform.ANDROID | ClientPlatform.IOS;
  minVersion: string;
  latestVersion: string | null;
  storeUrl: string | null;
}

export interface PublicAppConfigEffective {
  mode: PublicAppConfigBlockingMode;
  source: AppExperienceModeSource;
  blocking: boolean;
  blockNewWork: boolean;
  allowActiveWork: boolean;
  ruleId: string | null;
  endsAt: string | null;
  content: AppExperienceContent | null;
  forceUpdate: PublicAppConfigForceUpdate | null;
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
  serverTime: string;
  effective: PublicAppConfigEffective;
  announcement: PublicAppConfigAnnouncement | null;
  upcoming: PublicAppConfigUpcoming[];
  nextTransitionAt: string | null;
  client: { platform: ClientPlatform | null; version: string | null };
  refreshIntervalSeconds: number;
  maxStaleSeconds: number;
}

// ---------------------------------------------------------------------------
// Strict parsing. Anything malformed → null (the caller treats it as a failed fetch, which
// falls back to a valid cache or NORMAL). Unknown extra fields are dropped, never copied.

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const BLOCKING_MODES = new Set<string>([AppExperienceMode.NORMAL, AppExperienceMode.COMING_SOON, AppExperienceMode.MAINTENANCE, AppExperienceMode.FORCE_UPDATE]);
const SOURCES = new Set<string>(Object.values(AppExperienceModeSource));
const RULE_MODES = new Set<string>(Object.values(AppExperienceRuleMode));

class Invalid extends Error {}
const fail = (what: string): never => {
  throw new Invalid(what);
};
const str = (v: unknown, what: string): string => (typeof v === "string" && v.length > 0 ? v : fail(what));
const strOrNull = (v: unknown, what: string): string | null => (v === null || v === undefined ? null : typeof v === "string" ? v : fail(what));
const bool = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : fail(what));
const instant = (v: unknown, what: string): string => (typeof v === "string" && toEpochMillis(v) !== null ? v : fail(what));
const instantOrNull = (v: unknown, what: string): string | null => (v === null || v === undefined ? null : instant(v, what));
const nonNegInt = (v: unknown, what: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail(what));

const parseContent = (v: unknown, what: string): AppExperienceContent => {
  if (!isRec(v)) return fail(what);
  return {
    titleAr: strOrNull(v.titleAr, `${what}.titleAr`),
    titleEn: strOrNull(v.titleEn, `${what}.titleEn`),
    bodyAr: strOrNull(v.bodyAr, `${what}.bodyAr`),
    bodyEn: strOrNull(v.bodyEn, `${what}.bodyEn`),
    imageUrl: strOrNull(v.imageUrl, `${what}.imageUrl`),
    countdownTo: v.countdownTo === null || v.countdownTo === undefined ? null : instant(v.countdownTo, `${what}.countdownTo`),
    ctaLabelAr: strOrNull(v.ctaLabelAr, `${what}.ctaLabelAr`),
    ctaLabelEn: strOrNull(v.ctaLabelEn, `${what}.ctaLabelEn`),
    ctaUrl: strOrNull(v.ctaUrl, `${what}.ctaUrl`),
  };
};

const parseForceUpdate = (v: unknown): PublicAppConfigForceUpdate | null => {
  if (v === null || v === undefined) return null;
  if (!isRec(v)) return fail("forceUpdate");
  const platform = parseClientPlatform(v.platform);
  if (platform !== ClientPlatform.ANDROID && platform !== ClientPlatform.IOS) return fail("forceUpdate.platform");
  return {
    platform,
    minVersion: str(v.minVersion, "forceUpdate.minVersion"),
    latestVersion: strOrNull(v.latestVersion, "forceUpdate.latestVersion"),
    storeUrl: strOrNull(v.storeUrl, "forceUpdate.storeUrl"),
  };
};

const parseEffective = (v: unknown): PublicAppConfigEffective => {
  if (!isRec(v)) return fail("effective");
  if (typeof v.mode !== "string" || !BLOCKING_MODES.has(v.mode)) return fail("effective.mode");
  if (typeof v.source !== "string" || !SOURCES.has(v.source)) return fail("effective.source");
  const mode = v.mode as PublicAppConfigBlockingMode;
  const blocking = bool(v.blocking, "effective.blocking");
  // Internal consistency (contract §3): blocking ⇔ mode ≠ NORMAL; FORCE_UPDATE carries its data
  if (blocking !== (mode !== AppExperienceMode.NORMAL)) return fail("effective.blocking");
  const forceUpdate = parseForceUpdate(v.forceUpdate);
  if ((mode === AppExperienceMode.FORCE_UPDATE) !== (forceUpdate !== null)) return fail("effective.forceUpdate");
  return {
    mode,
    source: v.source as AppExperienceModeSource,
    blocking,
    blockNewWork: bool(v.blockNewWork, "effective.blockNewWork"),
    allowActiveWork: bool(v.allowActiveWork, "effective.allowActiveWork"),
    ruleId: strOrNull(v.ruleId, "effective.ruleId"),
    endsAt: instantOrNull(v.endsAt, "effective.endsAt"),
    content: v.content === null || v.content === undefined ? null : parseContent(v.content, "effective.content"),
    forceUpdate,
  };
};

const parseAnnouncement = (v: unknown): PublicAppConfigAnnouncement | null => {
  if (v === null || v === undefined) return null;
  if (!isRec(v)) return fail("announcement");
  return {
    ruleId: str(v.ruleId, "announcement.ruleId"),
    startsAt: instant(v.startsAt, "announcement.startsAt"),
    endsAt: instantOrNull(v.endsAt, "announcement.endsAt"),
    dismissible: bool(v.dismissible, "announcement.dismissible"),
    content: parseContent(v.content, "announcement.content"),
  };
};

const parseUpcoming = (v: unknown): PublicAppConfigUpcoming[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return fail("upcoming");
  return v.map((u, i) => {
    if (!isRec(u)) return fail(`upcoming[${i}]`);
    if (typeof u.mode !== "string" || !RULE_MODES.has(u.mode)) return fail(`upcoming[${i}].mode`);
    return {
      ruleId: str(u.ruleId, `upcoming[${i}].ruleId`),
      mode: u.mode as AppExperienceRuleMode,
      startsAt: instant(u.startsAt, `upcoming[${i}].startsAt`),
      endsAt: instantOrNull(u.endsAt, `upcoming[${i}].endsAt`),
    };
  });
};

const clampRefresh = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0
    ? Math.min(MAX_REFRESH_INTERVAL_SECONDS, Math.max(MIN_REFRESH_INTERVAL_SECONDS, Math.floor(v)))
    : DEFAULT_REFRESH_INTERVAL_SECONDS;

/**
 * Validates the `data` object of a 200 response. Returns a normalized copy, or null when the
 * body is not a usable config: unknown mode or source, missing or ill-typed field, zone-less
 * instant, inconsistent blocking/force-update data, or (when `expectedAppKey` is given) another
 * app's config.
 */
export function parsePublicAppConfig(input: unknown, expectedAppKey?: AppExperienceKey | null): PublicAppConfig | null {
  try {
    if (!isRec(input)) return fail("data");
    const appKey = parseAppExperienceKey(input.appKey) ?? fail("appKey");
    if (expectedAppKey && appKey !== expectedAppKey) return fail("appKey mismatch");
    const client = isRec(input.client) ? input.client : {};
    return {
      appKey,
      configVersion: nonNegInt(input.configVersion, "configVersion"),
      serverTime: instant(input.serverTime, "serverTime"),
      effective: parseEffective(input.effective),
      announcement: parseAnnouncement(input.announcement),
      upcoming: parseUpcoming(input.upcoming),
      nextTransitionAt: instantOrNull(input.nextTransitionAt, "nextTransitionAt"),
      client: {
        platform: parseClientPlatform(client.platform),
        version: typeof client.version === "string" ? client.version : null,
      },
      refreshIntervalSeconds: clampRefresh(input.refreshIntervalSeconds),
      maxStaleSeconds: nonNegInt(input.maxStaleSeconds, "maxStaleSeconds"),
    };
  } catch (err) {
    if (err instanceof Invalid) return null;
    throw err;
  }
}

/** Validates a whole 200 body: `{ success: true, data: {...} }`. */
export function parsePublicAppConfigResponse(body: unknown, expectedAppKey?: AppExperienceKey | null): PublicAppConfig | null {
  if (!isRec(body) || body.success !== true) return null;
  return parsePublicAppConfig(body.data, expectedAppKey);
}

// ---------------------------------------------------------------------------
// Cache record (persisted per app key)

export interface CachedAppConfig {
  schema: typeof APP_CONFIG_CACHE_SCHEMA;
  appKey: AppExperienceKey;
  config: PublicAppConfig;
  /** Strong ETag of the cached answer, when the transport could read it. */
  etag: string | null;
  /** Device epoch ms of the last 200 or 304. */
  fetchedAt: number;
  /** serverTime − device time at the 200 that produced `config`. */
  skewMs: number;
}

export function createCacheRecord(config: PublicAppConfig, opts: { etag?: string | null; deviceNow: number }): CachedAppConfig {
  const server = toEpochMillis(config.serverTime)!;
  return {
    schema: APP_CONFIG_CACHE_SCHEMA,
    appKey: config.appKey,
    config,
    etag: typeof opts.etag === "string" && opts.etag ? opts.etag : null,
    fetchedAt: opts.deviceNow,
    skewMs: server - opts.deviceNow,
  };
}

/** A 304 renews only `fetchedAt` (contract §5 rule 4); `endsAt`/`nextTransitionAt` caps stay. */
export function renewCacheRecord(cache: CachedAppConfig, deviceNow: number): CachedAppConfig {
  return { ...cache, fetchedAt: deviceNow };
}

export function serializeCacheRecord(cache: CachedAppConfig): string {
  return JSON.stringify(cache);
}

/** Reads a stored record. Corrupt, foreign-key, wrong-schema or future-dated records → null. */
export function parseCacheRecord(raw: unknown, expectedAppKey: AppExperienceKey, deviceNow?: number): CachedAppConfig | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRec(v) || v.schema !== APP_CONFIG_CACHE_SCHEMA || v.appKey !== expectedAppKey) return null;
  if (typeof v.fetchedAt !== "number" || !Number.isFinite(v.fetchedAt)) return null;
  if (typeof v.skewMs !== "number" || !Number.isFinite(v.skewMs)) return null;
  // A record "fetched" in the future (device clock moved back a lot) can't be trusted
  if (deviceNow !== undefined && v.fetchedAt > deviceNow + MAX_WAKE_DELAY_MS) return null;
  const config = parsePublicAppConfig(v.config, expectedAppKey);
  if (!config) return null;
  return {
    schema: APP_CONFIG_CACHE_SCHEMA,
    appKey: expectedAppKey,
    config,
    etag: typeof v.etag === "string" && v.etag ? v.etag : null,
    fetchedAt: v.fetchedAt,
    skewMs: v.skewMs,
  };
}

/** Server instant → device epoch ms. */
export const toDeviceTime = (serverInstant: string | null, skewMs: number): number | null => {
  const t = toEpochMillis(serverInstant);
  return t === null ? null : t - skewMs;
};

/**
 * Device instant until which a cached answer may be used (exclusive). The earliest of:
 *   - fetchedAt + maxStaleSeconds (every mode)
 *   - effective.endsAt, for a RULE-driven mode (the rule ends there)
 *   - nextTransitionAt, when the effective mode can change at a rule edge: sources RULE and
 *     DEFAULT. EMERGENCY and FORCE_UPDATE outrank every rule (precedence emergency > force
 *     update > maintenance > coming soon), so a rule edge cannot end them; their lifetime is
 *     maxStaleSeconds (24 h / 7 days).
 */
export function cacheExpiresAt(cache: CachedAppConfig): number {
  const c = cache.config;
  let until = cache.fetchedAt + c.maxStaleSeconds * 1000;
  const src = c.effective.source;
  if (src === AppExperienceModeSource.RULE && c.effective.endsAt) {
    until = Math.min(until, toDeviceTime(c.effective.endsAt, cache.skewMs)!);
  }
  if ((src === AppExperienceModeSource.RULE || src === AppExperienceModeSource.DEFAULT) && c.nextTransitionAt) {
    until = Math.min(until, toDeviceTime(c.nextTransitionAt, cache.skewMs)!);
  }
  return until;
}

export const isCacheValid = (cache: CachedAppConfig | null, deviceNow: number): cache is CachedAppConfig =>
  !!cache && deviceNow < cacheExpiresAt(cache);

// ---------------------------------------------------------------------------
// Evaluation: what the app shows now

export type AppExperienceGateKind = "NONE" | "MAINTENANCE" | "COMING_SOON" | "FORCE_UPDATE";

export interface AppExperienceView {
  appKey: AppExperienceKey;
  /** "config": from a valid cached/fresh answer. "default": fail-open NORMAL (no valid answer). */
  origin: "config" | "default";
  mode: PublicAppConfigBlockingMode;
  source: AppExperienceModeSource;
  gate: AppExperienceGateKind;
  /** EMERGENCY source: the app shows its built-in text (content is null). */
  emergency: boolean;
  blocking: boolean;
  blockNewWork: boolean;
  allowActiveWork: boolean;
  ruleId: string | null;
  /** Device epoch ms the blocking rule ends, or null. */
  endsAt: number | null;
  content: AppExperienceContent | null;
  forceUpdate: PublicAppConfigForceUpdate | null;
  /** The announcement to show now (never while blocking), or null. */
  announcement: PublicAppConfigAnnouncement | null;
  configVersion: number | null;
}

export const defaultAppExperienceView = (appKey: AppExperienceKey): AppExperienceView => ({
  appKey,
  origin: "default",
  mode: AppExperienceMode.NORMAL,
  source: AppExperienceModeSource.DEFAULT,
  gate: "NONE",
  emergency: false,
  blocking: false,
  blockNewWork: false,
  allowActiveWork: true,
  ruleId: null,
  endsAt: null,
  content: null,
  forceUpdate: null,
  announcement: null,
  configVersion: null,
});

const GATE_BY_MODE: Record<PublicAppConfigBlockingMode, AppExperienceGateKind> = {
  [AppExperienceMode.NORMAL]: "NONE",
  [AppExperienceMode.COMING_SOON]: "COMING_SOON",
  [AppExperienceMode.MAINTENANCE]: "MAINTENANCE",
  [AppExperienceMode.FORCE_UPDATE]: "FORCE_UPDATE",
};

/**
 * True when a cached FORCE_UPDATE no longer applies to the installed build: the installed
 * version is valid and ≥ minVersion (updating the app clears the gate at once, offline too).
 * Unknown or invalid installed version → the cached decision stands.
 */
export function isForceUpdateSatisfied(forceUpdate: PublicAppConfigForceUpdate, installedVersion: string | null | undefined): boolean {
  const c = compareVersions(installedVersion, forceUpdate.minVersion);
  return c !== null && c >= 0;
}

/** Announcement visible now: inside its window (server time), not blocked, not dismissed. */
export function isAnnouncementVisible(
  announcement: PublicAppConfigAnnouncement | null,
  opts: { blocking: boolean; deviceNow: number; skewMs: number; dismissed?: ReadonlySet<string> | readonly string[] },
): boolean {
  if (!announcement || opts.blocking) return false;
  const serverNow = opts.deviceNow + opts.skewMs;
  const start = toEpochMillis(announcement.startsAt)!;
  const end = toEpochMillis(announcement.endsAt);
  if (serverNow < start || (end !== null && serverNow >= end)) return false;
  if (announcement.dismissible && opts.dismissed) {
    const has = Array.isArray(opts.dismissed)
      ? (opts.dismissed as readonly string[]).includes(announcement.ruleId)
      : (opts.dismissed as ReadonlySet<string>).has(announcement.ruleId);
    if (has) return false;
  }
  return true;
}

/** Key under which a dismissal is remembered: the announcement's rule id (one per rule). */
export const announcementDismissalId = (announcement: Pick<PublicAppConfigAnnouncement, "ruleId">): string => announcement.ruleId;

export interface EvaluateOptions {
  appKey: AppExperienceKey;
  cache: CachedAppConfig | null;
  deviceNow: number;
  installedVersion?: string | null;
  dismissed?: ReadonlySet<string> | readonly string[];
}

/**
 * The view for `deviceNow`. No valid cache (missing, corrupt, other key, expired) → NORMAL
 * (fail open, contract §5 rule 1–3). Upcoming rules are never applied locally (rule 5).
 */
export function evaluateAppExperience(o: EvaluateOptions): AppExperienceView {
  const cache = o.cache;
  if (!cache || cache.appKey !== o.appKey || !isCacheValid(cache, o.deviceNow)) return defaultAppExperienceView(o.appKey);
  const c = cache.config;
  const e = c.effective;
  // A cached force update the installed build already satisfies: the gate is gone. The mode
  // behind it is unknown, so the app fails open to NORMAL until the next answer.
  if (e.mode === AppExperienceMode.FORCE_UPDATE && e.forceUpdate && isForceUpdateSatisfied(e.forceUpdate, o.installedVersion)) {
    return { ...defaultAppExperienceView(o.appKey), configVersion: c.configVersion };
  }
  return {
    appKey: o.appKey,
    origin: "config",
    mode: e.mode,
    source: e.source,
    gate: GATE_BY_MODE[e.mode],
    emergency: e.source === AppExperienceModeSource.EMERGENCY,
    blocking: e.blocking,
    blockNewWork: e.blockNewWork,
    allowActiveWork: e.allowActiveWork,
    ruleId: e.ruleId,
    endsAt: toDeviceTime(e.endsAt, cache.skewMs),
    content: e.content,
    forceUpdate: e.forceUpdate,
    announcement: isAnnouncementVisible(c.announcement, { blocking: e.blocking, deviceNow: o.deviceNow, skewMs: cache.skewMs, dismissed: o.dismissed })
      ? c.announcement
      : null,
    configVersion: c.configVersion,
  };
}

// ---------------------------------------------------------------------------
// Scheduling

/** Failure backoff: 15 s, 30 s, 60 s … capped at 5 min; Retry-After wins when longer. */
export function failureBackoffMs(consecutiveFailures: number, retryAfterSeconds?: number | null): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  const base = Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 20));
  const ra = typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.min(MAX_RETRY_AFTER_MS, retryAfterSeconds * 1000)
    : 0;
  return Math.max(base, ra);
}

export interface NextRefreshInput {
  cache: CachedAppConfig | null;
  /** Device ms of the last request attempt (success or failure); null = never. */
  lastAttemptAt: number | null;
  /** Consecutive failures since the last success. */
  failures: number;
  retryAfterSeconds?: number | null;
  /** Value in [0, 1) for jitter; 0.5 = no jitter. */
  random?: number;
}

/** Device instant of the next network refresh. */
export function nextRefreshAt(i: NextRefreshInput): number {
  if (i.lastAttemptAt === null) return -Infinity; // never asked: now
  let at: number;
  if (i.failures > 0) {
    at = i.lastAttemptAt + failureBackoffMs(i.failures, i.retryAfterSeconds);
  } else {
    const interval = (i.cache?.config.refreshIntervalSeconds ?? DEFAULT_REFRESH_INTERVAL_SECONDS) * 1000;
    const jitter = ((i.random ?? 0.5) - 0.5) * 2 * REFRESH_JITTER_FRACTION * interval;
    at = i.lastAttemptAt + interval + jitter;
  }
  // A scheduled server transition is fetched right after it happens, whatever the backoff
  const transition = transitionFetchAt(i.cache);
  if (transition !== null && transition > (i.lastAttemptAt ?? -Infinity)) at = Math.min(at, transition);
  return at;
}

/** Device instant to fetch for the next server transition (+grace), or null. */
export function transitionFetchAt(cache: CachedAppConfig | null): number | null {
  if (!cache) return null;
  const t = toDeviceTime(cache.config.nextTransitionAt, cache.skewMs);
  return t === null ? null : t + TRANSITION_GRACE_MS;
}

/**
 * When to wake up next (device ms): the earliest of the next refresh, the cache expiry
 * (the view must drop an expired block even without network), announcement window edges, and
 * now + MAX_WAKE_DELAY_MS. Never earlier than now + MIN_WAKE_DELAY_MS.
 */
export function nextWakeAt(i: NextRefreshInput & { deviceNow: number }): number {
  const candidates = [nextRefreshAt(i), i.deviceNow + MAX_WAKE_DELAY_MS];
  if (i.cache) {
    candidates.push(cacheExpiresAt(i.cache));
    const a = i.cache.config.announcement;
    if (a) {
      const s = toDeviceTime(a.startsAt, i.cache.skewMs);
      const e = toDeviceTime(a.endsAt, i.cache.skewMs);
      if (s !== null && s > i.deviceNow) candidates.push(s);
      if (e !== null && e > i.deviceNow) candidates.push(e);
    }
  }
  return Math.max(i.deviceNow + MIN_WAKE_DELAY_MS, Math.min(...candidates));
}

// ---------------------------------------------------------------------------
// Requests

/** Value for ?version=: dropped when the server would refuse it (400 invalid_version). */
export function sanitizeVersionParam(version: unknown): string | null {
  if (typeof version !== "string") return null;
  const v = version.trim();
  return v && v.length <= MAX_VERSION_PARAM_LENGTH && VERSION_CHARS.test(v) ? v : null;
}

/**
 * Path of the public config, relative to the API base (".../api/v1"). Web sends no version
 * (web has no minimum version).
 */
export function buildAppConfigPath(appKey: AppExperienceKey, opts: { platform: ClientPlatform; version?: string | null }): string {
  const q = [`platform=${encodeURIComponent(opts.platform)}`];
  const v = opts.platform === ClientPlatform.WEB ? null : sanitizeVersionParam(opts.version);
  if (v) q.push(`version=${encodeURIComponent(v)}`);
  return `/marketing/public/app-config/${encodeURIComponent(appKey)}?${q.join("&")}`;
}

/**
 * Informational headers for API calls (X-App-Key, X-Platform, X-App-Version). The backend never
 * trusts them for authorization: enforcement keys on the caller's verified role/profile.
 */
export function buildAppExperienceHeaders(opts: { appKey: AppExperienceKey; platform: ClientPlatform; version?: string | null }): Record<string, string> {
  const h: Record<string, string> = {
    [APP_EXPERIENCE_HEADERS.APP_KEY]: opts.appKey,
    [APP_EXPERIENCE_HEADERS.PLATFORM]: opts.platform,
  };
  const v = sanitizeVersionParam(opts.version);
  if (v) h[APP_EXPERIENCE_HEADERS.APP_VERSION] = v;
  return h;
}

/** Retry-After as seconds (delta-seconds or HTTP-date), or null. */
export function parseRetryAfter(value: unknown, deviceNow: number): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Math.min(MAX_RETRY_AFTER_MS / 1000, Number(s));
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS / 1000, Math.ceil((t - deviceNow) / 1000)));
}

/**
 * True only for the backend's new-work refusal: HTTP 503 with body.message "app_unavailable".
 * Other 503s (app_config_unavailable, gateway errors, plain outages) are not app blocks.
 */
export function isAppUnavailableResponse(status: unknown, body: unknown): boolean {
  return status === 503 && isRec(body) && body.message === APP_UNAVAILABLE_CODE;
}

// ---------------------------------------------------------------------------
// Socket event (APP_CONFIG_CHANGED, websocket-gateway app-experience-routing.ts)

export interface AppConfigChangedEvent {
  appKey: AppExperienceKey;
  configVersion: number;
  eventId: string;
  trigger?: "ADMIN" | "SCHEDULE";
}

const EVENT_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** Validated event payload, or null (malformed events are ignored). */
export function parseAppConfigChangedEvent(payload: unknown): AppConfigChangedEvent | null {
  if (!isRec(payload)) return null;
  const appKey = parseAppExperienceKey(payload.appKey);
  if (!appKey) return null;
  if (typeof payload.configVersion !== "number" || !Number.isSafeInteger(payload.configVersion) || payload.configVersion < 1) return null;
  if (typeof payload.eventId !== "string" || !EVENT_ID.test(payload.eventId)) return null;
  const out: AppConfigChangedEvent = { appKey, configVersion: payload.configVersion, eventId: payload.eventId };
  if (payload.trigger === "ADMIN" || payload.trigger === "SCHEDULE") out.trigger = payload.trigger;
  return out;
}

// ---------------------------------------------------------------------------
// Active-work allowlists

/**
 * Route matching for active-work allowlists. A pattern is either a route name ("OrderDetails",
 * exact) or a path pattern starting with "/": segments match literally, ":param" matches one
 * non-empty segment, and a final "*" matches the rest (zero or more segments).
 */
export function matchesRoute(pattern: string, route: string | null | undefined): boolean {
  if (!route) return false;
  if (!pattern.startsWith("/")) return pattern === route;
  const clean = (s: string) => s.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  const p = clean(pattern).split("/").filter(Boolean);
  const r = clean(route).split("/").filter(Boolean);
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "*" && i === p.length - 1) return true;
    if (i >= r.length) return false;
    if (p[i].startsWith(":")) continue;
    if (p[i] !== r[i]) return false;
  }
  return p.length === r.length;
}

export const isRouteAllowlisted = (allowlist: readonly string[], route: string | null | undefined): boolean =>
  allowlist.some((p) => matchesRoute(p, route));

export interface GateDecision {
  /** Full blocking screen over the current route. */
  blocked: boolean;
  /** Blocking mode in effect, but the current route is an allowed active-work route. */
  limited: boolean;
  /** The blocking screen may offer a way to the active-work routes. */
  canOpenActiveWork: boolean;
}

/**
 * Gate for the current route. NORMAL → open. Blocking with allowActiveWork → only the
 * allowlisted active-work routes stay usable ("limited"). Blocking without it → blocked
 * everywhere.
 */
export function decideGate(view: Pick<AppExperienceView, "blocking" | "allowActiveWork">, route: string | null | undefined, allowlist: readonly string[]): GateDecision {
  if (!view.blocking) return { blocked: false, limited: false, canOpenActiveWork: false };
  const canOpenActiveWork = view.allowActiveWork && allowlist.length > 0;
  if (view.allowActiveWork && isRouteAllowlisted(allowlist, route)) return { blocked: false, limited: true, canOpenActiveWork };
  return { blocked: true, limited: false, canOpenActiveWork };
}
