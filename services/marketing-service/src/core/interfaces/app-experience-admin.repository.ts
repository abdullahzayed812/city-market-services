import { AppExperienceKey, AppExperienceRuleStatus } from "@city-market/shared";
import {
  AdminAppConfig,
  AdminRule,
  AppBaseline,
  AuditEntityType,
  AuditEntry,
  EmergencyState,
  RuleFields,
} from "../entities/app-experience-admin.entity";
import { AppExperienceRule } from "../entities/app-experience-rule.entity";
import { EffectiveStateRecord, OutboxEvent } from "../entities/app-experience-events.entity";

/**
 * The write side of App Experience Control, inside one database transaction. Every
 * mutation of an app starts with lockConfig(appKey), which locks that app's config row
 * (SELECT … FOR UPDATE): all changes to one app (baseline, emergency, rules) are
 * serialized on it, and changes to different apps never wait for each other.
 */
export interface AppExperienceAdminTx {
  lockConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null>;
  /** Locks one rule of this app. */
  lockRule(appKey: AppExperienceKey, ruleId: string): Promise<AdminRule | null>;
  /** Baseline and/or emergency columns; always bumps config_version and sets updated_by. */
  updateConfig(appKey: AppExperienceKey, change: Partial<AppBaseline & EmergencyState>, actorUserId: string): Promise<void>;
  insertRule(rule: RuleFields & { id: string; appKey: AppExperienceKey; status: AppExperienceRuleStatus; createdBy: string }): Promise<void>;
  updateRule(appKey: AppExperienceKey, ruleId: string, change: Partial<RuleFields> & { status?: AppExperienceRuleStatus }, actorUserId: string): Promise<void>;
  insertAudit(entry: AuditEntry): Promise<void>;
  /** SCHEDULED rules of this app that have not ended at nowMs (what the public read path loads). */
  countLiveScheduled(appKey: AppExperienceKey, nowMs: number): Promise<number>;

  // --- MEM P1-07: effective state and event outbox (same transaction as the change) ---

  /**
   * Like lockConfig, but never waits: "locked" when another transaction holds the row
   * (FOR UPDATE SKIP LOCKED). The scheduler uses it so it never queues behind an admin write
   * or another replica's reconciliation.
   */
  tryLockConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | "locked" | null>;
  /** The config row as this transaction sees it, its own changes included (no new lock). */
  readConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null>;
  /** The public read path's live rules (SCHEDULED, not ended at nowMs), read in this transaction. */
  liveRules(appKey: AppExperienceKey, nowMs: number): Promise<AppExperienceRule[]>;
  getEffectiveState(appKey: AppExperienceKey): Promise<EffectiveStateRecord | null>;
  saveEffectiveState(state: EffectiveStateRecord): Promise<void>;
  /** Inserts the events into the outbox; they are published only if this transaction commits. */
  enqueueEvents(events: readonly OutboxEvent[]): Promise<void>;
}

export interface RuleListFilter {
  status?: AppExperienceRuleStatus;
  limit: number;
  offset: number;
}

export interface IAppExperienceAdminRepository {
  /**
   * Runs fn in one transaction: commit when it resolves, roll back everything when it
   * throws (the audit insert included). Lock waits and deadlocks become 409
   * concurrent_modification.
   */
  transaction<T>(fn: (tx: AppExperienceAdminTx) => Promise<T>): Promise<T>;
  listConfigs(): Promise<AdminAppConfig[]>;
  findConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null>;
  /** Newest start first; every status (history included). */
  listRules(appKey: AppExperienceKey, filter: RuleListFilter): Promise<{ rules: AdminRule[]; total: number }>;
  findRule(appKey: AppExperienceKey, ruleId: string): Promise<AdminRule | null>;
  /** Newest first. */
  listAudit(entityType: AuditEntityType, entityId: string, limit: number): Promise<AuditEntry[]>;
  /**
   * App-wide history (admin read-only view): the app's config entries and the entries of every
   * rule of that app, newest first. Built from the existing audit rows only.
   */
  listAppHistory(appKey: AppExperienceKey, limit: number): Promise<AuditEntry[]>;
}
