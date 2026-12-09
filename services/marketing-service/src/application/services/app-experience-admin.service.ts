import { randomUUID } from "crypto";
import {
  AppError,
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleInput,
  AppExperienceRuleStatus,
  resolveAppExperience,
} from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import {
  AdminAppConfig,
  AdminRule,
  AppBaseline,
  AuditAction,
  AuditContext,
  AuditEntityType,
  AuditEntry,
  BASELINE_FIELDS,
  EmergencyState,
  RULE_FIELDS,
  RuleFields,
} from "../../core/entities/app-experience-admin.entity";
import { AppExperienceAdminTx, IAppExperienceAdminRepository } from "../../core/interfaces/app-experience-admin.repository";
import { IAppExperienceRuleRepository } from "../../core/interfaces/app-experience-rule.repository";
import { ICache } from "../../core/interfaces/cache";
import { StateChangedBy } from "../../core/entities/app-experience-events.entity";
import { adminDataChangedEvent, appConfigChangedEvent, carryBlockState, recordEffectiveState } from "./app-experience-state";
import { EventDispatcher } from "./event-relay.service";
import { PublicAppConfig, toPublicAppConfig } from "../dto/public-app-config.dto";
import {
  appConfigSnapshotKey,
  AppConfigUnavailableError,
  maxStaleSeconds,
  REFRESH_INTERVAL_SECONDS,
  SNAPSHOT_FENCE_TTL_SECONDS,
} from "./public-app-config.service";
import {
  BaselineInput,
  checkBaseline,
  checkRule,
  checkTransition,
  EmergencyActivation,
  LIMITS,
  PreviewQuery,
  RuleCreateInput,
  RuleUpdateInput,
} from "../validation/app-experience-admin.validation";

// App Experience Control, admin side (MEM P1-06). Every mutation runs as ONE transaction:
//   1. lock the app's config row (serializes every change to that app)
//   2. check expectedConfigVersion (required; a retried or stale request gets 409 here)
//   3. apply the change, bump config_version
//   4. insert the audit row
//   5. commit (any failure before this rolls everything back, the audit row included)
//   (P1-07, same transaction) record the app's effective state and put APP_CONFIG_CHANGED /
//   ADMIN_DATA_CHANGED in the event outbox: they exist exactly when the change does
// Only after the commit: fence and delete the app's Redis snapshot (the public read path rebuilds it
// from MySQL, and no older read can store a snapshot again), then publish the events (a failed
// publish stays in the outbox for the relay). Neither can undo or fail a committed change;
// failures are logged and reported in the response (cacheInvalidated).

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Config as an admin sees it (instants as ISO-8601 UTC). */
export const configView = (c: AdminAppConfig) => ({
  appKey: c.appKey,
  minVersionAndroid: c.minVersionAndroid,
  minVersionIos: c.minVersionIos,
  latestVersionAndroid: c.latestVersionAndroid,
  latestVersionIos: c.latestVersionIos,
  storeUrlAndroid: c.storeUrlAndroid,
  storeUrlIos: c.storeUrlIos,
  emergency: {
    active: c.emergencyMode !== AppExperienceEmergencyMode.NONE,
    mode: c.emergencyMode,
    reason: c.emergencyReason,
    blockNewWork: c.emergencyBlockNewWork,
    setBy: c.emergencySetBy,
    setAt: iso(c.emergencySetAt),
  },
  configVersion: c.configVersion,
  updatedBy: c.updatedBy,
  updatedAt: iso(c.updatedAt),
});

export const ruleView = (r: AdminRule) => ({
  id: r.id,
  appKey: r.appKey,
  mode: r.mode,
  status: r.status,
  titleAr: r.titleAr,
  titleEn: r.titleEn,
  bodyAr: r.bodyAr,
  bodyEn: r.bodyEn,
  imageUrl: r.imageUrl,
  countdownTo: iso(r.countdownTo),
  ctaLabelAr: r.ctaLabelAr,
  ctaLabelEn: r.ctaLabelEn,
  ctaUrl: r.ctaUrl,
  startsAt: iso(r.startsAt),
  endsAt: iso(r.endsAt),
  priority: r.priority,
  allowActiveWork: r.allowActiveWork,
  blockNewWork: r.blockNewWork,
  dismissible: r.dismissible,
  createdBy: r.createdBy,
  updatedBy: r.updatedBy,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

export const auditView = (a: AuditEntry) => ({
  id: a.id,
  actorUserId: a.actorUserId,
  actorRole: a.actorRole,
  entityType: a.entityType,
  entityId: a.entityId,
  action: a.action,
  before: a.before,
  after: a.after,
  reason: a.reason,
  correlationId: a.correlationId,
  ip: a.ip,
  userAgent: a.userAgent,
  createdAt: a.createdAt === undefined ? null : iso(a.createdAt),
});

// Audit snapshots: only the fields an admin edits (no timestamps of other rows, no tokens)
const baselineSummary = (b: AppBaseline, configVersion: number) => ({
  ...Object.fromEntries(BASELINE_FIELDS.map((f) => [f, b[f]])),
  configVersion,
});
const emergencySummary = (e: EmergencyState, configVersion: number) => ({
  emergencyMode: e.emergencyMode,
  emergencyBlockNewWork: e.emergencyBlockNewWork,
  emergencySetBy: e.emergencySetBy,
  emergencySetAt: iso(e.emergencySetAt),
  configVersion,
});
const ruleSummary = (appKey: AppExperienceKey, status: AppExperienceRuleStatus, f: RuleFields, configVersion: number) => ({
  appKey,
  status,
  ...Object.fromEntries(
    RULE_FIELDS.map((k) => [k, k === "startsAt" || k === "endsAt" || k === "countdownTo" ? iso(f[k] as number | null) : f[k]]),
  ),
  configVersion,
});

const pickRuleFields = (r: RuleFields): RuleFields => Object.fromEntries(RULE_FIELDS.map((k) => [k, r[k]])) as unknown as RuleFields;

export interface MutationResult<T> {
  data: T;
  configVersion: number;
  /** false: the Redis snapshot could not be fenced/deleted (Redis unavailable); see invalidate(). */
  cacheInvalidated: boolean;
}

export interface AppExperienceAdminServiceDeps {
  repo: IAppExperienceAdminRepository;
  /** The public read path's rule query (live SCHEDULED rules): preview uses exactly the same rows. */
  liveRules: IAppExperienceRuleRepository;
  cache: ICache;
  /** Publishes the committed outbox events (P1-07). Without it they wait for the relay. */
  dispatcher?: EventDispatcher;
  /** Called after every commit (the scheduler re-plans its next boundary). */
  onCommitted?: (appKey: AppExperienceKey) => void;
  clock?: () => number;
  /**
   * One more fence-and-delete this long after the first (covers a short Redis blip during the
   * first two attempts). Default 1000 ms. 0 disables it.
   */
  secondInvalidationDelayMs?: number;
}

type Mutation<T> = (
  tx: AppExperienceAdminTx,
  config: AdminAppConfig,
  now: number,
) => Promise<{ data: T; audit: Pick<AuditEntry, "entityType" | "entityId" | "action" | "before" | "after" | "reason">; adminResourceId: string }>;

export class AppExperienceAdminService {
  private readonly clock: () => number;
  private readonly secondDelay: number;

  constructor(private readonly deps: AppExperienceAdminServiceDeps) {
    this.clock = deps.clock ?? Date.now;
    this.secondDelay = deps.secondInvalidationDelayMs ?? 1000;
  }

  // -------------------------------------------------------------------------
  // Reads

  async listConfigs() {
    return (await this.deps.repo.listConfigs()).map(configView);
  }

  async getConfig(appKey: AppExperienceKey) {
    return configView(await this.requireConfig(appKey));
  }

  async listRules(appKey: AppExperienceKey, filter: { status?: AppExperienceRuleStatus; limit: number; offset: number }) {
    const { rules, total } = await this.deps.repo.listRules(appKey, filter);
    return { rules: rules.map(ruleView), total, limit: filter.limit, offset: filter.offset };
  }

  async getRule(appKey: AppExperienceKey, ruleId: string) {
    return ruleView(await this.requireRule(appKey, ruleId));
  }

  async configAudit(appKey: AppExperienceKey, limit: number) {
    return (await this.deps.repo.listAudit(AuditEntityType.APP_CONFIG, appKey, limit)).map(auditView);
  }

  async ruleAudit(appKey: AppExperienceKey, ruleId: string, limit: number) {
    await this.requireRule(appKey, ruleId);
    return (await this.deps.repo.listAudit(AuditEntityType.RULE, ruleId, limit)).map(auditView);
  }

  /** App-wide history: config and rule audit entries of this app, newest first (read-only). */
  async appHistory(appKey: AppExperienceKey, limit: number) {
    return (await this.deps.repo.listAppHistory(appKey, limit)).map(auditView);
  }

  /**
   * What the public endpoint would answer at `at` (default now) for this platform/version,
   * computed by the same shared resolver and the same public DTO, from MySQL (never the
   * Redis snapshot). includeRuleIds: DRAFT (or SCHEDULED) rules of this app taken into
   * account as if they were scheduled. Nothing is written.
   */
  async preview(appKey: AppExperienceKey, q: PreviewQuery): Promise<{ at: string; includedRuleIds: string[]; response: PublicAppConfig }> {
    const at = q.at ?? this.clock();
    const config = await this.requireConfig(appKey);
    const live = await this.deps.liveRules.findLiveByAppKey(appKey, at);
    const rules: AppExperienceRuleInput[] = [...live];
    for (const id of q.ruleIds) {
      const r = await this.requireRule(appKey, id);
      if (r.status === AppExperienceRuleStatus.CANCELLED) throw new AppError(400, "rule_not_previewable");
      if (rules.some((x) => x.id === r.id)) continue;
      rules.push({ ...pickRuleFields(r), id: r.id, appKey: r.appKey, status: AppExperienceRuleStatus.SCHEDULED });
    }
    const resolution = resolveAppExperience(config, rules, { now: at, platform: q.platform, version: q.version });
    const response = toPublicAppConfig(resolution, {
      configVersion: config.configVersion,
      refreshIntervalSeconds: REFRESH_INTERVAL_SECONDS,
      maxStaleSeconds: maxStaleSeconds(resolution.effective.mode, resolution.effective.source, resolution.effective.endsAt, at),
    });
    return { at: new Date(at).toISOString(), includedRuleIds: q.ruleIds, response };
  }

  // -------------------------------------------------------------------------
  // Mutations

  async updateBaseline(appKey: AppExperienceKey, input: BaselineInput, ctx: AuditContext) {
    return this.mutate(appKey, ctx, input.expectedConfigVersion, async (tx, config) => {
      const before: AppBaseline = Object.fromEntries(BASELINE_FIELDS.map((f) => [f, config[f]])) as unknown as AppBaseline;
      const merged: AppBaseline = { ...before, ...input.change };
      checkBaseline(merged);
      const change = Object.fromEntries(BASELINE_FIELDS.filter((f) => merged[f] !== before[f]).map((f) => [f, merged[f]])) as Partial<AppBaseline>;
      if (Object.keys(change).length === 0) throw new AppError(400, "no_changes");
      await tx.updateConfig(appKey, change, ctx.actorUserId);
      const version = config.configVersion + 1;
      return {
        data: configView({ ...config, ...merged, configVersion: version, updatedBy: ctx.actorUserId }),
        audit: {
          entityType: AuditEntityType.APP_CONFIG,
          entityId: appKey,
          action: AuditAction.CONFIG_UPDATE,
          before: baselineSummary(before, config.configVersion),
          after: baselineSummary(merged, version),
          reason: input.reason,
        },
        adminResourceId: appKey,
      };
    });
  }

  async activateEmergency(appKey: AppExperienceKey, input: EmergencyActivation, ctx: AuditContext) {
    return this.mutate(appKey, ctx, input.expectedConfigVersion, async (tx, config, now) => {
      if (config.emergencyMode !== AppExperienceEmergencyMode.NONE) throw new AppError(409, "emergency_already_active");
      const next: EmergencyState = {
        emergencyMode: input.mode,
        emergencyReason: input.reason,
        emergencyBlockNewWork: input.blockNewWork,
        emergencySetBy: ctx.actorUserId,
        emergencySetAt: Math.floor(now / 1000) * 1000,
      };
      await tx.updateConfig(appKey, next, ctx.actorUserId);
      const version = config.configVersion + 1;
      return {
        data: configView({ ...config, ...next, configVersion: version, updatedBy: ctx.actorUserId }),
        audit: {
          entityType: AuditEntityType.APP_CONFIG,
          entityId: appKey,
          action: AuditAction.EMERGENCY_ACTIVATE,
          before: emergencySummary(config, config.configVersion),
          after: emergencySummary(next, version),
          reason: input.reason,
        },
        adminResourceId: appKey,
      };
    });
  }

  async deactivateEmergency(appKey: AppExperienceKey, input: { reason: string; expectedConfigVersion: number }, ctx: AuditContext) {
    return this.mutate(appKey, ctx, input.expectedConfigVersion, async (tx, config) => {
      if (config.emergencyMode === AppExperienceEmergencyMode.NONE) throw new AppError(409, "emergency_not_active");
      const next: EmergencyState = {
        emergencyMode: AppExperienceEmergencyMode.NONE,
        emergencyReason: null,
        emergencyBlockNewWork: true,
        emergencySetBy: null,
        emergencySetAt: null,
      };
      await tx.updateConfig(appKey, next, ctx.actorUserId);
      const version = config.configVersion + 1;
      return {
        data: configView({ ...config, ...next, configVersion: version, updatedBy: ctx.actorUserId }),
        audit: {
          entityType: AuditEntityType.APP_CONFIG,
          entityId: appKey,
          action: AuditAction.EMERGENCY_DEACTIVATE,
          // The activation's reason is kept with the record of its end
          before: { ...emergencySummary(config, config.configVersion), emergencyReason: config.emergencyReason },
          after: emergencySummary(next, version),
          reason: input.reason,
        },
        adminResourceId: appKey,
      };
    });
  }

  async createRule(appKey: AppExperienceKey, input: RuleCreateInput, ctx: AuditContext) {
    return this.mutate(appKey, ctx, input.expectedConfigVersion, async (tx, config, now) => {
      if (input.status === AppExperienceRuleStatus.SCHEDULED) await this.checkSchedulable(tx, appKey, input.fields, now);
      const id = randomUUID();
      await tx.insertRule({ ...input.fields, id, appKey, status: input.status, createdBy: ctx.actorUserId });
      await tx.updateConfig(appKey, {}, ctx.actorUserId);
      const version = config.configVersion + 1;
      const rule: AdminRule = {
        ...input.fields,
        id,
        appKey,
        status: input.status,
        createdBy: ctx.actorUserId,
        updatedBy: ctx.actorUserId,
        createdAt: now,
        updatedAt: now,
      };
      return {
        data: ruleView(rule),
        audit: {
          entityType: AuditEntityType.RULE,
          entityId: id,
          action: AuditAction.RULE_CREATE,
          before: null,
          after: ruleSummary(appKey, input.status, input.fields, version),
          reason: input.reason,
        },
        adminResourceId: id,
      };
    });
  }

  async updateRule(appKey: AppExperienceKey, ruleId: string, parse: (current: AdminRule) => RuleUpdateInput, ctx: AuditContext, expected: number) {
    return this.mutate(appKey, ctx, expected, async (tx, config, now) => {
      const current = await this.lockRule(tx, appKey, ruleId);
      checkTransition(current, "update", now);
      const input = parse(current);
      const merged: RuleFields = { ...pickRuleFields(current), ...input.change };
      checkRule(merged);
      if (current.status === AppExperienceRuleStatus.SCHEDULED) {
        // Still scheduled after the edit: the window must still be ahead
        if (merged.endsAt !== null && merged.endsAt <= now) throw new AppError(400, "rule_window_ended");
      }
      const change = Object.fromEntries(
        RULE_FIELDS.filter((k) => merged[k] !== current[k]).map((k) => [k, merged[k]]),
      ) as Partial<RuleFields>;
      if (Object.keys(change).length === 0) throw new AppError(400, "no_changes");
      await tx.updateRule(appKey, ruleId, change, ctx.actorUserId);
      await tx.updateConfig(appKey, {}, ctx.actorUserId);
      const version = config.configVersion + 1;
      return {
        data: ruleView({ ...current, ...merged, updatedBy: ctx.actorUserId, updatedAt: now }),
        audit: {
          entityType: AuditEntityType.RULE,
          entityId: ruleId,
          action: AuditAction.RULE_UPDATE,
          before: ruleSummary(appKey, current.status, pickRuleFields(current), config.configVersion),
          after: ruleSummary(appKey, current.status, merged, version),
          reason: input.reason,
        },
        adminResourceId: ruleId,
      };
    });
  }

  async scheduleRule(appKey: AppExperienceKey, ruleId: string, input: { reason: string | null; expectedConfigVersion: number }, ctx: AuditContext) {
    return this.setStatus(appKey, ruleId, "schedule", AppExperienceRuleStatus.SCHEDULED, AuditAction.RULE_SCHEDULE, input, ctx);
  }

  async cancelRule(appKey: AppExperienceKey, ruleId: string, input: { reason: string | null; expectedConfigVersion: number }, ctx: AuditContext) {
    return this.setStatus(appKey, ruleId, "cancel", AppExperienceRuleStatus.CANCELLED, AuditAction.RULE_CANCEL, input, ctx);
  }

  // -------------------------------------------------------------------------

  private async setStatus(
    appKey: AppExperienceKey,
    ruleId: string,
    op: "schedule" | "cancel",
    status: AppExperienceRuleStatus,
    action: AuditAction,
    input: { reason: string | null; expectedConfigVersion: number },
    ctx: AuditContext,
  ) {
    return this.mutate(appKey, ctx, input.expectedConfigVersion, async (tx, config, now) => {
      const current = await this.lockRule(tx, appKey, ruleId);
      checkTransition(current, op, now);
      if (op === "schedule") await this.checkSchedulable(tx, appKey, current, now);
      await tx.updateRule(appKey, ruleId, { status }, ctx.actorUserId);
      await tx.updateConfig(appKey, {}, ctx.actorUserId);
      const version = config.configVersion + 1;
      const fields = pickRuleFields(current);
      return {
        data: ruleView({ ...current, status, updatedBy: ctx.actorUserId, updatedAt: now }),
        audit: {
          entityType: AuditEntityType.RULE,
          entityId: ruleId,
          action,
          before: ruleSummary(appKey, current.status, fields, config.configVersion),
          after: ruleSummary(appKey, status, fields, version),
          reason: input.reason,
        },
        adminResourceId: ruleId,
      };
    });
  }

  /** A rule may become SCHEDULED only if its window is still ahead and the app has room. */
  private async checkSchedulable(tx: AppExperienceAdminTx, appKey: AppExperienceKey, r: { endsAt: number | null }, now: number) {
    if (r.endsAt !== null && r.endsAt <= now) throw new AppError(400, "rule_window_ended");
    if ((await tx.countLiveScheduled(appKey, now)) >= LIMITS.maxLiveRules) throw new AppError(409, "too_many_scheduled_rules");
  }

  private async lockRule(tx: AppExperienceAdminTx, appKey: AppExperienceKey, ruleId: string): Promise<AdminRule> {
    const rule = await tx.lockRule(appKey, ruleId);
    if (!rule) throw new AppError(404, "rule_not_found");
    return rule;
  }

  private async requireConfig(appKey: AppExperienceKey): Promise<AdminAppConfig> {
    const config = await this.deps.repo.findConfig(appKey);
    if (!config) {
      Logger.error(`[marketing] app_experience_configs has no row for ${appKey}; run the marketing seed`);
      throw new AppConfigUnavailableError();
    }
    return config;
  }

  private async requireRule(appKey: AppExperienceKey, ruleId: string): Promise<AdminRule> {
    const rule = await this.deps.repo.findRule(appKey, ruleId);
    if (!rule) throw new AppError(404, "rule_not_found");
    return rule;
  }

  private async mutate<T>(appKey: AppExperienceKey, ctx: AuditContext, expected: number, fn: Mutation<T>): Promise<MutationResult<T>> {
    const now = this.clock();
    const { data, version, events } = await this.deps.repo.transaction(async (tx) => {
      const config = await tx.lockConfig(appKey);
      if (!config) {
        Logger.error(`[marketing] app_experience_configs has no row for ${appKey}; run the marketing seed`);
        throw new AppConfigUnavailableError();
      }
      // Under the row lock: a retry of a write that already committed sees the bumped version
      if (expected !== config.configVersion) throw new AppError(409, "config_version_conflict");
      // P1-08.2: the new-work block state just before this write, from the inputs as they are now
      const blockBefore = await carryBlockState(tx, config, now);
      const out = await fn(tx, config, now);
      await tx.insertAudit({
        id: randomUUID(),
        actorUserId: ctx.actorUserId,
        actorRole: ctx.actorRole,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        correlationId: ctx.correlationId,
        ...out.audit,
      });
      const version = config.configVersion + 1;
      // P1-07: what this write makes effective, so the scheduler doesn't announce it again
      const after = await tx.readConfig(appKey);
      if (!after) throw new Error(`config ${appKey} vanished inside its own transaction`);
      await recordEffectiveState(tx, after, now, StateChangedBy.ADMIN, blockBefore);
      // Every committed admin write announces itself (as in P1-06): clients re-fetch, other
      // admin screens refresh. No reason or content in either event.
      const events = [
        appConfigChangedEvent(appKey, version, now, "ADMIN"),
        adminDataChangedEvent(appKey, out.adminResourceId, out.audit.action, ctx.actorUserId, now),
      ];
      await tx.enqueueEvents(events);
      return { data: out.data, version, events };
    });

    // Committed. From here nothing may fail the request.
    const cacheInvalidated = await this.invalidate(appKey, version);
    // After the invalidation: a client reacting to the event reads the new state
    void this.deps.dispatcher?.dispatch(events).catch(() => {});
    try {
      this.deps.onCommitted?.(appKey);
    } catch (err) {
      Logger.warn("[marketing] post-commit hook failed", { error: err instanceof Error ? err.message : String(err) });
    }
    return { data, configVersion: version, cacheInvalidated };
  }

  /**
   * Raises the app's version fence to the committed version and deletes its one Redis
   * snapshot (mem:appcfg:v1:{appKey}), in one atomic step. The snapshot holds the raw rows for
   * every platform/version variant (those are resolved per request), so this covers all of
   * them; no other app's keys are touched. After it, a public read that loaded older rows
   * can't store them any more (setVersioned refuses), however late it arrives.
   * One retry on failure, and one more attempt 1 s later (a short Redis blip). If all fail,
   * a snapshot written before the commit still expires by its own 30 s TTL.
   */
  private async invalidate(appKey: AppExperienceKey, version: number): Promise<boolean> {
    const { cache } = this.deps;
    if (!cache.enabled) return true; // nothing is cached
    const key = appConfigSnapshotKey(appKey);
    const run = () => cache.fenceAndDelete(key, version, SNAPSHOT_FENCE_TTL_SECONDS);
    let ok = await run();
    if (!ok) ok = await run();
    if (!ok) {
      Logger.warn(`[marketing] could not fence/delete the app config snapshot of ${appKey}; the public answer may lag`);
    }
    if (this.secondDelay > 0) {
      setTimeout(() => {
        run().catch(() => {});
      }, this.secondDelay).unref();
    }
    return ok;
  }
}
