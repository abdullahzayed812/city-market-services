import { randomUUID } from "crypto";
import jwt from "jsonwebtoken";
import { Express } from "express";
import { AddressInfo } from "net";
import {
  AdminPermission,
  AppError,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleStatus,
  BaseEvent,
} from "@city-market/shared";
import { IAppAvailabilityRepository } from "../../core/interfaces/app-availability.repository";
import { createApp } from "../../app";
import { AdminAppConfig, AdminRule, AuditEntityType, AuditEntry } from "../../core/entities/app-experience-admin.entity";
import { EffectiveStateRecord, OutboxRow } from "../../core/entities/app-experience-events.entity";
import { IEventOutboxRepository } from "../../core/interfaces/event-outbox.repository";
import { AppExperienceAdminTx, IAppExperienceAdminRepository } from "../../core/interfaces/app-experience-admin.repository";
import { ICache } from "../../core/interfaces/cache";
import { createAuthPermissionVerifier } from "../../infrastructure/http/auth-permission.verifier";
import { fakeDb } from "./fakes";

// In-memory world for the P1-06 admin API tests: one store behind both the admin repository
// and the public read path's repositories, so a write is visible to GET /public/app-config.

export const T0 = Date.parse("2030-03-01T12:00:00.000Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const ALL_KEYS = Object.values(AppExperienceKey);

const newConfig = (appKey: AppExperienceKey): AdminAppConfig => ({
  appKey,
  minVersionAndroid: null,
  minVersionIos: null,
  latestVersionAndroid: null,
  latestVersionIos: null,
  storeUrlAndroid: null,
  storeUrlIos: null,
  emergencyMode: AppExperienceEmergencyMode.NONE,
  emergencyReason: null,
  emergencyBlockNewWork: true,
  emergencySetBy: null,
  emergencySetAt: null,
  configVersion: 1,
  updatedBy: null,
  updatedAt: T0 - 100 * HOUR,
});

export interface Store {
  now: number;
  configs: Map<AppExperienceKey, AdminAppConfig>;
  rules: Map<string, AdminRule>;
  audit: AuditEntry[];
  /** P1-07: last announced effective state per app, and the event outbox */
  state: Map<AppExperienceKey, EffectiveStateRecord>;
  outbox: (OutboxRow & { status: "PENDING" | "PUBLISHED" | "FAILED"; publishedAt: number | null; lastError: string | null })[];
  /** Fault injection */
  failAudit: boolean;
  failAfterUpdate: boolean;
  liveCountOverride: number | null;
  /** P1-07: throw inside the transaction right after the outbox insert (crash before commit) */
  failAfterEnqueue: boolean;
  /** Pause a public read right after it loaded the config row / the rules (race tests) */
  gateAfterConfigRead: Promise<void> | null;
  gateAfterRulesRead: Promise<void> | null;
  /** Resolved when a public read reaches a gate */
  onGate: (() => void) | null;
  /** P1-08.2: the availability read fails */
  failAvailability: boolean;
  /** Transactions committed / rolled back */
  commits: number;
  rollbacks: number;
}

export const newStore = (): Store => ({
  now: T0,
  configs: new Map(ALL_KEYS.map((k) => [k, newConfig(k)])),
  rules: new Map(),
  audit: [],
  state: new Map(),
  outbox: [],
  failAudit: false,
  failAfterUpdate: false,
  liveCountOverride: null,
  failAfterEnqueue: false,
  gateAfterConfigRead: null,
  gateAfterRulesRead: null,
  onGate: null,
  failAvailability: false,
  commits: 0,
  rollbacks: 0,
});

const tick = () => new Promise((r) => setImmediate(r));
const isLive = (r: AdminRule, now: number) => r.status === AppExperienceRuleStatus.SCHEDULED && (r.endsAt === null || r.endsAt > now);

/** Transactions with an undo log and per-app row locks (like SELECT … FOR UPDATE). */
export const memoryAdminRepo = (s: Store): IAppExperienceAdminRepository => {
  const locks = new Map<string, Promise<void>>();
  const lockedNow = new Set<string>();
  const acquire = async (key: string): Promise<() => void> => {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    locks.set(key, prev.then(() => mine));
    await prev;
    lockedNow.add(key);
    return () => {
      lockedNow.delete(key);
      release();
    };
  };

  return {
    async transaction<T>(fn: (tx: AppExperienceAdminTx) => Promise<T>): Promise<T> {
      const undo: (() => void)[] = [];
      const held: (() => void)[] = [];
      const tx: AppExperienceAdminTx = {
        async lockConfig(appKey) {
          held.push(await acquire(`cfg:${appKey}`));
          await tick();
          const c = s.configs.get(appKey);
          return c ? { ...c } : null;
        },
        async lockRule(appKey, ruleId) {
          const r = s.rules.get(ruleId);
          return r && r.appKey === appKey ? { ...r } : null;
        },
        async updateConfig(appKey, change, actor) {
          const prev = s.configs.get(appKey)!;
          undo.push(() => s.configs.set(appKey, prev));
          s.configs.set(appKey, { ...prev, ...change, configVersion: prev.configVersion + 1, updatedBy: actor, updatedAt: s.now });
          await tick();
          if (s.failAfterUpdate) throw new Error("simulated failure after the update");
        },
        async insertRule(rule) {
          undo.push(() => s.rules.delete(rule.id));
          s.rules.set(rule.id, { ...rule, updatedBy: rule.createdBy, createdAt: s.now, updatedAt: s.now });
        },
        async updateRule(appKey, ruleId, change, actor) {
          const prev = s.rules.get(ruleId)!;
          if (prev.appKey !== appKey) throw new Error("wrong app");
          undo.push(() => s.rules.set(ruleId, prev));
          s.rules.set(ruleId, { ...prev, ...change, updatedBy: actor, updatedAt: s.now });
        },
        async insertAudit(e) {
          if (s.failAudit) throw new Error("simulated audit insert failure");
          undo.push(() => s.audit.pop());
          s.audit.push({ ...e, createdAt: s.now + s.audit.length });
        },
        async countLiveScheduled(appKey, nowMs) {
          if (s.liveCountOverride !== null) return s.liveCountOverride;
          return [...s.rules.values()].filter((r) => r.appKey === appKey && isLive(r, nowMs)).length;
        },
        async tryLockConfig(appKey) {
          const key = `cfg:${appKey}`;
          if (lockedNow.has(key)) return "locked";
          held.push(await acquire(key));
          const c = s.configs.get(appKey);
          return c ? { ...c } : null;
        },
        async readConfig(appKey) {
          const c = s.configs.get(appKey);
          return c ? { ...c } : null;
        },
        async liveRules(appKey, nowMs) {
          return liveRulesOf(s, appKey, nowMs);
        },
        async getEffectiveState(appKey) {
          const st = s.state.get(appKey);
          return st ? { ...st } : null;
        },
        async saveEffectiveState(st) {
          const prev = s.state.get(st.appKey);
          undo.push(() => (prev ? s.state.set(st.appKey, prev) : s.state.delete(st.appKey)));
          s.state.set(st.appKey, { ...st });
        },
        async enqueueEvents(events) {
          const before = s.outbox.length;
          undo.push(() => s.outbox.splice(before));
          for (const e of events) {
            s.outbox.push({ ...e, seq: s.outbox.length + 1, attempts: 0, status: "PENDING", publishedAt: null, lastError: null });
          }
          if (s.failAfterEnqueue) throw new Error("simulated crash after the outbox insert");
        },
      };
      try {
        const out = await fn(tx);
        s.commits++;
        return out;
      } catch (err) {
        for (const u of undo.reverse()) u();
        s.rollbacks++;
        throw err;
      } finally {
        for (const r of held) r();
      }
    },
    async listConfigs() {
      return [...s.configs.values()].map((c) => ({ ...c })).sort((a, b) => (a.appKey < b.appKey ? -1 : 1));
    },
    async findConfig(k) {
      const c = s.configs.get(k);
      return c ? { ...c } : null;
    },
    async listRules(k, f) {
      const all = [...s.rules.values()]
        .filter((r) => r.appKey === k && (!f.status || r.status === f.status))
        .sort((a, b) => b.startsAt - a.startsAt || (a.id < b.id ? -1 : 1));
      return { rules: all.slice(f.offset, f.offset + f.limit).map((r) => ({ ...r })), total: all.length };
    },
    async findRule(k, id) {
      const r = s.rules.get(id);
      return r && r.appKey === k ? { ...r } : null;
    },
    async listAudit(type, id, limit) {
      return s.audit.filter((a) => a.entityType === type && a.entityId === id).reverse().slice(0, limit);
    },
    async listAppHistory(k, limit) {
      return s.audit
        .filter((a) => (a.entityType === AuditEntityType.APP_CONFIG && a.entityId === k) || (a.entityType === AuditEntityType.RULE && s.rules.get(a.entityId)?.appKey === k))
        .reverse()
        .slice(0, limit);
    },
  };
};

export const liveRulesOf = (s: Store, k: AppExperienceKey, nowMs: number) =>
  [...s.rules.values()]
    .filter((r) => r.appKey === k && isLive(r, nowMs))
    .sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : 1))
    .map((r) => ({ ...r }));

/** The outbox relay's repository over the same store (one relay at a time, like SKIP LOCKED). */
export const memoryOutbox = (s: Store): IEventOutboxRepository & { taken: Set<number> } => {
  const taken = new Set<number>();
  return {
    taken,
    async markPublished(ids, now) {
      for (const r of s.outbox) if (r.status === "PENDING" && ids.includes(r.eventId)) Object.assign(r, { status: "PUBLISHED", publishedAt: now });
    },
    async processDue(limit, now, publish) {
      const rows = s.outbox.filter((r) => r.status === "PENDING" && r.availableAt <= now && !taken.has(r.seq)).slice(0, limit);
      if (rows.length === 0) return 0;
      for (const r of rows) taken.add(r.seq);
      try {
        const outcomes = await publish(rows.map((r) => ({ ...r, payload: { ...r.payload } })));
        for (const o of outcomes) {
          const r = s.outbox.find((x) => x.seq === o.seq)!;
          if (o.result === "published") Object.assign(r, { status: "PUBLISHED", publishedAt: now, attempts: r.attempts + 1 });
          if (o.result === "retry") Object.assign(r, { attempts: r.attempts + 1, availableAt: o.nextAttemptAt, lastError: o.error });
          if (o.result === "failed") Object.assign(r, { status: "FAILED", attempts: r.attempts + 1, lastError: o.error });
        }
      } finally {
        for (const r of rows) taken.delete(r.seq);
      }
      return rows.length;
    },
    async purge(before, limit) {
      const keep = s.outbox.filter((r) => r.status === "PENDING" || r.createdAt >= before);
      const n = Math.min(limit, s.outbox.length - keep.length);
      s.outbox.splice(0, s.outbox.length, ...keep);
      return n;
    },
  };
};

/** P1-08.2: the internal availability read over the same store (one consistent snapshot). */
export const memoryAvailabilityRepo = (s: Store, opts: { fail?: () => boolean } = {}): IAppAvailabilityRepository => ({
  async read(appKey, nowMs) {
    if (opts.fail?.()) throw new Error("simulated database failure");
    const c = s.configs.get(appKey);
    if (!c) return null;
    const st = s.state.get(appKey);
    const state = st ? { ...st } : null;
    return { config: { ...c }, state, rules: liveRulesOf(s, appKey, state ? Math.min(state.evaluatedAt, nowMs) : nowMs) };
  },
});

/** The public read path's repositories over the same store. */
export const publicRepos = (s: Store) => ({
  configs: {
    findAll: async () => [] as any[],
    findByKey: async (k: AppExperienceKey) => {
      const c = s.configs.get(k);
      const row = c ? ({ ...c, emergencySetAt: null, createdAt: new Date(0), updatedAt: new Date(0) } as any) : null;
      const gate = s.gateAfterConfigRead;
      if (gate) {
        s.onGate?.();
        await gate;
      }
      return row;
    },
  },
  rules: {
    findLiveByAppKey: async (k: AppExperienceKey, nowMs: number) => {
      const rows = liveRulesOf(s, k, nowMs);
      const gate = s.gateAfterRulesRead;
      if (gate) {
        s.onGate?.();
        await gate;
      }
      return rows;
    },
  },
});

export const memoryCache = () => {
  const store = new Map<string, string>();
  const c = {
    store,
    enabled: true,
    delFails: false,
    down: false,
    dels: [] as string[],
    getJson: async <T>(key: string): Promise<T | null> => (c.down ? null : store.has(key) ? (JSON.parse(store.get(key)!) as T) : null),
    setJson: async (key: string, value: unknown) => {
      if (c.down) return false;
      store.set(key, JSON.stringify(value));
      return true;
    },
    del: async (key: string) => {
      if (c.down || c.delFails) return false;
      store.delete(key);
      return true;
    },
    // Same contract as RedisCache's Lua scripts (atomic here: no await inside)
    fences: new Map<string, number>(),
    /** Snapshot writes refused by the fence */
    refused: [] as { key: string; version: number }[],
    setVersioned: async (key: string, value: unknown, _ttl: number, version: number) => {
      if (c.down) return false;
      if ((c.fences.get(key) ?? -Infinity) > version) {
        c.refused.push({ key, version });
        return false;
      }
      store.set(key, JSON.stringify(value));
      return true;
    },
    /** dels records every fence-and-delete attempt (the admin path's invalidation) */
    fenceAndDelete: async (key: string, version: number, _fenceTtl?: number) => {
      c.dels.push(key);
      if (c.down || c.delFails) return false;
      c.fences.set(key, Math.max(c.fences.get(key) ?? -Infinity, version));
      store.delete(key);
      return true;
    },
    ping: async () => {},
    readThrough: async <T>(_k: string, _t: number, loader: () => Promise<T>) => loader(),
    close: async () => {},
  };
  return c satisfies ICache;
};

// ---------------------------------------------------------------------------
// auth-service stand-in behind the REAL marketing verifier (createAuthPermissionVerifier):
// it decides from the forwarded token and its own "auth_db" (held), never from claims.

export interface AuthWorld {
  mode: "ok" | "down" | "hang" | "500" | "403";
  held: Map<string, Set<AdminPermission>>;
  revokedSessions: Set<string>;
  calls: { permission: string; userId: string | null }[];
}

export const newAuthWorld = (): AuthWorld => ({ mode: "ok", held: new Map(), revokedSessions: new Set(), calls: [] });

export const fakeAuthFetch =
  (a: AuthWorld): typeof fetch =>
  async (_url: any, init: any) => {
    const { accessToken, permission } = JSON.parse(init.body);
    let payload: any = null;
    try {
      payload = jwt.verify(accessToken, process.env.JWT_ACCESS_SECRET!, { algorithms: ["HS256"] });
    } catch {}
    a.calls.push({ permission, userId: payload?.userId ?? null });
    if (a.mode === "down") throw new TypeError("fetch failed");
    if (a.mode === "hang") {
      return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
    }
    if (a.mode === "500") return new Response("{}", { status: 500 });
    if (a.mode === "403") return new Response("{}", { status: 403 });
    const reply = (data: object) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "content-type": "application/json" } });
    if (!payload) return reply({ decision: "token_invalid", userId: null, sessionId: null, permission });
    const decision = a.revokedSessions.has(payload.sessionId) ? "session_invalid" : a.held.get(payload.userId)?.has(permission) ? "ok" : "permission_missing";
    return reply({ decision, userId: payload.userId, sessionId: payload.sessionId, permission });
  };

export interface Admin {
  userId: string;
  sessionId: string;
  token: string;
}

/** An ADMIN whose token claims `claim` and whose auth_db holds `held` (default: the claim). */
export const makeAdmin = (a: AuthWorld, claim: AdminPermission[], held: AdminPermission[] = claim, role = "ADMIN"): Admin => {
  const userId = randomUUID();
  const sessionId = randomUUID();
  a.held.set(userId, new Set(held));
  const token = jwt.sign({ userId, email: "a@test", role, sessionId, perms: [...claim].sort() }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
  return { userId, sessionId, token };
};

export const serviceToken = (scope: string) =>
  jwt.sign({ sub: `${scope}-service-id`, scope, iss: "auth-service", jti: randomUUID() }, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: 300 });

// ---------------------------------------------------------------------------

export interface Harness {
  store: Store;
  auth: AuthWorld;
  cache: ReturnType<typeof memoryCache>;
  events: BaseEvent[];
  bus: { fail: boolean };
  /**
   * Like an admin UI that re-reads before writing: a write to /admin/app-experience/:appKey…
   * whose body has no expectedConfigVersion gets the app's CURRENT version, read when the call
   * is made. noVersion: send the body exactly as given (tests of the requirement itself).
   */
  call: (
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string>; noVersion?: boolean },
  ) => Promise<{ status: number; body: any; headers: Headers }>;
  close: () => Promise<void>;
}

export const startHarness = async (
  opts: { cache?: ReturnType<typeof memoryCache> | ICache; permissionTimeoutMs?: number; secondInvalidationDelayMs?: number; repo?: IAppExperienceAdminRepository; store?: Store } = {},
): Promise<Harness> => {
  const store = opts.store ?? newStore();
  const auth = newAuthWorld();
  const cache = (opts.cache ?? memoryCache()) as ReturnType<typeof memoryCache>;
  const events: BaseEvent[] = [];
  const bus = { fail: false };
  const app: Express = createApp({
    db: fakeDb("down"), // never used: repositories are injected
    cache,
    clock: () => store.now,
    repositories: {
      ...publicRepos(store),
      admin: opts.repo ?? memoryAdminRepo(store),
      outbox: memoryOutbox(store),
      availability: memoryAvailabilityRepo(store, { fail: () => store.failAvailability }),
    },
    publicRateLimit: { max: 100_000, windowMs: 60_000 },
    permissionVerifier: createAuthPermissionVerifier({
      authServiceUrl: "http://auth.test:3001",
      timeoutMs: opts.permissionTimeoutMs ?? 2000,
      tokens: { getServiceToken: async () => "svc-token", invalidate: () => {} },
      fetchImpl: fakeAuthFetch(auth),
    }),
    events: {
      publish: async (e) => {
        if (bus.fail) throw new Error("RabbitMQ not connected");
        events.push(e);
      },
    },
    secondInvalidationDelayMs: opts.secondInvalidationDelayMs ?? 0,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call: Harness["call"] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    const app = /^\/admin\/app-experience\/([A-Z_]+)(?:\/|$|\?)/.exec(path)?.[1] as AppExperienceKey | undefined;
    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite && app && !o.noVersion && store.configs.has(app)) {
      const b = o.body === undefined ? {} : o.body;
      if (b && typeof b === "object" && !Array.isArray(b) && !("expectedConfigVersion" in b)) {
        o = { ...o, body: { ...b, expectedConfigVersion: store.configs.get(app)!.configVersion } };
      }
    }
    if (o.body !== undefined) {
      headers["content-type"] = "application/json";
      body = typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    }
    const res = await fetch(`${base}${path}`, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, headers: res.headers };
  };
  return { store, auth, cache, events, bus, call, close: () => new Promise<void>((r) => server.close(() => r())) };
};


