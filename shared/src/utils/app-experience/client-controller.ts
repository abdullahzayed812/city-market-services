// App Experience client controller (MEM P1-18.3). One instance per app. Framework-free: it
// owns fetching, caching, expiry, refresh scheduling, key switching, socket-event and 503
// handling, and exposes a subscribe/getSnapshot store that React (web and React Native) binds
// to with useSyncExternalStore. Every platform dependency is injected:
//   fetchConfig  (transport: fetch on web, fetch with no-cache headers on mobile)
//   storage      (localStorage on web, AsyncStorage on mobile)
//   now / timers (defaults: Date.now, globalThis.setTimeout/clearTimeout)
// Lifecycle signals (foreground/visibility) arrive through setActive().

import { AppExperienceKey, ClientPlatform } from "../../enums/app-experience.enum.js";
import {
  APP_CONFIG_FETCH_TIMEOUT_MS,
  APP_CONFIG_STARTUP_TIMEOUT_MS,
  AppExperienceView,
  CachedAppConfig,
  createCacheRecord,
  defaultAppExperienceView,
  evaluateAppExperience,
  isAppUnavailableResponse,
  nextRefreshAt,
  nextWakeAt,
  parseAppConfigChangedEvent,
  parseCacheRecord,
  parsePublicAppConfigResponse,
  parseRetryAfter,
  renewCacheRecord,
  serializeCacheRecord,
  transitionFetchAt,
} from "./client-config.js";

export type AppConfigRefreshReason =
  | "startup"
  | "foreground"
  | "timer"
  | "transition"
  | "socket"
  | "app_unavailable"
  | "retry"
  | "key_change"
  | "online";

export interface AbortSignalLike {
  readonly aborted: boolean;
}

export interface AppConfigFetchRequest {
  appKey: AppExperienceKey;
  platform: ClientPlatform;
  version: string | null;
  /** ETag of the cached answer for this key (mobile sends it as If-None-Match). */
  etag: string | null;
  reason: AppConfigRefreshReason;
  signal?: AbortSignalLike;
}

export interface AppConfigFetchResult {
  status: number;
  /** Parsed JSON body (undefined when there was none or it was not JSON). */
  body?: unknown;
  etag?: string | null;
  /** Raw Retry-After header value. */
  retryAfter?: string | number | null;
}

export interface AppExperienceStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

type TimerHandle = unknown;

export interface AppExperienceControllerOptions {
  appKey: AppExperienceKey;
  platform: ClientPlatform;
  /** Installed app version (mobile); null on web. */
  version?: string | null;
  fetchConfig: (req: AppConfigFetchRequest) => Promise<AppConfigFetchResult>;
  storage: AppExperienceStorage;
  /** Storage key prefix, e.g. "citymarket" → "citymarket:appcfg:v1:CUSTOMER". */
  storagePrefix?: string;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  /** [0, 1); used for polling jitter. */
  random?: () => number;
  startupTimeoutMs?: number;
  fetchTimeoutMs?: number;
  /** 503 app_unavailable bursts trigger at most one refresh per this interval. */
  appUnavailableMinIntervalMs?: number;
  /** A Retry button tap is ignored when the previous request started less than this ago. */
  retryMinIntervalMs?: number;
  /** Optional diagnostics hook (never receives tokens: the config request carries none). */
  onDiagnostic?: (event: string, data?: Record<string, unknown>) => void;
}

export interface AppExperienceSnapshot {
  appKey: AppExperienceKey;
  /** True once the first answer arrived or the startup timeout elapsed (never blocks longer). */
  ready: boolean;
  view: AppExperienceView;
  fetching: boolean;
  /** Last failure code ("network", "timeout", "invalid_response", "http_503", …) or null. */
  lastError: string | null;
  /** Device ms of the last 200/304. */
  lastSuccessAt: number | null;
}

const MAX_DISMISSED = 50;
const MAX_SEEN_EVENTS = 100;
const FOLLOW_UP_REASONS = new Set<AppConfigRefreshReason>(["socket", "app_unavailable", "retry", "transition"]);

export const appConfigStorageKey = (prefix: string, appKey: AppExperienceKey) => `${prefix}:appcfg:v1:${appKey}`;
export const appConfigDismissedStorageKey = (prefix: string, appKey: AppExperienceKey) => `${prefix}:appcfg:dismissed:v1:${appKey}`;

const viewFingerprint = (v: AppExperienceView) => JSON.stringify(v);

export class AppExperienceController {
  private readonly o: Required<
    Pick<AppExperienceControllerOptions, "platform" | "fetchConfig" | "storage" | "storagePrefix" | "now" | "setTimeout" | "clearTimeout" | "random" | "startupTimeoutMs" | "fetchTimeoutMs" | "appUnavailableMinIntervalMs" | "retryMinIntervalMs">
  > & { onDiagnostic?: AppExperienceControllerOptions["onDiagnostic"] };
  private readonly version: string | null;
  private appKey: AppExperienceKey;
  private cache: CachedAppConfig | null = null;
  private dismissed: string[] = [];
  private generation = 0;
  private failures = 0;
  private retryAfterSeconds: number | null = null;
  private lastAttemptAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private lastError: string | null = null;
  private jitter = 0.5;
  private inFlight: Promise<void> | null = null;
  private inFlightGeneration = -1;
  private followUp = false;
  private timer: TimerHandle | null = null;
  private active = true;
  private started = false;
  private stopped = false;
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private seenEvents: string[] = [];
  private listeners = new Set<() => void>();
  private snapshot: AppExperienceSnapshot;
  private fingerprint: string;

  constructor(options: AppExperienceControllerOptions) {
    const g = globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => TimerHandle; clearTimeout: (h: TimerHandle) => void };
    this.o = {
      platform: options.platform,
      fetchConfig: options.fetchConfig,
      storage: options.storage,
      storagePrefix: options.storagePrefix ?? "citymarket",
      now: options.now ?? (() => Date.now()),
      setTimeout: options.setTimeout ?? ((fn, ms) => g.setTimeout(fn, ms)),
      clearTimeout: options.clearTimeout ?? ((h) => g.clearTimeout(h)),
      random: options.random ?? Math.random,
      startupTimeoutMs: options.startupTimeoutMs ?? APP_CONFIG_STARTUP_TIMEOUT_MS,
      fetchTimeoutMs: options.fetchTimeoutMs ?? APP_CONFIG_FETCH_TIMEOUT_MS,
      appUnavailableMinIntervalMs: options.appUnavailableMinIntervalMs ?? 5_000,
      retryMinIntervalMs: options.retryMinIntervalMs ?? 1_000,
      onDiagnostic: options.onDiagnostic,
    };
    this.version = options.version ?? null;
    this.appKey = options.appKey;
    const view = defaultAppExperienceView(this.appKey);
    this.fingerprint = viewFingerprint(view);
    this.snapshot = { appKey: this.appKey, ready: false, view, fetching: false, lastError: null, lastSuccessAt: null };
  }

  // ---------------------------------------------------------------------------
  // Store API (useSyncExternalStore)

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): AppExperienceSnapshot => this.snapshot;

  getAppKey(): AppExperienceKey {
    return this.appKey;
  }

  getPlatform(): ClientPlatform {
    return this.o.platform;
  }

  getVersion(): string | null {
    return this.version;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle

  /**
   * Loads the cache, shows it at once (or NORMAL), and starts the first request. Resolves when
   * that request finished or after the startup timeout (default 2 s), whichever comes first;
   * the request keeps running in the background. Idempotent.
   */
  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.started = true;
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    const startupTimer = this.o.setTimeout(() => this.markReady("startup_timeout"), this.o.startupTimeoutMs);
    const gen = this.generation;
    void (async () => {
      await this.loadKey(gen);
      if (this.stopped) return;
      this.reevaluate();
      await this.refresh("startup");
      this.o.clearTimeout(startupTimer);
      this.markReady("first_answer");
    })();
    return this.readyPromise;
  }

  /** Stops timers; pending results are ignored. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.markReady("stopped");
  }

  /**
   * Foreground (mobile AppState "active") / visible tab (web). Inactive: no timers, no
   * polling. Becoming active again re-evaluates and refreshes once.
   */
  setActive(active: boolean): void {
    if (this.stopped || active === this.active) return;
    this.active = active;
    if (!active) {
      this.clearTimer();
      return;
    }
    if (!this.started) return;
    this.reevaluate();
    void this.refresh("foreground");
  }

  /**
   * Switches the app key (Courier: COURIER ↔ FREE_COURIER). The previous key's cache, view,
   * dismissals and in-flight result are dropped; the new key's cache is loaded and fetched.
   */
  setAppKey(appKey: AppExperienceKey): void {
    if (appKey === this.appKey) return;
    this.generation++;
    this.appKey = appKey;
    this.cache = null;
    this.dismissed = [];
    this.failures = 0;
    this.retryAfterSeconds = null;
    this.lastAttemptAt = null;
    this.lastError = null;
    this.followUp = false;
    this.clearTimer();
    this.reevaluate();
    this.diag("key_change", { appKey });
    if (!this.started || this.stopped) return;
    const gen = this.generation;
    void (async () => {
      await this.loadKey(gen);
      if (gen !== this.generation || this.stopped) return;
      this.reevaluate();
      void this.refresh("key_change");
    })();
  }

  // ---------------------------------------------------------------------------
  // Triggers

  /**
   * Fetches the config now. Single-flight: while a request for the current key is running,
   * the call joins it (socket/503/retry/transition calls queue exactly one follow-up request,
   * because the running one may have read the state before the change).
   */
  refresh(reason: AppConfigRefreshReason): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight && this.inFlightGeneration === this.generation) {
      if (FOLLOW_UP_REASONS.has(reason)) this.followUp = true;
      return this.inFlight;
    }
    const now = this.o.now();
    if (reason === "app_unavailable" && this.lastAttemptAt !== null && now - this.lastAttemptAt < this.o.appUnavailableMinIntervalMs) {
      return Promise.resolve();
    }
    if (reason === "retry" && this.lastAttemptAt !== null && now - this.lastAttemptAt < this.o.retryMinIntervalMs) {
      return Promise.resolve();
    }
    const gen = this.generation;
    this.lastAttemptAt = now;
    this.jitter = this.o.random();
    this.inFlightGeneration = gen;
    this.clearTimer();
    this.publish({ fetching: true });
    this.diag("refresh", { reason, appKey: this.appKey });
    const p = this.fetchOnce(gen, reason).finally(() => {
      if (this.inFlight === p) {
        this.inFlight = null;
        this.inFlightGeneration = -1;
      }
      if (gen !== this.generation || this.stopped) return;
      this.publish({ fetching: false });
      if (this.followUp) {
        this.followUp = false;
        void this.refresh("socket");
        return;
      }
      this.schedule();
    });
    this.inFlight = p;
    return p;
  }

  /** User tapped Retry on a blocking screen. */
  retry(): Promise<void> {
    return this.refresh("retry");
  }

  /**
   * APP_CONFIG_CHANGED from the socket. Malformed, other-key and duplicate (eventId) events are
   * ignored. Returns true when it triggered a refresh.
   */
  handleSocketEvent(payload: unknown): boolean {
    const ev = parseAppConfigChangedEvent(payload);
    if (!ev || ev.appKey !== this.appKey) return false;
    if (this.seenEvents.includes(ev.eventId)) return false;
    this.seenEvents.push(ev.eventId);
    if (this.seenEvents.length > MAX_SEEN_EVENTS) this.seenEvents.shift();
    void this.refresh("socket");
    return true;
  }

  /**
   * Any API response. Only HTTP 503 with message "app_unavailable" counts: it triggers a
   * (throttled) refresh and returns true. Everything else returns false.
   */
  handleApiResponse(status: unknown, body: unknown): boolean {
    if (!isAppUnavailableResponse(status, body)) return false;
    void this.refresh("app_unavailable");
    return true;
  }

  /** Remembers a dismissal for the announcement's rule (only dismissible announcements). */
  dismissAnnouncement(ruleId: string): void {
    if (!ruleId || this.dismissed.includes(ruleId)) return;
    this.dismissed = [...this.dismissed, ruleId].slice(-MAX_DISMISSED);
    void this.safeStorage(() => this.o.storage.setItem(appConfigDismissedStorageKey(this.o.storagePrefix, this.appKey), JSON.stringify(this.dismissed)));
    this.reevaluate();
  }

  // ---------------------------------------------------------------------------
  // Internals

  private markReady(why: string) {
    if (this.ready) return;
    this.ready = true;
    this.diag("ready", { why });
    this.publish({});
    this.resolveReady?.();
  }

  private async loadKey(gen: number): Promise<void> {
    const key = this.appKey;
    const now = this.o.now();
    const raw = await this.safeStorage(() => this.o.storage.getItem(appConfigStorageKey(this.o.storagePrefix, key)));
    if (gen !== this.generation) return;
    if (typeof raw === "string") {
      const parsed = parseCacheRecord(raw, key, now);
      if (parsed) this.cache = parsed;
      else {
        this.diag("cache_discarded", { appKey: key });
        void this.safeStorage(() => this.o.storage.removeItem(appConfigStorageKey(this.o.storagePrefix, key)));
      }
    }
    const rawDismissed = await this.safeStorage(() => this.o.storage.getItem(appConfigDismissedStorageKey(this.o.storagePrefix, key)));
    if (gen !== this.generation) return;
    if (typeof rawDismissed === "string") {
      try {
        const list = JSON.parse(rawDismissed);
        if (Array.isArray(list)) this.dismissed = list.filter((x): x is string => typeof x === "string").slice(-MAX_DISMISSED);
      } catch {
        // corrupt: start empty
      }
    }
  }

  private async fetchOnce(gen: number, reason: AppConfigRefreshReason): Promise<void> {
    const key = this.appKey;
    const AbortCtor = (globalThis as unknown as { AbortController?: new () => { signal: AbortSignalLike; abort(): void } }).AbortController;
    const abort = AbortCtor ? new AbortCtor() : null;
    let timeoutHandle: TimerHandle | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timeoutHandle = this.o.setTimeout(() => resolve("timeout"), this.o.fetchTimeoutMs);
    });
    let result: AppConfigFetchResult | "timeout";
    try {
      result = await Promise.race([
        this.o.fetchConfig({ appKey: key, platform: this.o.platform, version: this.version, etag: this.cache?.etag ?? null, reason, signal: abort?.signal }),
        timeout,
      ]);
    } catch {
      result = { status: 0 };
    } finally {
      if (timeoutHandle !== null) this.o.clearTimeout(timeoutHandle);
    }
    if (result === "timeout") abort?.abort();
    if (gen !== this.generation || this.stopped) return;
    const now = this.o.now();
    if (result === "timeout") return this.onFailure("timeout", null);
    if (result.status === 200) {
      const config = parsePublicAppConfigResponse(result.body, key);
      if (!config) return this.onFailure("invalid_response", null);
      this.cache = createCacheRecord(config, { etag: result.etag ?? null, deviceNow: now });
      return this.onSuccess();
    }
    if (result.status === 304) {
      if (!this.cache) return this.onFailure("unexpected_304", null);
      this.cache = renewCacheRecord(this.cache, now);
      return this.onSuccess();
    }
    return this.onFailure(result.status === 0 ? "network" : `http_${result.status}`, parseRetryAfter(result.retryAfter, now));
  }

  private onSuccess() {
    this.failures = 0;
    this.retryAfterSeconds = null;
    this.lastError = null;
    this.lastSuccessAt = this.o.now();
    const cache = this.cache!;
    void this.safeStorage(() => this.o.storage.setItem(appConfigStorageKey(this.o.storagePrefix, cache.appKey), serializeCacheRecord(cache)));
    this.reevaluate();
  }

  private onFailure(code: string, retryAfterSeconds: number | null) {
    this.failures++;
    this.retryAfterSeconds = retryAfterSeconds;
    this.lastError = code;
    this.diag("fetch_failed", { code, failures: this.failures });
    this.reevaluate();
  }

  /**
   * Recomputes the view and publishes only when it changed. Status fields (lastError,
   * lastSuccessAt) travel with the next publish (the end of the request), so an identical answer
   * costs exactly two notifications (fetching on/off) and keeps the same view object.
   */
  private reevaluate() {
    const view = evaluateAppExperience({
      appKey: this.appKey,
      cache: this.cache,
      deviceNow: this.o.now(),
      installedVersion: this.version,
      dismissed: this.dismissed,
    });
    const fp = viewFingerprint(view);
    if (fp === this.fingerprint) return;
    this.fingerprint = fp;
    this.publish({ view });
  }

  private publish(patch: Partial<AppExperienceSnapshot>) {
    const next: AppExperienceSnapshot = {
      appKey: this.appKey,
      ready: this.ready,
      view: patch.view ?? (this.snapshot.view.appKey === this.appKey ? this.snapshot.view : defaultAppExperienceView(this.appKey)),
      fetching: patch.fetching ?? this.snapshot.fetching,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
    };
    const s = this.snapshot;
    if (s.appKey === next.appKey && s.ready === next.ready && s.view === next.view && s.fetching === next.fetching && s.lastError === next.lastError && s.lastSuccessAt === next.lastSuccessAt) return;
    this.snapshot = next;
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        // a listener must not break the controller
      }
    }
  }

  private schedule() {
    this.clearTimer();
    if (this.stopped || !this.active || !this.started) return;
    const now = this.o.now();
    const wakeAt = nextWakeAt({
      cache: this.cache,
      lastAttemptAt: this.lastAttemptAt,
      failures: this.failures,
      retryAfterSeconds: this.retryAfterSeconds,
      random: this.jitter,
      deviceNow: now,
    });
    this.timer = this.o.setTimeout(() => this.onWake(), wakeAt - now);
  }

  private onWake() {
    this.timer = null;
    if (this.stopped || !this.active) return;
    this.reevaluate();
    const now = this.o.now();
    const due = nextRefreshAt({ cache: this.cache, lastAttemptAt: this.lastAttemptAt, failures: this.failures, retryAfterSeconds: this.retryAfterSeconds, random: this.jitter });
    if (now >= due) {
      const t = transitionFetchAt(this.cache);
      void this.refresh(t !== null && now >= t && (this.lastAttemptAt ?? -Infinity) < t ? "transition" : "timer");
      return;
    }
    this.schedule();
  }

  private clearTimer() {
    if (this.timer !== null) {
      this.o.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async safeStorage<T>(fn: () => Promise<T> | T): Promise<T | null> {
    try {
      return await fn();
    } catch {
      return null; // storage unavailable (private mode, quota): behave as if empty
    }
  }

  private diag(event: string, data?: Record<string, unknown>) {
    try {
      this.o.onDiagnostic?.(event, data);
    } catch {
      // ignore
    }
  }
}

export const createAppExperienceController = (options: AppExperienceControllerOptions) => new AppExperienceController(options);
