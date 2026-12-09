// Fixtures shared by the P1-18 client tests: valid public-config bodies, and a deterministic
// clock + timer queue + storage + fetch for the controller.
import { AppExperienceKey } from "../../../enums/app-experience.enum.js";
import type { AppConfigFetchRequest, AppConfigFetchResult, AppExperienceStorage } from "../client-controller.js";

export const T0 = Date.parse("2030-03-01T12:00:00.000Z");
export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const iso = (ms: number) => new Date(ms).toISOString();

export const content = (over: Record<string, unknown> = {}) => ({
  titleAr: "صيانة",
  titleEn: "Maintenance",
  bodyAr: "نعود قريباً",
  bodyEn: "Back soon",
  imageUrl: null,
  countdownTo: null,
  ctaLabelAr: null,
  ctaLabelEn: null,
  ctaUrl: null,
  ...over,
});

type Mode = "NORMAL" | "MAINTENANCE" | "COMING_SOON" | "FORCE_UPDATE";

/** A valid `data` object as marketing-service returns it. */
export const data = (o: {
  appKey?: string;
  mode?: Mode;
  source?: string;
  serverTime?: number;
  endsAt?: number | null;
  nextTransitionAt?: number | null;
  maxStaleSeconds?: number;
  announcement?: unknown;
  blockNewWork?: boolean;
  allowActiveWork?: boolean;
  configVersion?: number;
  refreshIntervalSeconds?: number;
  forceUpdate?: unknown;
  content?: unknown;
  upcoming?: unknown;
} = {}): any => {
  const mode = o.mode ?? "NORMAL";
  const source = o.source ?? (mode === "NORMAL" ? "DEFAULT" : mode === "FORCE_UPDATE" ? "FORCE_UPDATE" : "RULE");
  const rule = source === "RULE";
  return {
    appKey: o.appKey ?? AppExperienceKey.CUSTOMER,
    configVersion: o.configVersion ?? 3,
    serverTime: iso(o.serverTime ?? T0),
    effective: {
      mode,
      source,
      blocking: mode !== "NORMAL",
      blockNewWork: o.blockNewWork ?? (mode === "MAINTENANCE" || mode === "COMING_SOON"),
      allowActiveWork: o.allowActiveWork ?? true,
      ruleId: rule ? "rule-1" : null,
      endsAt: rule ? (o.endsAt === undefined ? iso(T0 + 2 * HOUR) : o.endsAt === null ? null : iso(o.endsAt)) : null,
      content: o.content !== undefined ? o.content : rule ? content() : null,
      forceUpdate:
        o.forceUpdate !== undefined
          ? o.forceUpdate
          : mode === "FORCE_UPDATE"
            ? { platform: "android", minVersion: "2.0.0", latestVersion: "2.3.1", storeUrl: "https://play.google.com/store/apps/details?id=com.customer" }
            : null,
    },
    announcement: o.announcement ?? null,
    upcoming: o.upcoming ?? [],
    nextTransitionAt: o.nextTransitionAt === undefined ? null : o.nextTransitionAt === null ? null : iso(o.nextTransitionAt),
    client: { platform: "android", version: "1.0.0" },
    refreshIntervalSeconds: o.refreshIntervalSeconds ?? 300,
    maxStaleSeconds: o.maxStaleSeconds ?? 86_400,
  };
};

export const body = (d: any) => ({ success: true, data: d });

export const announcement = (over: Record<string, unknown> = {}) => ({
  ruleId: "ann-1",
  startsAt: iso(T0 - HOUR),
  endsAt: iso(T0 + HOUR),
  dismissible: true,
  content: content({ titleAr: "عرض", titleEn: "Offer", bodyAr: "خصم", bodyEn: "Discount" }),
  ...over,
});

// ---------------------------------------------------------------------------
// Deterministic environment for the controller

export class FakeEnv {
  now = T0;
  private seq = 0;
  timers: { id: number; at: number; fn: () => void }[] = [];
  store = new Map<string, string>();
  calls: AppConfigFetchRequest[] = [];
  responders: ((req: AppConfigFetchRequest) => Promise<AppConfigFetchResult> | AppConfigFetchResult)[] = [];
  /** Used when no responder is queued. */
  fallback: (req: AppConfigFetchRequest) => Promise<AppConfigFetchResult> | AppConfigFetchResult = () => ({ status: 0 });

  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.timers.push({ id, at: this.now + Math.max(0, ms), fn });
    return id;
  };
  clearTimeout = (h: unknown) => {
    this.timers = this.timers.filter((t) => t.id !== h);
  };
  storage: AppExperienceStorage = {
    getItem: async (k) => this.store.get(k) ?? null,
    setItem: async (k, v) => {
      this.store.set(k, v);
    },
    removeItem: async (k) => {
      this.store.delete(k);
    },
  };
  fetchConfig = async (req: AppConfigFetchRequest): Promise<AppConfigFetchResult> => {
    this.calls.push(req);
    const r = this.responders.shift() ?? this.fallback;
    return r(req);
  };
  respond(...rs: typeof this.responders) {
    this.responders.push(...rs);
  }
  options() {
    return {
      now: () => this.now,
      setTimeout: this.setTimeout,
      clearTimeout: this.clearTimeout,
      storage: this.storage,
      fetchConfig: this.fetchConfig,
      random: () => 0.5,
    };
  }
  /** Lets pending promise chains settle. */
  async flush() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  /** Advances the clock by ms, firing due timers in order. */
  async advance(ms: number) {
    const target = this.now + ms;
    await this.flush();
    for (;;) {
      const due = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.now = Math.max(this.now, due.at);
      due.fn();
      await this.flush();
    }
    this.now = target;
    await this.flush();
  }
}

/** A fetch result that never settles (until released). */
export const pending = () => {
  let release!: (r: AppConfigFetchResult) => void;
  const p = new Promise<AppConfigFetchResult>((r) => (release = r));
  return { promise: p, release };
};
