// MEM P1-08.3: the backend's view of "may new work start?" for one app key, read from
// marketing-service's GET /internal/app-availability/:appKey (P1-08.2) with a service token.
//
// Cache (D-C): an answer is reused for at most `cacheTtlMs` (default 5 s) and never past its
// own nextTransitionAt, so a scheduled start or end is honoured on time. `cacheUntil` is only
// the refresh deadline; it is kept apart from the policy's nextTransitionAt (D-B).
//
// Outage (D-B): when a refresh fails (timeout, network, non-200, malformed body), the last
// successful answer (Last-Known-Good) is used while BOTH hold:
//   - less than `lkgMaxAgeMs` (default 10 min) since it was fetched, and
//   - its nextTransitionAt (if any) has not been reached.
// Otherwise the check fails OPEN (new work allowed) with a warning. Being past `cacheUntil`
// never invalidates an answer for LKG use on its own.
//
// Clock skew: nextTransitionAt (used for timers relative to "now") is converted to this
// process's clock relative to the answer's evaluatedAt (receivedAt + (instant - evaluatedAt)).
// blockStartedAt is NOT converted: it is a historical absolute instant that callers compare
// with other absolute timestamps (an order's createdAt from order-service).
//
// Nothing here trusts the client app: the key is fixed per client instance by the calling
// service, never taken from a request.

import { AppExperienceKey } from "../enums/app-experience.enum.js";
import { AppUnavailableError, normalizeRetryAfterSeconds } from "../utils/errors.js";
import { Logger } from "./utils/logger.js";

/** The answer as marketing-service sends it (ISO-8601 instants). */
export interface AppAvailabilityAnswer {
  appKey: AppExperienceKey;
  blockNewWork: boolean;
  mode: string;
  source: string;
  ruleId: string | null;
  evaluatedAt: string;
  nextTransitionAt: string | null;
  /** null while not blocked, and while blocked since an unknown instant (D-K). */
  blockStartedAt: string | null;
}

/** How a check was decided. "off": enforcement disabled, marketing-service not asked. */
export type AvailabilityOrigin = "fresh" | "cache" | "lkg" | "fail_open" | "off";

/**
 * Rollout switch (decision D-I), per calling service (env APP_AVAILABILITY_ENFORCEMENT):
 * - on: blocked → refuse new work (and suppress new-job notifications)
 * - shadow (DEFAULT): ask and log what would have been refused/suppressed, never act on it
 * - off: never ask, never act
 * Enforcement is only ever active when "on" is set explicitly.
 */
export type AvailabilityEnforcement = "off" | "shadow" | "on";

export const AVAILABILITY_ENFORCEMENT_DEFAULT: AvailabilityEnforcement = "shadow";

/** on | shadow | off (any case, trimmed). Anything else, or unset → shadow (never on). */
export const parseAvailabilityEnforcement = (value: unknown): AvailabilityEnforcement => {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return v === "off" || v === "on" || v === "shadow" ? v : AVAILABILITY_ENFORCEMENT_DEFAULT;
};

export interface AvailabilitySettings {
  /** null when MARKETING_SERVICE_URL is missing or invalid: checks are then disabled. */
  baseUrl: string | null;
  /** "off" whenever baseUrl is null. */
  enforcement: AvailabilityEnforcement;
  /** Operational warnings, safe to log (never echo the raw URL, which could hold credentials). */
  warnings: string[];
}

/**
 * Reads the two settings of a calling service. The URL must be an absolute http(s) URL
 * without credentials, query or fragment. Missing / invalid URL → checks disabled (off) with
 * a warning, because a wrong URL would otherwise fail open on every request. Missing /
 * invalid mode → shadow with a warning (an invalid value never enables enforcement).
 */
export const resolveAvailabilitySettings = (raw: { url?: string | null; enforcement?: string | null }): AvailabilitySettings => {
  const warnings: string[] = [];
  const mode = typeof raw.enforcement === "string" ? raw.enforcement.trim().toLowerCase() : "";
  let enforcement = parseAvailabilityEnforcement(mode);
  if (mode === "") warnings.push(`APP_AVAILABILITY_ENFORCEMENT is not set: using "${AVAILABILITY_ENFORCEMENT_DEFAULT}" (log only, nothing refused)`);
  else if (mode !== enforcement) warnings.push(`APP_AVAILABILITY_ENFORCEMENT has an invalid value: using "${AVAILABILITY_ENFORCEMENT_DEFAULT}" (allowed: off, shadow, on)`);

  let baseUrl: string | null = null;
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (url === "") {
    warnings.push("MARKETING_SERVICE_URL is not set: app availability checks are DISABLED (no enforcement, no shadow logs)");
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    const ok =
      parsed !== null &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash;
    if (!ok) warnings.push("MARKETING_SERVICE_URL is invalid (expected e.g. http://marketing-service:3013, no credentials): app availability checks are DISABLED");
    else baseUrl = `${parsed!.origin}${parsed!.pathname.replace(/\/+$/, "")}`;
  }
  if (baseUrl === null) enforcement = "off";
  return { baseUrl, enforcement, warnings };
};

export interface AvailabilityDecision {
  appKey: AppExperienceKey;
  blockNewWork: boolean;
  /**
   * Start of the current continuous block as marketing-service recorded it (absolute epoch
   * ms, not skew-adjusted); null when not blocked or when the start is unknown (D-K).
   * Always null on fail_open / off.
   */
  blockStartedAt: number | null;
  /** Next scheduled change of the answer on this process's clock, or null. */
  nextTransitionAt: number | null;
  origin: AvailabilityOrigin;
}

export interface AppAvailabilityClientOptions {
  /** marketing-service base URL, e.g. http://marketing-service:3013. May be empty only when enforcement is "off". */
  baseUrl: string;
  appKey: AppExperienceKey;
  /** The calling service's token source (ServiceAuthenticator). */
  tokens: { getServiceToken(): Promise<string>; invalidate?(token?: string): void };
  fetchImpl?: typeof fetch;
  /** Epoch ms. */
  clock?: () => number;
  /** Bound on one refresh, token included. Default 1000 ms. */
  timeoutMs?: number;
  /** Default 5000 ms (D-C). */
  cacheTtlMs?: number;
  /** Default 10 min (D-B). */
  lkgMaxAgeMs?: number;
  /**
   * After a failed refresh, no new request to marketing-service before this long (default
   * 5000 ms); meanwhile the outage rule applies (LKG, then fail open). Bounds the work an
   * outage leaves behind: an abandoned request whose host lookup hangs (a stopped container's
   * name takes ~5 s to fail in Docker DNS) keeps a libuv thread busy, and one per request
   * starved every other lookup in the process (found in P1-17).
   */
  failureBackoffMs?: number;
  /** Prefix of log lines, e.g. "order-service". */
  serviceName?: string;
  /** Default "shadow" (D-I). */
  enforcement?: AvailabilityEnforcement;
}

interface Entry {
  answer: AppAvailabilityAnswer;
  /** This process's clock when the answer arrived. */
  fetchedAt: number;
  cacheUntil: number;
  nextTransitionAt: number | null;
  blockStartedAt: number | null;
}

export const DEFAULT_AVAILABILITY_TIMEOUT_MS = 1000;
export const DEFAULT_AVAILABILITY_FAILURE_BACKOFF_MS = 5000;
export const DEFAULT_AVAILABILITY_CACHE_TTL_MS = 5000;
export const DEFAULT_AVAILABILITY_LKG_MAX_AGE_MS = 10 * 60 * 1000;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const instant = (v: unknown): number | null | undefined => {
  if (v === null) return null;
  if (typeof v !== "string" || !ISO.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};

/** The answer, or null when the body is not exactly a valid answer for `appKey`. */
export const parseAvailabilityAnswer = (body: unknown, appKey: AppExperienceKey): AppAvailabilityAnswer | null => {
  const d = (body as any)?.success === true ? (body as any).data : null;
  if (!d || typeof d !== "object") return null;
  if (d.appKey !== appKey || typeof d.blockNewWork !== "boolean") return null;
  if (typeof d.mode !== "string" || typeof d.source !== "string") return null;
  if (d.ruleId !== null && typeof d.ruleId !== "string") return null;
  const evaluatedAt = instant(d.evaluatedAt);
  const next = instant(d.nextTransitionAt);
  const start = instant(d.blockStartedAt);
  if (typeof evaluatedAt !== "number" || next === undefined || start === undefined) return null;
  if (next !== null && next <= evaluatedAt) return null;
  if (!d.blockNewWork && start !== null) return null;
  if (start !== null && start > evaluatedAt) return null;
  return {
    appKey,
    blockNewWork: d.blockNewWork,
    mode: d.mode,
    source: d.source,
    ruleId: d.ruleId,
    evaluatedAt: d.evaluatedAt,
    nextTransitionAt: d.nextTransitionAt,
    blockStartedAt: d.blockStartedAt,
  };
};

class TimeoutError extends Error {}

export class AppAvailabilityClient {
  readonly appKey: AppExperienceKey;
  readonly enforcement: AvailabilityEnforcement;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly lkgMaxAgeMs: number;
  private readonly failureBackoffMs: number;
  /** No refresh before this instant (set after a failed refresh). */
  private retryNotBefore = 0;
  private lastFailure = "";
  private readonly url: string;
  private readonly name: string;
  private entry: Entry | null = null;
  private inflight: Promise<Entry> | null = null;

  constructor(private readonly o: AppAvailabilityClientOptions) {
    this.enforcement = o.enforcement ?? AVAILABILITY_ENFORCEMENT_DEFAULT;
    if (!o.baseUrl && this.enforcement !== "off") throw new Error("AppAvailabilityClient needs a baseUrl unless enforcement is off");
    this.appKey = o.appKey;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.clock = o.clock ?? Date.now;
    this.timeoutMs = Math.max(50, o.timeoutMs ?? DEFAULT_AVAILABILITY_TIMEOUT_MS);
    this.cacheTtlMs = Math.max(0, o.cacheTtlMs ?? DEFAULT_AVAILABILITY_CACHE_TTL_MS);
    this.lkgMaxAgeMs = Math.max(0, o.lkgMaxAgeMs ?? DEFAULT_AVAILABILITY_LKG_MAX_AGE_MS);
    this.failureBackoffMs = Math.max(0, o.failureBackoffMs ?? DEFAULT_AVAILABILITY_FAILURE_BACKOFF_MS);
    this.url = `${(o.baseUrl ?? "").replace(/\/+$/, "")}/internal/app-availability/${encodeURIComponent(o.appKey)}`;
    this.name = o.serviceName ?? "app-availability";
  }

  /** The availability decision now. Never throws. */
  async check(): Promise<AvailabilityDecision> {
    if (this.enforcement === "off") return this.offDecision();
    const now = this.clock();
    const cached = this.entry;
    if (cached && now < cached.cacheUntil) return this.decide(cached, "cache");
    // A refresh failed moments ago: don't ask again yet (failureBackoffMs), decide as in an outage
    if (now < this.retryNotBefore) return this.outageDecision(`${this.lastFailure} (retry after backoff)`);
    try {
      return this.decide(await this.refresh(), "fresh");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastFailure = reason;
      this.retryNotBefore = this.clock() + this.failureBackoffMs;
      return this.outageDecision(reason);
    }
  }

  /** D-B: the last good answer while usable, otherwise fail open. Never throws. */
  private outageDecision(reason: string): AvailabilityDecision {
    const lkg = this.entry;
    const at = this.clock();
    if (lkg && this.lkgUsable(lkg, at)) {
      Logger.warn(`[${this.name}] app availability check failed; using last-known-good answer`, {
        appKey: this.appKey,
        reason,
        ageMs: at - lkg.fetchedAt,
        blockNewWork: lkg.answer.blockNewWork,
      });
      return this.decide(lkg, "lkg");
    }
    Logger.warn(`[${this.name}] app availability check failed; failing open (new work allowed)`, {
      appKey: this.appKey,
      reason,
      lastKnownGood: lkg ? { ageMs: at - lkg.fetchedAt, expired: true } : null,
    });
    return { appKey: this.appKey, blockNewWork: false, blockStartedAt: null, nextTransitionAt: null, origin: "fail_open" };
  }

  /**
   * Throws AppUnavailableError (503 app_unavailable) while new work is blocked. Retry-After
   * is the time to the next scheduled change when one is known, and omitted otherwise.
   */
  async assertNewWorkAllowed(): Promise<AvailabilityDecision> {
    if (this.enforcement === "off") return this.offDecision();
    const d = await this.check();
    if (!d.blockNewWork) return d;
    if (this.enforcement === "shadow") {
      this.logWouldBlock("new work", d);
      return d;
    }
    throw this.unavailableError(d);
  }

  /** The decision returned while enforcement is off (marketing-service is not asked). */
  offDecision(): AvailabilityDecision {
    return { appKey: this.appKey, blockNewWork: false, blockStartedAt: null, nextTransitionAt: null, origin: "off" };
  }

  /** Shadow mode's log line for a refusal that was not enforced. */
  logWouldBlock(what: string, d: AvailabilityDecision, extra: Record<string, unknown> = {}): void {
    Logger.warn(`[${this.name}] app availability (shadow): would refuse ${what}`, { appKey: this.appKey, origin: d.origin, ...extra });
  }

  /** The error to throw for a blocked decision (exposed so callers with exceptions can reuse it). */
  unavailableError(d: AvailabilityDecision): AppUnavailableError {
    const now = this.clock();
    const retryAfterSeconds = d.nextTransitionAt !== null ? normalizeRetryAfterSeconds((d.nextTransitionAt - now) / 1000) : undefined;
    return new AppUnavailableError({ retryAfterSeconds });
  }

  /** LKG rule (D-B): younger than lkgMaxAgeMs AND before its next transition. */
  private lkgUsable(e: Entry, now: number): boolean {
    if (now - e.fetchedAt >= this.lkgMaxAgeMs) return false;
    if (e.nextTransitionAt !== null && now >= e.nextTransitionAt) return false;
    return true;
  }

  private decide(e: Entry, origin: AvailabilityOrigin): AvailabilityDecision {
    return {
      appKey: this.appKey,
      blockNewWork: e.answer.blockNewWork,
      blockStartedAt: e.answer.blockNewWork ? e.blockStartedAt : null,
      nextTransitionAt: e.nextTransitionAt,
      origin,
    };
  }

  /** One refresh at a time per client (single-flight). */
  private refresh(): Promise<Entry> {
    if (!this.inflight) {
      this.inflight = this.withTimeout((signal) => this.fetchOnce(signal)).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new TimeoutError(`timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([fn(ctl.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchOnce(signal: AbortSignal, retried = false): Promise<Entry> {
    const token = await this.o.tokens.getServiceToken();
    const res = await this.fetchImpl(this.url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal });
    if (res.status === 401 && !retried && this.o.tokens.invalidate) {
      // Token rejected (e.g. rotated secret): drop exactly this one and try once more
      this.o.tokens.invalidate(token);
      return this.fetchOnce(signal, true);
    }
    if (res.status !== 200) throw new Error(`marketing-service answered ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error("malformed availability body");
    }
    const answer = parseAvailabilityAnswer(body, this.appKey);
    if (!answer) throw new Error("malformed availability body");

    const fetchedAt = this.clock();
    const evaluatedAt = Date.parse(answer.evaluatedAt);
    const local = (iso: string | null) => (iso === null ? null : fetchedAt + (Date.parse(iso) - evaluatedAt));
    const nextTransitionAt = local(answer.nextTransitionAt);
    const entry: Entry = {
      answer,
      fetchedAt,
      cacheUntil: Math.min(fetchedAt + this.cacheTtlMs, nextTransitionAt ?? Number.POSITIVE_INFINITY),
      nextTransitionAt,
      blockStartedAt: answer.blockStartedAt === null ? null : Date.parse(answer.blockStartedAt),
    };
    this.entry = entry;
    return entry;
  }
}

/**
 * Builds a service's client from its raw env values (MARKETING_SERVICE_URL,
 * APP_AVAILABILITY_ENFORCEMENT), logging each configuration warning once at startup. A
 * missing/invalid URL yields an "off" client (never asks, never refuses); a missing/invalid
 * mode yields "shadow". Enforcement is active only with a valid URL AND an explicit "on".
 */
export const createAppAvailabilityClient = (
  raw: { url?: string | null; enforcement?: string | null },
  options: Omit<AppAvailabilityClientOptions, "baseUrl" | "enforcement">,
): AppAvailabilityClient => {
  const settings = resolveAvailabilitySettings(raw);
  const prefix = `[${options.serviceName ?? "app-availability"}] app availability (${options.appKey})`;
  for (const w of settings.warnings) Logger.warn(`${prefix}: ${w}`);
  const client = new AppAvailabilityClient({ ...options, baseUrl: settings.baseUrl ?? "", enforcement: settings.enforcement });
  Logger.info(`${prefix}: enforcement=${client.enforcement}`);
  return client;
};

