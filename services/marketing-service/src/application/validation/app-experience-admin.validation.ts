import {
  AppError,
  AppExperienceEmergencyMode,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  compareParsedVersions,
  parseClientPlatform,
  parseVersion,
  toEpochMillis,
} from "@city-market/shared";
import { AdminRule, AppBaseline, BASELINE_FIELDS, RuleFields } from "../../core/entities/app-experience-admin.entity";
import { MAX_LIVE_RULES } from "../../infrastructure/repositories/app-experience-rule.repository";

// Input rules for the App Experience admin API (MEM P1-06). Pure: no I/O, no clock (the
// caller passes `now`). Every failure is a 400 with a stable snake_case code; no input value
// is ever echoed back in an error.

const bad = (code: string) => new AppError(400, code);
const snake = (field: string) => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// ---------------------------------------------------------------------------
// Limits (columns in schema.sql bound the text ones)

export const LIMITS = {
  versionLength: 32, // VARCHAR(32)
  storeUrlLength: 512, // VARCHAR(512)
  ruleUrlLength: 1024, // VARCHAR(1024)
  titleLength: 200, // VARCHAR(200)
  bodyLength: 2000, // TEXT, capped here
  ctaLabelLength: 100, // VARCHAR(100)
  emergencyReasonMin: 10,
  emergencyReasonMax: 1000,
  /** Letters or digits an emergency reason must contain (so "----------" isn't a reason). */
  emergencyReasonMinAlnum: 5,
  optionalReasonMax: 500,
  priorityMin: -1000,
  priorityMax: 1000,
  /** TIMESTAMP columns hold 1970-01-01 00:00:01 … 2038-01-19 03:14:07 UTC. */
  earliestInstant: Date.parse("2000-01-01T00:00:00Z"),
  latestInstant: Date.parse("2038-01-19T03:14:07Z"),
  /** The public read path reads at most this many live rules per app. */
  maxLiveRules: MAX_LIVE_RULES,
  listLimitMax: 200,
  listLimitDefault: 50,
  listOffsetMax: 100_000,
  previewRuleIdsMax: 10,
} as const;

export const RULE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Body shape

type Body = Record<string, unknown>;

/** Field names that would target a platform or app version. Rules don't support targeting in v1. */
const TARGETING_RE = /platform|version|audience|target|segment/i;

const asBody = (raw: unknown): Body => {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("invalid_body");
  return raw as Body;
};

const onlyFields = (body: Body, allowed: readonly string[], { rule = false } = {}): void => {
  const ok = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (ok.has(key)) continue;
    if (rule && TARGETING_RE.test(key)) throw bad("targeting_not_supported");
    throw bad("unknown_field");
  }
};

// ---------------------------------------------------------------------------
// Scalars

// C0/C1 control characters; multi-line text may keep \n, \r and \t
const CONTROL_SINGLE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_MULTI = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const codePoints = (s: string) => Array.from(s).length;

/** A required, trimmed text: 1..max characters, no control characters. */
export const requiredText = (value: unknown, field: string, max: number, multiline = false): string => {
  if (value === undefined || value === null) throw bad(`${snake(field)}_required`);
  if (typeof value !== "string") throw bad(`invalid_${snake(field)}`);
  const v = value.trim();
  if (v.length === 0) throw bad(`${snake(field)}_required`);
  if (codePoints(v) > max) throw bad(`${snake(field)}_too_long`);
  if ((multiline ? CONTROL_MULTI : CONTROL_SINGLE).test(v)) throw bad(`invalid_${snake(field)}`);
  return v;
};

/** Optional text: null/undefined/blank → null. */
export const optionalText = (value: unknown, field: string, max: number): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  return requiredText(value, field, max);
};

/** https only, no credentials, no whitespace. Stored as given (trimmed). */
export const httpsUrl = (value: unknown, field: string, max: number): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw bad(`invalid_${snake(field)}`);
  const v = value.trim();
  if (v === "") return null;
  if (v.length > max || /\s/.test(v) || CONTROL_SINGLE.test(v)) throw bad(`invalid_${snake(field)}`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw bad(`invalid_${snake(field)}`);
  }
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password) throw bad(`invalid_${snake(field)}`);
  return v;
};

// Date.parse rolls impossible dates over ("2030-02-30" → March 2): refuse them instead
const isRealCalendarDate = (value: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h <= 23 && mi <= 59 && sec <= 59;
};

/**
 * An absolute instant: ISO-8601 with "Z" or an explicit offset (the shared resolver's rule,
 * so a zone-less string can never be read in the server's local zone). Truncated to whole
 * seconds (the TIMESTAMP columns' precision). Epoch numbers are refused (ms vs s ambiguity).
 */
export const instant = (value: unknown, field: string): number => {
  if (typeof value !== "string") throw bad(`invalid_${snake(field)}`);
  const ms = toEpochMillis(value);
  if (ms === null || !isRealCalendarDate(value)) throw bad(`invalid_${snake(field)}`);
  if (ms < LIMITS.earliestInstant || ms > LIMITS.latestInstant) throw bad(`${snake(field)}_out_of_range`);
  return Math.floor(ms / 1000) * 1000;
};

const optionalInstant = (value: unknown, field: string): number | null => (value === null || value === undefined ? null : instant(value, field));

const bool = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw bad(`invalid_${snake(field)}`);
  return value;
};

const integerIn = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw bad(`invalid_${snake(field)}`);
  return value;
};

/** A stored version: valid per the shared parser, kept in its normalized form ("v2.0" → "2.0.0"). */
export const versionValue = (value: unknown, field: string): string | null => {
  if (value === null) return null;
  if (typeof value !== "string") throw bad(`invalid_${snake(field)}`);
  const parsed = parseVersion(value);
  if (!parsed || parsed.normalized.length > LIMITS.versionLength) throw bad(`invalid_${snake(field)}`);
  return parsed.normalized;
};

/**
 * Required on every write: the app's configVersion the client last read. Checked under the
 * app's row lock; a mismatch is 409 config_version_conflict. Because every successful write
 * bumps the version, a retried request (timeout, lost response) can never apply twice.
 */
export const expectedConfigVersion = (body: Body): number => {
  if (body.expectedConfigVersion === undefined || body.expectedConfigVersion === null) throw bad("expected_config_version_required");
  return integerIn(body.expectedConfigVersion, "expectedConfigVersion", 1, 2 ** 32 - 1);
};

/** expectedConfigVersion from a raw body (for handlers that parse the rest later). */
export const requireExpectedConfigVersion = (raw: unknown): number => expectedConfigVersion(asBody(raw));

const optionalReason = (body: Body): string | null => optionalText(body.reason, "reason", LIMITS.optionalReasonMax);

// ---------------------------------------------------------------------------
// Baseline (minimum / latest versions, store links)

export interface BaselineInput {
  change: Partial<AppBaseline>;
  expectedConfigVersion: number;
  reason: string | null;
}

/**
 * PUT body: any of the six baseline fields. An omitted field keeps its value, null clears it.
 * At least one field is required.
 */
export const parseBaselineUpdate = (raw: unknown): BaselineInput => {
  const body = asBody(raw);
  onlyFields(body, [...BASELINE_FIELDS, "expectedConfigVersion", "reason"]);
  const change: Partial<AppBaseline> = {};
  for (const f of ["minVersionAndroid", "minVersionIos", "latestVersionAndroid", "latestVersionIos"] as const) {
    if (body[f] !== undefined) change[f] = versionValue(body[f], f);
  }
  for (const f of ["storeUrlAndroid", "storeUrlIos"] as const) {
    if (body[f] !== undefined) change[f] = httpsUrl(body[f], f, LIMITS.storeUrlLength);
  }
  if (Object.keys(change).length === 0) throw bad("no_fields");
  return { change, expectedConfigVersion: expectedConfigVersion(body), reason: optionalReason(body) };
};

/**
 * Rules on the merged result, per platform: latest ≥ minimum when both are set, and a
 * minimum (which can force an update) needs that platform's store link.
 */
export const checkBaseline = (b: AppBaseline): void => {
  for (const [p, min, latest, url] of [
    ["android", b.minVersionAndroid, b.latestVersionAndroid, b.storeUrlAndroid],
    ["ios", b.minVersionIos, b.latestVersionIos, b.storeUrlIos],
  ] as const) {
    const pm = min === null ? null : parseVersion(min);
    const pl = latest === null ? null : parseVersion(latest);
    if (pm && pl && compareParsedVersions(pl, pm) < 0) throw bad(`latest_below_minimum_${p}`);
    if (pm && !url) throw bad(`store_url_required_${p}`);
  }
};

// ---------------------------------------------------------------------------
// Emergency

export interface EmergencyActivation {
  mode: AppExperienceEmergencyMode.MAINTENANCE | AppExperienceEmergencyMode.COMING_SOON;
  reason: string;
  blockNewWork: boolean;
  expectedConfigVersion: number;
}

/** A required, meaningful reason: 10..1000 characters with at least 5 letters or digits. */
export const emergencyReason = (value: unknown): string => {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) throw bad("reason_required");
  const v = requiredText(value, "reason", LIMITS.emergencyReasonMax, true);
  if (codePoints(v) < LIMITS.emergencyReasonMin) throw bad("reason_too_short");
  if ((v.match(/[\p{L}\p{N}]/gu) ?? []).length < LIMITS.emergencyReasonMinAlnum) throw bad("reason_too_short");
  return v;
};

export const parseEmergencyActivation = (raw: unknown): EmergencyActivation => {
  const body = asBody(raw);
  onlyFields(body, ["mode", "reason", "blockNewWork", "expectedConfigVersion"]);
  const mode = body.mode;
  if (mode !== AppExperienceEmergencyMode.MAINTENANCE && mode !== AppExperienceEmergencyMode.COMING_SOON) throw bad("invalid_emergency_mode");
  return {
    mode,
    reason: emergencyReason(body.reason),
    // D-18: new work is refused during an emergency unless the admin says otherwise
    blockNewWork: body.blockNewWork === undefined ? true : bool(body.blockNewWork, "blockNewWork"),
    expectedConfigVersion: expectedConfigVersion(body),
  };
};

export const parseEmergencyDeactivation = (raw: unknown): { reason: string; expectedConfigVersion: number } => {
  const body = asBody(raw);
  onlyFields(body, ["reason", "expectedConfigVersion"]);
  return { reason: emergencyReason(body.reason), expectedConfigVersion: expectedConfigVersion(body) };
};

// ---------------------------------------------------------------------------
// Rules

const RULE_MODES = new Set<string>(Object.values(AppExperienceRuleMode));
const BLOCKING_ONLY: (keyof RuleFields)[] = ["allowActiveWork", "blockNewWork"];
const RULE_INPUT_FIELDS = [
  "titleAr",
  "titleEn",
  "bodyAr",
  "bodyEn",
  "imageUrl",
  "countdownTo",
  "ctaLabelAr",
  "ctaLabelEn",
  "ctaUrl",
  "startsAt",
  "endsAt",
  "priority",
  "allowActiveWork",
  "blockNewWork",
  "dismissible",
] as const;

const ruleMode = (value: unknown): AppExperienceRuleMode => {
  if (typeof value !== "string" || !RULE_MODES.has(value)) throw bad("invalid_mode");
  return value as AppExperienceRuleMode;
};

/** Converts the supplied rule fields (all optional here). */
const ruleFieldValues = (body: Body): Partial<RuleFields> => {
  const out: Partial<RuleFields> = {};
  const has = (f: string) => body[f] !== undefined;
  if (has("titleAr")) out.titleAr = requiredText(body.titleAr, "titleAr", LIMITS.titleLength);
  if (has("titleEn")) out.titleEn = requiredText(body.titleEn, "titleEn", LIMITS.titleLength);
  if (has("bodyAr")) out.bodyAr = requiredText(body.bodyAr, "bodyAr", LIMITS.bodyLength, true);
  if (has("bodyEn")) out.bodyEn = requiredText(body.bodyEn, "bodyEn", LIMITS.bodyLength, true);
  if (has("imageUrl")) out.imageUrl = httpsUrl(body.imageUrl, "imageUrl", LIMITS.ruleUrlLength);
  if (has("countdownTo")) out.countdownTo = optionalInstant(body.countdownTo, "countdownTo");
  if (has("ctaLabelAr")) out.ctaLabelAr = optionalText(body.ctaLabelAr, "ctaLabelAr", LIMITS.ctaLabelLength);
  if (has("ctaLabelEn")) out.ctaLabelEn = optionalText(body.ctaLabelEn, "ctaLabelEn", LIMITS.ctaLabelLength);
  if (has("ctaUrl")) out.ctaUrl = httpsUrl(body.ctaUrl, "ctaUrl", LIMITS.ruleUrlLength);
  if (has("startsAt")) out.startsAt = instant(body.startsAt, "startsAt");
  if (has("endsAt")) out.endsAt = optionalInstant(body.endsAt, "endsAt");
  if (has("priority")) out.priority = integerIn(body.priority, "priority", LIMITS.priorityMin, LIMITS.priorityMax);
  if (has("allowActiveWork")) out.allowActiveWork = bool(body.allowActiveWork, "allowActiveWork");
  if (has("blockNewWork")) out.blockNewWork = bool(body.blockNewWork, "blockNewWork");
  if (has("dismissible")) out.dismissible = bool(body.dismissible, "dismissible");
  return out;
};

/** Fields that only make sense for some modes may only be sent for those modes. */
const checkFieldsForMode = (mode: AppExperienceRuleMode, supplied: Partial<RuleFields>): void => {
  if (mode === AppExperienceRuleMode.ANNOUNCEMENT && BLOCKING_ONLY.some((f) => supplied[f] !== undefined)) throw bad("field_not_allowed_for_mode");
  if (mode !== AppExperienceRuleMode.ANNOUNCEMENT && supplied.dismissible !== undefined) throw bad("field_not_allowed_for_mode");
  if (mode !== AppExperienceRuleMode.COMING_SOON && supplied.countdownTo !== undefined && supplied.countdownTo !== null) {
    throw bad("field_not_allowed_for_mode");
  }
};

/** Rules on a complete rule (after defaults or after merging an update). */
export const checkRule = (r: RuleFields): void => {
  for (const f of ["titleAr", "titleEn", "bodyAr", "bodyEn"] as const) {
    if (!r[f]) throw bad(`${snake(f)}_required`);
  }
  if (r.endsAt !== null && r.endsAt <= r.startsAt) throw bad("invalid_window");
  const cta = [r.ctaLabelAr, r.ctaLabelEn, r.ctaUrl].filter((v) => v !== null).length;
  if (cta !== 0 && cta !== 3) throw bad("cta_incomplete");
  if (r.countdownTo !== null && r.mode !== AppExperienceRuleMode.COMING_SOON) throw bad("field_not_allowed_for_mode");
};

export interface RuleCreateInput {
  fields: RuleFields;
  status: AppExperienceRuleStatus.DRAFT | AppExperienceRuleStatus.SCHEDULED;
  expectedConfigVersion: number;
  reason: string | null;
}

export const parseRuleCreate = (raw: unknown): RuleCreateInput => {
  const body = asBody(raw);
  onlyFields(body, ["mode", ...RULE_INPUT_FIELDS, "status", "expectedConfigVersion", "reason"], { rule: true });
  const mode = ruleMode(body.mode);
  if (body.startsAt === undefined) throw bad("starts_at_required");
  const supplied = ruleFieldValues(body);
  checkFieldsForMode(mode, supplied);
  let status = AppExperienceRuleStatus.DRAFT as RuleCreateInput["status"];
  if (body.status !== undefined) {
    if (body.status !== AppExperienceRuleStatus.DRAFT && body.status !== AppExperienceRuleStatus.SCHEDULED) throw bad("invalid_status");
    status = body.status;
  }
  const fields: RuleFields = {
    mode,
    titleAr: supplied.titleAr ?? "",
    titleEn: supplied.titleEn ?? "",
    bodyAr: supplied.bodyAr ?? "",
    bodyEn: supplied.bodyEn ?? "",
    imageUrl: supplied.imageUrl ?? null,
    countdownTo: supplied.countdownTo ?? null,
    ctaLabelAr: supplied.ctaLabelAr ?? null,
    ctaLabelEn: supplied.ctaLabelEn ?? null,
    ctaUrl: supplied.ctaUrl ?? null,
    startsAt: supplied.startsAt!,
    endsAt: supplied.endsAt ?? null,
    priority: supplied.priority ?? 0,
    // Schema defaults (D-18)
    allowActiveWork: supplied.allowActiveWork ?? true,
    blockNewWork: supplied.blockNewWork ?? true,
    dismissible: supplied.dismissible ?? true,
  };
  checkRule(fields);
  return { fields, status, expectedConfigVersion: expectedConfigVersion(body), reason: optionalReason(body) };
};

export interface RuleUpdateInput {
  change: Partial<RuleFields>;
  expectedConfigVersion: number;
  reason: string | null;
}

/** PUT body: any rule field except mode and status. Omitted fields keep their value. */
export const parseRuleUpdate = (raw: unknown, current: AdminRule): RuleUpdateInput => {
  const body = asBody(raw);
  if (body.mode !== undefined) throw bad("mode_immutable");
  if (body.status !== undefined) throw bad("status_not_editable");
  onlyFields(body, [...RULE_INPUT_FIELDS, "expectedConfigVersion", "reason"], { rule: true });
  if (body.startsAt === null) throw bad("starts_at_required");
  const change = ruleFieldValues(body);
  if (Object.keys(change).length === 0) throw bad("no_fields");
  checkFieldsForMode(current.mode, change);
  return { change, expectedConfigVersion: expectedConfigVersion(body), reason: optionalReason(body) };
};

export const parseOptionalReasonBody = (raw: unknown): { reason: string | null; expectedConfigVersion: number } => {
  const body = asBody(raw);
  onlyFields(body, ["reason", "expectedConfigVersion"]);
  return { reason: optionalReason(body), expectedConfigVersion: expectedConfigVersion(body) };
};

/** The rule's window is over: it can never apply again. */
export const hasEnded = (r: { endsAt: number | null }, now: number): boolean => r.endsAt !== null && r.endsAt <= now;

// ---------------------------------------------------------------------------
// Status model: DRAFT → SCHEDULED, DRAFT → CANCELLED, SCHEDULED → CANCELLED.
// CANCELLED is final. A SCHEDULED rule whose window has ended is history: it can't be
// edited or cancelled any more (the record of what was shown stays as it was).

export type RuleOperation = "update" | "schedule" | "cancel";

export const checkTransition = (rule: AdminRule, op: RuleOperation, now: number): void => {
  if (rule.status === AppExperienceRuleStatus.CANCELLED) throw new AppError(409, "rule_cancelled");
  if (op === "schedule" && rule.status !== AppExperienceRuleStatus.DRAFT) throw new AppError(409, "invalid_status_transition");
  if (rule.status === AppExperienceRuleStatus.SCHEDULED && hasEnded(rule, now)) throw new AppError(409, "rule_ended");
};

// ---------------------------------------------------------------------------
// Queries

const single = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const parseListQuery = (q: Record<string, unknown>): { status?: AppExperienceRuleStatus; limit: number; offset: number } => {
  let status: AppExperienceRuleStatus | undefined;
  if (q.status !== undefined) {
    const s = single(q.status);
    if (!s || !(Object.values(AppExperienceRuleStatus) as string[]).includes(s)) throw bad("invalid_status");
    status = s as AppExperienceRuleStatus;
  }
  return { status, limit: parseLimit(q.limit), offset: parseIntParam(q.offset, "invalid_offset", 0, LIMITS.listOffsetMax, 0) };
};

const parseIntParam = (v: unknown, code: string, min: number, max: number, dflt: number): number => {
  if (v === undefined) return dflt;
  const s = single(v);
  if (!s || !/^\d{1,9}$/.test(s)) throw bad(code);
  const n = Number(s);
  if (n < min || n > max) throw bad(code);
  return n;
};

export const parseLimit = (v: unknown): number => parseIntParam(v, "invalid_limit", 1, LIMITS.listLimitMax, LIMITS.listLimitDefault);

// Same rules as the public endpoint (docs/mem-public-app-config.md §1)
const VERSION_CHARS = /^[\x21-\x7e]{1,64}$/;

export interface PreviewQuery {
  platform: string | null;
  version: string | null;
  at: number | null;
  ruleIds: string[];
}

export const parsePreviewQuery = (q: Record<string, unknown>): PreviewQuery => {
  let platform: string | null = null;
  if (q.platform !== undefined) {
    const p = single(q.platform);
    if (!p || !parseClientPlatform(p)) throw bad("invalid_platform");
    platform = parseClientPlatform(p);
  }
  let version: string | null = null;
  if (q.version !== undefined) {
    const v = single(q.version);
    if (!v || !VERSION_CHARS.test(v)) throw bad("invalid_version");
    version = v;
  }
  let at: number | null = null;
  if (q.at !== undefined) {
    const a = single(q.at);
    const ms = a ? toEpochMillis(a) : null;
    if (ms === null) throw bad("invalid_at");
    at = ms;
  }
  const raw = q.includeRuleId === undefined ? [] : Array.isArray(q.includeRuleId) ? q.includeRuleId : [q.includeRuleId];
  if (raw.length > LIMITS.previewRuleIdsMax) throw bad("too_many_rule_ids");
  const ruleIds: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string" || !RULE_ID_RE.test(id)) throw bad("invalid_rule_id");
    if (!ruleIds.includes(id.toLowerCase())) ruleIds.push(id.toLowerCase());
  }
  return { platform, version, at, ruleIds };
};
