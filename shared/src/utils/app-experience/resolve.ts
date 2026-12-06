// Pure App Experience resolver (MEM Phase 01, P1-01).
//
// Given an app's baseline config, its rules, the client's platform/version and the current
// instant, it decides the effective mode. It reads no clock, environment or I/O: the same
// input always gives the same output, and the caller passes `now` once per request.
//
// Precedence of the effective (blocking) mode:
//   EMERGENCY > FORCE_UPDATE > MAINTENANCE > COMING_SOON > NORMAL
// ANNOUNCEMENT is resolved separately and never changes the effective mode.
//
// Time: every instant is an absolute UTC instant (Date, epoch ms, or an ISO-8601 string with
// "Z" or an explicit offset). Strings without a zone are rejected, because JavaScript would
// read them in the host's local time zone. A rule is active when startsAt <= now < endsAt
// (inclusive start, exclusive end; endsAt null = open-ended).
//
// Ties among active rules of the same mode: higher priority, then later startsAt, then the
// smaller id (plain code-unit order, not locale order). This is a total order, so the result
// never depends on the order rules come in.

import {
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceMode,
  AppExperienceModeSource,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  ClientPlatform,
} from "../../enums/app-experience.enum.js";
import { compareParsedVersions, parseVersion } from "./version.js";

/** An absolute instant. Strings must carry "Z" or an explicit UTC offset. */
export type Instant = Date | number | string;

export interface AppExperienceConfigInput {
  appKey: AppExperienceKey;
  minVersionAndroid?: string | null;
  minVersionIos?: string | null;
  latestVersionAndroid?: string | null;
  latestVersionIos?: string | null;
  storeUrlAndroid?: string | null;
  storeUrlIos?: string | null;
  emergencyMode?: AppExperienceEmergencyMode | string | null;
  /** Defaults to true (D-18). */
  emergencyBlockNewWork?: boolean | null;
}

export interface AppExperienceRuleInput {
  id: string;
  /** When given and different from the config's appKey, the rule is ignored. */
  appKey?: AppExperienceKey | string | null;
  mode: AppExperienceRuleMode | string;
  status: AppExperienceRuleStatus | string;
  startsAt: Instant;
  endsAt?: Instant | null;
  priority?: number | null;
  /** Defaults to true. */
  allowActiveWork?: boolean | null;
  /** Defaults to true (D-18). */
  blockNewWork?: boolean | null;
  /** Announcements only. Defaults to true. */
  dismissible?: boolean | null;
  titleAr?: string | null;
  titleEn?: string | null;
  bodyAr?: string | null;
  bodyEn?: string | null;
  imageUrl?: string | null;
  countdownTo?: Instant | null;
  ctaLabelAr?: string | null;
  ctaLabelEn?: string | null;
  ctaUrl?: string | null;
}

export interface AppExperienceClientInput {
  now: Instant;
  /** Unknown/missing platform → no version gating. */
  platform?: ClientPlatform | string | null;
  /** Unknown/missing/invalid version → no version gating (fail open). */
  version?: string | null;
}

export interface AppExperienceContent {
  titleAr: string | null;
  titleEn: string | null;
  bodyAr: string | null;
  bodyEn: string | null;
  imageUrl: string | null;
  /** ISO-8601 UTC, or null. */
  countdownTo: string | null;
  ctaLabelAr: string | null;
  ctaLabelEn: string | null;
  ctaUrl: string | null;
}

export type AppExperienceBlockingMode =
  | AppExperienceMode.NORMAL
  | AppExperienceMode.COMING_SOON
  | AppExperienceMode.MAINTENANCE
  | AppExperienceMode.FORCE_UPDATE;

export interface AppExperienceForceUpdate {
  platform: ClientPlatform.ANDROID | ClientPlatform.IOS;
  minVersion: string;
  latestVersion: string | null;
  storeUrl: string | null;
}

export interface AppExperienceEffective {
  mode: AppExperienceBlockingMode;
  source: AppExperienceModeSource;
  /** True for every mode except NORMAL. */
  blocking: boolean;
  /** Backend refuses new work (new orders, freelance claims) while true. */
  blockNewWork: boolean;
  /** Essential screens for work in progress stay usable while true. */
  allowActiveWork: boolean;
  /** The winning rule, when source is RULE. */
  ruleId: string | null;
  /** ISO-8601 UTC end of the winning rule, when source is RULE. */
  endsAt: string | null;
  /** Content of the winning rule, when source is RULE. */
  content: AppExperienceContent | null;
  /** Set when source is FORCE_UPDATE. */
  forceUpdate: AppExperienceForceUpdate | null;
}

export interface AppExperienceAnnouncement {
  ruleId: string;
  startsAt: string;
  endsAt: string | null;
  dismissible: boolean;
  content: AppExperienceContent;
}

export interface AppExperienceUpcomingRule {
  ruleId: string;
  mode: AppExperienceRuleMode;
  startsAt: string;
  endsAt: string | null;
  priority: number;
}

export interface AppExperienceResolution {
  appKey: AppExperienceKey;
  /** The `now` the result was computed for, ISO-8601 UTC. */
  evaluatedAt: string;
  effective: AppExperienceEffective;
  /**
   * The active announcement, resolved independently of `effective`. It is returned even
   * while a blocking mode is in effect; a client shows it when `effective.blocking` is false.
   */
  announcement: AppExperienceAnnouncement | null;
  /** Rules that start after `now`, earliest first. */
  upcoming: AppExperienceUpcomingRule[];
  /** Next instant (> now) at which a rule starts or ends, ISO-8601 UTC; null when none. */
  nextTransitionAt: string | null;
  client: {
    platform: ClientPlatform | null;
    /** Normalized version, or null when missing/invalid. */
    version: string | null;
  };
}

// ---------------------------------------------------------------------------
// Instants

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** Epoch milliseconds for an absolute instant; null when missing, invalid or zone-less. */
export function toEpochMillis(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const s = value.trim();
    if (!ISO_WITH_ZONE.test(s)) return null;
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const requireNow = (now: unknown): number => {
  const ms = toEpochMillis(now);
  if (ms === null) throw new RangeError("resolveAppExperience: `now` must be a valid absolute instant");
  return ms;
};

// ---------------------------------------------------------------------------
// Input parsing

export function parseClientPlatform(input: unknown): ClientPlatform | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toLowerCase();
  return v === ClientPlatform.ANDROID || v === ClientPlatform.IOS || v === ClientPlatform.WEB ? v : null;
}

const APP_KEYS = new Set<string>(Object.values(AppExperienceKey));
export function parseAppExperienceKey(input: unknown): AppExperienceKey | null {
  return typeof input === "string" && APP_KEYS.has(input) ? (input as AppExperienceKey) : null;
}

const RULE_MODES = new Set<string>(Object.values(AppExperienceRuleMode));

interface NormalizedRule {
  id: string;
  mode: AppExperienceRuleMode;
  start: number;
  end: number | null;
  priority: number;
  source: AppExperienceRuleInput;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const flag = (v: boolean | null | undefined, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

// Keeps only rules that can ever be active: SCHEDULED, a known rule mode, this app (when
// appKey is given), a valid start, and an end (if any) after the start. Anything malformed is dropped, which can only
// make the result less blocking (fail open).
function normalizeRules(rules: readonly AppExperienceRuleInput[] | null | undefined, appKey: AppExperienceKey | null): NormalizedRule[] {
  const out: NormalizedRule[] = [];
  for (const r of rules ?? []) {
    if (!r || typeof r.id !== "string" || r.id.length === 0) continue;
    if (r.status !== AppExperienceRuleStatus.SCHEDULED) continue;
    if (!RULE_MODES.has(r.mode)) continue;
    if (appKey !== null && r.appKey != null && r.appKey !== appKey) continue;
    const start = toEpochMillis(r.startsAt);
    if (start === null) continue;
    let end: number | null = null;
    if (r.endsAt != null) {
      end = toEpochMillis(r.endsAt);
      if (end === null || end <= start) continue;
    }
    const priority = typeof r.priority === "number" && Number.isFinite(r.priority) ? r.priority : 0;
    out.push({ id: r.id, mode: r.mode as AppExperienceRuleMode, start, end, priority, source: r });
  }
  return out;
}

const isActive = (r: NormalizedRule, now: number): boolean => r.start <= now && (r.end === null || now < r.end);

/** Negative when `a` wins over `b`: higher priority, then later start, then smaller id. */
function compareRulePrecedence(a: NormalizedRule, b: NormalizedRule): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.start !== b.start) return b.start - a.start;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function pickWinner(rules: NormalizedRule[], mode: AppExperienceRuleMode, now: number): NormalizedRule | null {
  let best: NormalizedRule | null = null;
  for (const r of rules) {
    if (r.mode !== mode || !isActive(r, now)) continue;
    if (best === null || compareRulePrecedence(r, best) < 0) best = r;
  }
  return best;
}

function contentOf(r: AppExperienceRuleInput): AppExperienceContent {
  const countdown = r.countdownTo == null ? null : toEpochMillis(r.countdownTo);
  return {
    titleAr: str(r.titleAr),
    titleEn: str(r.titleEn),
    bodyAr: str(r.bodyAr),
    bodyEn: str(r.bodyEn),
    imageUrl: str(r.imageUrl),
    countdownTo: countdown === null ? null : iso(countdown),
    ctaLabelAr: str(r.ctaLabelAr),
    ctaLabelEn: str(r.ctaLabelEn),
    ctaUrl: str(r.ctaUrl),
  };
}

function nextEdge(rules: NormalizedRule[], now: number): number | null {
  let next: number | null = null;
  for (const r of rules) {
    for (const edge of [r.start, r.end]) {
      if (edge !== null && edge > now && (next === null || edge < next)) next = edge;
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Public API

/**
 * The next instant strictly after `now` at which any eligible rule starts or ends, or null.
 * The time-based part of a resolution cannot change before this instant, so it bounds cache
 * TTLs and schedules re-evaluation. Ineligible rules (not SCHEDULED, malformed, empty window,
 * other app when `appKey` is given) are ignored.
 */
export function nextTransitionAt(
  rules: readonly AppExperienceRuleInput[] | null | undefined,
  now: Instant,
  appKey?: AppExperienceKey
): string | null {
  const nowMs = requireNow(now);
  const edge = nextEdge(normalizeRules(rules, appKey ?? null), nowMs);
  return edge === null ? null : iso(edge);
}

const NORMAL_EFFECTIVE: Omit<AppExperienceEffective, "source"> = {
  mode: AppExperienceMode.NORMAL,
  blocking: false,
  blockNewWork: false,
  allowActiveWork: true,
  ruleId: null,
  endsAt: null,
  content: null,
  forceUpdate: null,
};

/**
 * Resolves what an app should show at `client.now`.
 * Throws RangeError only when `now` is not a valid instant (a caller bug). Every other
 * malformed input (platform, version, rule fields, emergency value) fails open.
 */
export function resolveAppExperience(
  config: AppExperienceConfigInput,
  rules: readonly AppExperienceRuleInput[] | null | undefined,
  client: AppExperienceClientInput
): AppExperienceResolution {
  const now = requireNow(client.now);
  const appKey = config.appKey;
  const platform = parseClientPlatform(client.platform);
  const version = parseVersion(client.version);
  const eligible = normalizeRules(rules, appKey);

  let effective: AppExperienceEffective;

  // 1. Emergency override
  const emergency = config.emergencyMode;
  if (emergency === AppExperienceEmergencyMode.MAINTENANCE || emergency === AppExperienceEmergencyMode.COMING_SOON) {
    effective = {
      ...NORMAL_EFFECTIVE,
      mode: emergency === AppExperienceEmergencyMode.MAINTENANCE ? AppExperienceMode.MAINTENANCE : AppExperienceMode.COMING_SOON,
      source: AppExperienceModeSource.EMERGENCY,
      blocking: true,
      blockNewWork: flag(config.emergencyBlockNewWork, true),
      allowActiveWork: true,
    };
  } else {
    // 2. Force update: android/ios only, and only when both versions are valid
    let forceUpdate: AppExperienceForceUpdate | null = null;
    if (version && (platform === ClientPlatform.ANDROID || platform === ClientPlatform.IOS)) {
      const isAndroid = platform === ClientPlatform.ANDROID;
      const minRaw = isAndroid ? config.minVersionAndroid : config.minVersionIos;
      const min = parseVersion(minRaw);
      if (min && compareParsedVersions(version, min) < 0) {
        const latest = parseVersion(isAndroid ? config.latestVersionAndroid : config.latestVersionIos);
        forceUpdate = {
          platform,
          minVersion: min.normalized,
          latestVersion: latest ? latest.normalized : null,
          storeUrl: str(isAndroid ? config.storeUrlAndroid : config.storeUrlIos),
        };
      }
    }

    if (forceUpdate) {
      // The client gate restricts normal use but keeps essential active-work routes, so
      // existing orders and deliveries can be completed. The backend can't tell old clients
      // from updated ones, so it never blocks new work for a force update.
      effective = {
        ...NORMAL_EFFECTIVE,
        mode: AppExperienceMode.FORCE_UPDATE,
        source: AppExperienceModeSource.FORCE_UPDATE,
        blocking: true,
        blockNewWork: false,
        allowActiveWork: true,
        forceUpdate,
      };
    } else {
      // 3./4. Scheduled MAINTENANCE, then COMING_SOON
      const rule =
        pickWinner(eligible, AppExperienceRuleMode.MAINTENANCE, now) ?? pickWinner(eligible, AppExperienceRuleMode.COMING_SOON, now);
      if (rule) {
        effective = {
          ...NORMAL_EFFECTIVE,
          mode: rule.mode === AppExperienceRuleMode.MAINTENANCE ? AppExperienceMode.MAINTENANCE : AppExperienceMode.COMING_SOON,
          source: AppExperienceModeSource.RULE,
          blocking: true,
          blockNewWork: flag(rule.source.blockNewWork, true),
          allowActiveWork: flag(rule.source.allowActiveWork, true),
          ruleId: rule.id,
          endsAt: rule.end === null ? null : iso(rule.end),
          content: contentOf(rule.source),
        };
      } else {
        effective = { ...NORMAL_EFFECTIVE, source: AppExperienceModeSource.DEFAULT };
      }
    }
  }

  // Announcement: independent of the blocking mode
  const ann = pickWinner(eligible, AppExperienceRuleMode.ANNOUNCEMENT, now);
  const announcement: AppExperienceAnnouncement | null = ann
    ? {
        ruleId: ann.id,
        startsAt: iso(ann.start),
        endsAt: ann.end === null ? null : iso(ann.end),
        dismissible: flag(ann.source.dismissible, true),
        content: contentOf(ann.source),
      }
    : null;

  const upcoming = eligible
    .filter((r) => r.start > now)
    .sort((a, b) => (a.start !== b.start ? a.start - b.start : compareRulePrecedence(a, b)))
    .map((r) => ({ ruleId: r.id, mode: r.mode, startsAt: iso(r.start), endsAt: r.end === null ? null : iso(r.end), priority: r.priority }));

  const edge = nextEdge(eligible, now);

  return {
    appKey,
    evaluatedAt: iso(now),
    effective,
    announcement,
    upcoming,
    nextTransitionAt: edge === null ? null : iso(edge),
    client: { platform, version: version ? version.normalized : null },
  };
}
