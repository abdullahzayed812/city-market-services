import { AdminPermission } from "../../enums/admin-permission.enum.js";
import {
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  ClientPlatform,
} from "../../enums/app-experience.enum.js";
import { parsePublicAppConfig, type PublicAppConfig } from "./client-config.js";
import { compareVersions } from "./version.js";

// MEM admin integration: one contract for the admin web dashboard and the admin mobile app.
//
// Everything here maps 1:1 to the marketing-service admin API (docs/mem/mem-admin-app-experience.md)
// and auth-service's GET /admin/permissions/me. It holds no MEM business rule: the backend
// validates every write, enforces the permissions and resolves the effective state (the
// preview endpoint runs the same resolver as the public endpoint). The helpers below only
// shape requests, label things and decide which controls to SHOW; hiding a control is never
// the security boundary.

// ---------------------------------------------------------------------------
// Apps

export interface MemAdminAppInfo {
  key: AppExperienceKey;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  /** Platforms whose public answer an admin can preview (the web build exists for these). */
  platforms: readonly ClientPlatform[];
}

const MOBILE = [ClientPlatform.ANDROID, ClientPlatform.IOS] as const;
const ALL = [ClientPlatform.ANDROID, ClientPlatform.IOS, ClientPlatform.WEB] as const;

/** The five public apps an admin manages, in display order. ADMIN is never one of them. */
export const MEM_ADMIN_APPS: readonly MemAdminAppInfo[] = [
  { key: AppExperienceKey.CUSTOMER, nameAr: "تطبيق العملاء", nameEn: "Customer app", descriptionAr: "تطبيق العملاء للجوال والموقع", descriptionEn: "Customer mobile app and website", platforms: ALL },
  { key: AppExperienceKey.MERCHANT, nameAr: "تطبيق التجار", nameEn: "Vendor app", descriptionAr: "تطبيق ولوحة التجار", descriptionEn: "Vendor mobile app and dashboard", platforms: ALL },
  { key: AppExperienceKey.DELIVERY_OFFICE, nameAr: "مكاتب التوصيل", nameEn: "Delivery offices", descriptionAr: "تطبيق ولوحة مكاتب التوصيل", descriptionEn: "Delivery office mobile app and dashboard", platforms: ALL },
  { key: AppExperienceKey.COURIER, nameAr: "مندوبو المكاتب", nameEn: "Office couriers", descriptionAr: "تطبيق المندوب لمندوبي المكاتب", descriptionEn: "Courier app, couriers employed by offices", platforms: MOBILE },
  { key: AppExperienceKey.FREE_COURIER, nameAr: "المندوبون المستقلون", nameEn: "Freelance couriers", descriptionAr: "تطبيق المندوب للمندوبين المستقلين", descriptionEn: "Courier app, freelance couriers", platforms: MOBILE },
];

export const memAdminApp = (key: string): MemAdminAppInfo | undefined => MEM_ADMIN_APPS.find((a) => a.key === key);
export const isMemAdminAppKey = (key: unknown): key is AppExperienceKey => typeof key === "string" && MEM_ADMIN_APPS.some((a) => a.key === key);
export const memAdminAppName = (key: string, lang: string) => {
  const a = memAdminApp(key);
  return a ? (lang.startsWith("ar") ? a.nameAr : a.nameEn) : key;
};

// ---------------------------------------------------------------------------
// Response views (exactly what marketing-service returns)

export interface MemAdminEmergencyView {
  active: boolean;
  mode: AppExperienceEmergencyMode;
  reason: string | null;
  blockNewWork: boolean;
  setBy: string | null;
  setAt: string | null;
}

export interface MemAdminConfigView {
  appKey: AppExperienceKey;
  minVersionAndroid: string | null;
  minVersionIos: string | null;
  latestVersionAndroid: string | null;
  latestVersionIos: string | null;
  storeUrlAndroid: string | null;
  storeUrlIos: string | null;
  emergency: MemAdminEmergencyView;
  configVersion: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface MemAdminRuleView {
  id: string;
  appKey: AppExperienceKey;
  mode: AppExperienceRuleMode;
  status: AppExperienceRuleStatus;
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  imageUrl: string | null;
  countdownTo: string | null;
  ctaLabelAr: string | null;
  ctaLabelEn: string | null;
  ctaUrl: string | null;
  startsAt: string;
  endsAt: string | null;
  priority: number;
  allowActiveWork: boolean;
  blockNewWork: boolean;
  dismissible: boolean;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface MemAdminAuditEntry {
  id: string;
  actorUserId: string;
  actorRole: string;
  entityType: "APP_EXPERIENCE_CONFIG" | "APP_EXPERIENCE_RULE" | string;
  entityId: string;
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
  correlationId: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string | null;
}

export interface MemAdminRuleList {
  rules: MemAdminRuleView[];
  total: number;
  limit: number;
  offset: number;
}

export interface MemAdminPreview {
  at: string;
  includedRuleIds: string[];
  /** The public answer for that instant, parsed with the same strict client parser. */
  response: PublicAppConfig;
}

export interface MemAdminMutation<T> {
  data: T;
  configVersion: number;
  /** false: saved, but the public answer may lag for up to 30 s (Redis snapshot not removed). */
  cacheInvalidated: boolean;
}

export interface MemAdminPermissions {
  userId: string;
  permissions: string[];
}

// ---------------------------------------------------------------------------
// Requests

export type MemAdminBaselineField =
  | "minVersionAndroid"
  | "minVersionIos"
  | "latestVersionAndroid"
  | "latestVersionIos"
  | "storeUrlAndroid"
  | "storeUrlIos";
export const MEM_ADMIN_BASELINE_FIELDS: readonly MemAdminBaselineField[] = [
  "minVersionAndroid",
  "minVersionIos",
  "latestVersionAndroid",
  "latestVersionIos",
  "storeUrlAndroid",
  "storeUrlIos",
];
export type MemAdminBaselineChanges = Partial<Record<MemAdminBaselineField, string | null>>;

export interface MemAdminRuleFields {
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  startsAt: string;
  endsAt: string | null;
  priority: number;
  imageUrl: string | null;
  ctaLabelAr: string | null;
  ctaLabelEn: string | null;
  ctaUrl: string | null;
  /** MAINTENANCE and COMING_SOON only */
  allowActiveWork: boolean;
  blockNewWork: boolean;
  /** COMING_SOON only */
  countdownTo: string | null;
  /** ANNOUNCEMENT only */
  dismissible: boolean;
}
export type MemAdminRuleCreate = Partial<MemAdminRuleFields> & {
  mode: AppExperienceRuleMode;
  status?: AppExperienceRuleStatus.DRAFT | AppExperienceRuleStatus.SCHEDULED;
};

export interface MemAdminPreviewQuery {
  platform?: ClientPlatform | null;
  version?: string | null;
  at?: string | null;
  includeRuleIds?: readonly string[];
}

/** The subset of an axios instance this client needs (both admin apps pass theirs). */
export interface MemAdminHttp {
  get(url: string, config?: { params?: Record<string, unknown> }): Promise<{ data: any }>;
  post(url: string, data?: unknown, config?: { headers?: Record<string, string> }): Promise<{ data: any }>;
  put(url: string, data?: unknown): Promise<{ data: any }>;
  delete(url: string, config?: { data?: unknown }): Promise<{ data: any }>;
}

/** Thrown when a 2xx body does not have the documented shape (never shown as success). */
export class MemAdminContractError extends Error {
  constructor(what: string) {
    super(`unexpected_response:${what}`);
    this.name = "MemAdminContractError";
  }
}

const BASE = "/marketing/admin/app-experience";
const enc = encodeURIComponent;

const dataOf = (r: { data: any }, what: string) => {
  const body = r?.data;
  if (!body || typeof body !== "object" || body.success !== true || !body.data || typeof body.data !== "object") throw new MemAdminContractError(what);
  return body.data;
};
const mutation = <T>(r: { data: any }, key: "config" | "rule"): MemAdminMutation<T> => {
  const d = dataOf(r, key);
  if (!d[key] || !Number.isSafeInteger(d.configVersion)) throw new MemAdminContractError(key);
  return { data: d[key] as T, configVersion: d.configVersion, cacheInvalidated: d.cacheInvalidated !== false };
};
const withReason = (body: Record<string, unknown>, reason?: string | null) => {
  const r = typeof reason === "string" ? reason.trim() : "";
  return r ? { ...body, reason: r } : body;
};

export const memAdminPreviewQueryString = (q: MemAdminPreviewQuery = {}) => {
  const p = new URLSearchParams();
  if (q.platform) p.set("platform", q.platform);
  if (q.version) p.set("version", q.version);
  if (q.at) p.set("at", q.at);
  // Repeatable parameter, as the backend expects (not includeRuleId[]=…)
  for (const id of q.includeRuleIds ?? []) p.append("includeRuleId", id);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const createMemAdminApi = (http: MemAdminHttp) => ({
  /** GET /auth/admin/permissions/me: the admin's permissions, read from auth_db. */
  async myPermissions(): Promise<MemAdminPermissions> {
    const d = dataOf(await http.get("/auth/admin/permissions/me"), "permissions");
    if (!Array.isArray(d.permissions)) throw new MemAdminContractError("permissions");
    return { userId: String(d.userId ?? ""), permissions: d.permissions.filter((p: unknown) => typeof p === "string") };
  },
  async listApps(): Promise<MemAdminConfigView[]> {
    const d = dataOf(await http.get(BASE), "apps");
    if (!Array.isArray(d.apps)) throw new MemAdminContractError("apps");
    return d.apps;
  },
  async getApp(appKey: AppExperienceKey): Promise<MemAdminConfigView> {
    return dataOf(await http.get(`${BASE}/${enc(appKey)}`), "config").config;
  },
  async updateBaseline(appKey: AppExperienceKey, changes: MemAdminBaselineChanges, expectedConfigVersion: number, reason?: string | null) {
    return mutation<MemAdminConfigView>(await http.put(`${BASE}/${enc(appKey)}`, withReason({ ...changes, expectedConfigVersion }, reason)), "config");
  },
  async activateEmergency(
    appKey: AppExperienceKey,
    input: { mode: AppExperienceEmergencyMode.MAINTENANCE | AppExperienceEmergencyMode.COMING_SOON; reason: string; blockNewWork: boolean },
    expectedConfigVersion: number,
  ) {
    return mutation<MemAdminConfigView>(await http.post(`${BASE}/${enc(appKey)}/emergency`, { ...input, expectedConfigVersion }), "config");
  },
  async deactivateEmergency(appKey: AppExperienceKey, reason: string, expectedConfigVersion: number) {
    return mutation<MemAdminConfigView>(await http.delete(`${BASE}/${enc(appKey)}/emergency`, { data: { reason, expectedConfigVersion } }), "config");
  },
  async configAudit(appKey: AppExperienceKey, limit = 50): Promise<MemAdminAuditEntry[]> {
    return dataOf(await http.get(`${BASE}/${enc(appKey)}/audit`, { params: { limit } }), "audit").entries;
  },
  /** App-wide history: config and rule audit entries of the app, newest first. */
  async history(appKey: AppExperienceKey, limit = 50): Promise<MemAdminAuditEntry[]> {
    return dataOf(await http.get(`${BASE}/${enc(appKey)}/history`, { params: { limit } }), "history").entries;
  },
  async preview(appKey: AppExperienceKey, q: MemAdminPreviewQuery = {}): Promise<MemAdminPreview> {
    const d = dataOf(await http.get(`${BASE}/${enc(appKey)}/preview${memAdminPreviewQueryString(q)}`), "preview");
    const response = parsePublicAppConfig(d.response, appKey);
    if (!response) throw new MemAdminContractError("preview");
    return { at: d.at, includedRuleIds: Array.isArray(d.includedRuleIds) ? d.includedRuleIds : [], response };
  },
  async listRules(appKey: AppExperienceKey, q: { status?: AppExperienceRuleStatus | null; limit?: number; offset?: number } = {}): Promise<MemAdminRuleList> {
    const params: Record<string, unknown> = { limit: q.limit ?? 50, offset: q.offset ?? 0 };
    if (q.status) params.status = q.status;
    const d = dataOf(await http.get(`${BASE}/${enc(appKey)}/rules`, { params }), "rules");
    if (!Array.isArray(d.rules)) throw new MemAdminContractError("rules");
    return d;
  },
  async getRule(appKey: AppExperienceKey, ruleId: string): Promise<MemAdminRuleView> {
    return dataOf(await http.get(`${BASE}/${enc(appKey)}/rules/${enc(ruleId)}`), "rule").rule;
  },
  async createRule(appKey: AppExperienceKey, body: MemAdminRuleCreate, expectedConfigVersion: number, reason?: string | null) {
    return mutation<MemAdminRuleView>(await http.post(`${BASE}/${enc(appKey)}/rules`, withReason({ ...body, expectedConfigVersion }, reason)), "rule");
  },
  async updateRule(appKey: AppExperienceKey, ruleId: string, changes: Partial<MemAdminRuleFields>, expectedConfigVersion: number, reason?: string | null) {
    return mutation<MemAdminRuleView>(
      await http.put(`${BASE}/${enc(appKey)}/rules/${enc(ruleId)}`, withReason({ ...changes, expectedConfigVersion }, reason)),
      "rule",
    );
  },
  async scheduleRule(appKey: AppExperienceKey, ruleId: string, expectedConfigVersion: number, reason?: string | null) {
    return mutation<MemAdminRuleView>(await http.post(`${BASE}/${enc(appKey)}/rules/${enc(ruleId)}/schedule`, withReason({ expectedConfigVersion }, reason)), "rule");
  },
  /** Cancel (status CANCELLED). The backend never deletes a rule. */
  async cancelRule(appKey: AppExperienceKey, ruleId: string, expectedConfigVersion: number, reason?: string | null) {
    return mutation<MemAdminRuleView>(
      await http.delete(`${BASE}/${enc(appKey)}/rules/${enc(ruleId)}`, { data: withReason({ expectedConfigVersion }, reason) }),
      "rule",
    );
  },
  async ruleAudit(appKey: AppExperienceKey, ruleId: string, limit = 50): Promise<MemAdminAuditEntry[]> {
    return dataOf(await http.get(`${BASE}/${enc(appKey)}/rules/${enc(ruleId)}/audit`, { params: { limit } }), "rule-audit").entries;
  },
});
export type MemAdminApi = ReturnType<typeof createMemAdminApi>;

/** Query-key roots of the MEM admin screens (also invalidated by ADMIN_DATA_CHANGED "app-experience"). */
export const MemAdminQueryKeys = {
  root: "memAdmin",
  permissions: "memAdminPermissions",
} as const;

// ---------------------------------------------------------------------------
// Permissions → which controls to show (the backend enforces the same rules)

export interface MemAdminCapabilities {
  /** Reads need APP_CONTROL or APP_EMERGENCY. */
  canRead: boolean;
  /** Baseline (force update), rule create/update/schedule/cancel: APP_CONTROL. */
  canControl: boolean;
  /** Emergency on/off: APP_EMERGENCY, and nothing else. */
  canEmergency: boolean;
}

export const memAdminCapabilities = (permissions: readonly string[] | null | undefined): MemAdminCapabilities => {
  const has = (p: AdminPermission) => !!permissions?.includes(p);
  const canControl = has(AdminPermission.APP_CONTROL);
  const canEmergency = has(AdminPermission.APP_EMERGENCY);
  return { canRead: canControl || canEmergency, canControl, canEmergency };
};

// ---------------------------------------------------------------------------
// Errors

export interface MemAdminError {
  status: number | null;
  /** The backend's `message` code (e.g. config_version_conflict), or a client-side code. */
  code: string;
  network: boolean;
}

export const memAdminError = (err: unknown): MemAdminError => {
  const e = err as { response?: { status?: number; data?: { message?: unknown } }; code?: string; message?: string } | null;
  if (err instanceof MemAdminContractError) return { status: null, code: "unexpected_response", network: false };
  const status = typeof e?.response?.status === "number" ? e.response.status : null;
  if (status === null) return { status: null, code: "network_error", network: true };
  const msg = e?.response?.data?.message;
  return { status, code: typeof msg === "string" && /^[a-z0-9_]{1,64}$/.test(msg) ? msg : `http_${status}`, network: false };
};

/** Someone else changed this app since it was read: re-read and show the current state. */
export const isMemConfigConflict = (err: unknown) => {
  const { status, code } = memAdminError(err);
  return status === 409 && (code === "config_version_conflict" || code === "concurrent_modification");
};

/** The token predates a permission change: signing in again refreshes it. */
export const isMemPermissionProblem = (err: unknown) => {
  const { status, code } = memAdminError(err);
  return (status === 403 && code === "insufficient_permissions") || (status === 401 && (code === "stale_permission_claim" || code === "invalid_permission_claim"));
};

// ---------------------------------------------------------------------------
// Rules: form ↔ request (shape only; the backend validates the result)

export interface MemRuleForm {
  mode: AppExperienceRuleMode;
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  /** ISO-8601 instant with zone, or "" */
  startsAt: string;
  endsAt: string;
  countdownTo: string;
  priority: string;
  imageUrl: string;
  ctaLabelAr: string;
  ctaLabelEn: string;
  ctaUrl: string;
  allowActiveWork: boolean;
  blockNewWork: boolean;
  dismissible: boolean;
}

export const emptyMemRuleForm = (mode: AppExperienceRuleMode, startsAt = ""): MemRuleForm => ({
  mode,
  titleAr: "",
  titleEn: "",
  bodyAr: "",
  bodyEn: "",
  startsAt,
  endsAt: "",
  countdownTo: "",
  priority: "0",
  imageUrl: "",
  ctaLabelAr: "",
  ctaLabelEn: "",
  ctaUrl: "",
  // D-18 defaults, as the backend applies them
  allowActiveWork: true,
  blockNewWork: true,
  dismissible: true,
});

export const memRuleFormFrom = (r: MemAdminRuleView): MemRuleForm => ({
  mode: r.mode,
  titleAr: r.titleAr,
  titleEn: r.titleEn,
  bodyAr: r.bodyAr,
  bodyEn: r.bodyEn,
  startsAt: r.startsAt,
  endsAt: r.endsAt ?? "",
  countdownTo: r.countdownTo ?? "",
  priority: String(r.priority),
  imageUrl: r.imageUrl ?? "",
  ctaLabelAr: r.ctaLabelAr ?? "",
  ctaLabelEn: r.ctaLabelEn ?? "",
  ctaUrl: r.ctaUrl ?? "",
  allowActiveWork: r.allowActiveWork,
  blockNewWork: r.blockNewWork,
  dismissible: r.dismissible,
});

const blockingMode = (m: AppExperienceRuleMode) => m === AppExperienceRuleMode.MAINTENANCE || m === AppExperienceRuleMode.COMING_SOON;
const optional = (v: string) => (v.trim() === "" ? null : v.trim());
const priorityOf = (v: string) => {
  const t = v.trim();
  // Sent as typed when it isn't a plain integer: the backend answers invalid_priority
  return /^-?\d+$/.test(t) ? Number(t) : (t as unknown as number);
};

/** The fields of a rule form that apply to its mode (others are never sent). */
const ruleFields = (f: MemRuleForm): Partial<MemAdminRuleFields> => {
  const out: Partial<MemAdminRuleFields> = {
    titleAr: f.titleAr.trim(),
    titleEn: f.titleEn.trim(),
    bodyAr: f.bodyAr.trim(),
    bodyEn: f.bodyEn.trim(),
    startsAt: f.startsAt.trim(),
    endsAt: optional(f.endsAt),
    priority: priorityOf(f.priority),
    imageUrl: optional(f.imageUrl),
    ctaLabelAr: optional(f.ctaLabelAr),
    ctaLabelEn: optional(f.ctaLabelEn),
    ctaUrl: optional(f.ctaUrl),
  };
  if (blockingMode(f.mode)) {
    out.allowActiveWork = f.allowActiveWork;
    out.blockNewWork = f.blockNewWork;
  }
  if (f.mode === AppExperienceRuleMode.COMING_SOON) out.countdownTo = optional(f.countdownTo);
  if (f.mode === AppExperienceRuleMode.ANNOUNCEMENT) out.dismissible = f.dismissible;
  return out;
};

export const memRuleCreateBody = (f: MemRuleForm, schedule: boolean): MemAdminRuleCreate => ({
  mode: f.mode,
  status: schedule ? AppExperienceRuleStatus.SCHEDULED : AppExperienceRuleStatus.DRAFT,
  ...ruleFields(f),
});

/** Only the changed fields (the backend answers no_changes otherwise). Mode is immutable. */
export const memRuleUpdateBody = (original: MemAdminRuleView, f: MemRuleForm): Partial<MemAdminRuleFields> => {
  const next = ruleFields({ ...f, mode: original.mode });
  const prev = ruleFields(memRuleFormFrom(original));
  const out: Partial<MemAdminRuleFields> = {};
  for (const k of Object.keys(next) as (keyof MemAdminRuleFields)[]) {
    const a = next[k];
    const b = prev[k];
    const instant = k === "startsAt" || k === "endsAt" || k === "countdownTo";
    const same = instant && typeof a === "string" && typeof b === "string" ? Date.parse(a) === Date.parse(b) : a === b;
    if (!same) (out as Record<string, unknown>)[k] = a;
  }
  return out;
};

// ---------------------------------------------------------------------------
// Baseline (force update): form ↔ request

export type MemBaselineForm = Record<MemAdminBaselineField, string>;

export const memBaselineFormFrom = (c: MemAdminConfigView): MemBaselineForm =>
  Object.fromEntries(MEM_ADMIN_BASELINE_FIELDS.map((k) => [k, c[k] ?? ""])) as MemBaselineForm;

/** Changed fields only; an emptied field is sent as null (clears it). */
export const memBaselineChanges = (c: MemAdminConfigView, f: MemBaselineForm): MemAdminBaselineChanges => {
  const out: MemAdminBaselineChanges = {};
  for (const k of MEM_ADMIN_BASELINE_FIELDS) {
    const next = optional(f[k] ?? "");
    if (next !== (c[k] ?? null)) out[k] = next;
  }
  return out;
};

/**
 * Release versioning limitation (audit F-4): every mobile build currently reports this version.
 * A minimum above it would force an update on every installed app at once, and there is no
 * newer build to update to.
 */
export const MEM_CURRENT_REPORTED_MOBILE_VERSION = "1.0";

/** Platforms whose minimum, as typed, would force every current build (version 1.0) to update. */
export const memForceUpdateAffectsAllBuilds = (f: Partial<MemBaselineForm>): ClientPlatform[] => {
  const out: ClientPlatform[] = [];
  for (const [p, k] of [
    [ClientPlatform.ANDROID, "minVersionAndroid"],
    [ClientPlatform.IOS, "minVersionIos"],
  ] as const) {
    const v = (f[k] ?? "").trim();
    if (v && compareVersions(MEM_CURRENT_REPORTED_MOBILE_VERSION, v) === -1) out.push(p);
  }
  return out;
};

// ---------------------------------------------------------------------------
// Display helpers (no evaluation: the effective state always comes from the preview endpoint)

/** Where a rule's window stands at `nowMs` (for labels; whether it APPLIES comes from preview). */
export const memRuleWindow = (r: Pick<MemAdminRuleView, "startsAt" | "endsAt">, nowMs: number): "upcoming" | "in_window" | "ended" => {
  const s = Date.parse(r.startsAt);
  const e = r.endsAt ? Date.parse(r.endsAt) : null;
  if (e !== null && e <= nowMs) return "ended";
  return s > nowMs ? "upcoming" : "in_window";
};

/**
 * Which rule actions to OFFER, following the documented status model
 * (DRAFT → SCHEDULED → CANCELLED; an ended scheduled rule is history). The backend checks the
 * same transitions on the locked row and answers 409 when they no longer hold.
 */
export const memRuleActions = (r: MemAdminRuleView, nowMs: number, caps: MemAdminCapabilities) => {
  const ended = r.status === AppExperienceRuleStatus.SCHEDULED && memRuleWindow(r, nowMs) === "ended";
  const open = r.status === AppExperienceRuleStatus.DRAFT || (r.status === AppExperienceRuleStatus.SCHEDULED && !ended);
  return {
    edit: caps.canControl && open,
    schedule: caps.canControl && r.status === AppExperienceRuleStatus.DRAFT && !(r.endsAt && Date.parse(r.endsAt) <= nowMs),
    cancel: caps.canControl && open,
    preview: caps.canRead && r.status !== AppExperienceRuleStatus.CANCELLED,
  };
};

/** What the overview shows per app, picked from the backend's own answers. */
export interface MemAppSummary {
  appKey: AppExperienceKey;
  configVersion: number;
  mode: PublicAppConfig["effective"]["mode"];
  source: PublicAppConfig["effective"]["source"];
  blocking: boolean;
  blockNewWork: boolean;
  allowActiveWork: boolean;
  ruleId: string | null;
  endsAt: string | null;
  announcementRuleId: string | null;
  nextTransitionAt: string | null;
  emergency: MemAdminEmergencyView;
  updatedAt: string | null;
  updatedBy: string | null;
  /** The app's state differs from NORMAL, or an announcement is showing. */
  affected: boolean;
}

export const memAppSummary = (config: MemAdminConfigView, preview: MemAdminPreview): MemAppSummary => {
  const e = preview.response.effective;
  return {
    appKey: config.appKey,
    configVersion: config.configVersion,
    mode: e.mode,
    source: e.source,
    blocking: e.blocking,
    blockNewWork: e.blockNewWork,
    allowActiveWork: e.allowActiveWork,
    ruleId: e.ruleId,
    endsAt: e.endsAt,
    announcementRuleId: preview.response.announcement?.ruleId ?? null,
    nextTransitionAt: preview.response.nextTransitionAt,
    emergency: config.emergency,
    updatedAt: config.updatedAt,
    updatedBy: config.updatedBy,
    affected: e.mode !== "NORMAL" || preview.response.announcement !== null || config.emergency.active,
  };
};

/**
 * "YYYY-MM-DDTHH:mm" (an <input type="datetime-local"> value, or what a mobile form typed with
 * a space) in the DEVICE's time zone → ISO-8601 UTC. Invalid or non-existent (DST gap) → null.
 */
export const memLocalInputToIso = (value: string): string | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) return null;
  return dt.toISOString();
};

/** ISO instant → "YYYY-MM-DDTHH:mm" in the device's time zone (for editing). "" when empty. */
export const memIsoToLocalInput = (iso: string | null | undefined): string => {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * Translation key for a backend error code, the same in both admin apps: `mem.errors.<code>`
 * for known codes, or a per-field pattern for the validator's templated codes
 * (invalid_<field>, <field>_required, <field>_too_long, <field>_out_of_range).
 */
export const memErrorKey = (code: string, known: (key: string) => boolean): { key: string; field?: string } => {
  if (known(`mem.errors.${code}`)) return { key: `mem.errors.${code}` };
  const patterns: [RegExp, string][] = [
    [/^invalid_([a-z_]+)$/, "mem.errors.field_invalid"],
    [/^([a-z_]+)_required$/, "mem.errors.field_required"],
    [/^([a-z_]+)_too_long$/, "mem.errors.field_too_long"],
    [/^([a-z_]+)_out_of_range$/, "mem.errors.field_out_of_range"],
  ];
  for (const [re, key] of patterns) {
    const m = re.exec(code);
    if (m && known(`mem.fields.${m[1]}`)) return { key, field: `mem.fields.${m[1]}` };
  }
  return { key: "" };
};
