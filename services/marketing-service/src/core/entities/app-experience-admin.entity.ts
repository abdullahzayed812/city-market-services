import { AppExperienceEmergencyMode, AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus } from "@city-market/shared";

// Admin-side shapes of App Experience Control (MEM P1-06). Unlike the public read path,
// these carry admin-only data (emergency reason, who changed what). They are returned only
// by /admin/* routes and never reach the public snapshot or response.
// Instants are epoch milliseconds read with UNIX_TIMESTAMP(), independent of time zones.

/** One app's baseline + emergency state, as an admin sees it. */
export interface AdminAppConfig {
  appKey: AppExperienceKey;
  minVersionAndroid: string | null;
  minVersionIos: string | null;
  latestVersionAndroid: string | null;
  latestVersionIos: string | null;
  storeUrlAndroid: string | null;
  storeUrlIos: string | null;
  emergencyMode: AppExperienceEmergencyMode;
  emergencyReason: string | null;
  emergencyBlockNewWork: boolean;
  emergencySetBy: string | null;
  emergencySetAt: number | null;
  configVersion: number;
  updatedBy: string | null;
  updatedAt: number | null;
}

/** The baseline fields an APP_CONTROL admin may change. */
export interface AppBaseline {
  minVersionAndroid: string | null;
  minVersionIos: string | null;
  latestVersionAndroid: string | null;
  latestVersionIos: string | null;
  storeUrlAndroid: string | null;
  storeUrlIos: string | null;
}
export const BASELINE_FIELDS: readonly (keyof AppBaseline)[] = Object.freeze([
  "minVersionAndroid",
  "minVersionIos",
  "latestVersionAndroid",
  "latestVersionIos",
  "storeUrlAndroid",
  "storeUrlIos",
]);

export interface EmergencyState {
  emergencyMode: AppExperienceEmergencyMode;
  emergencyReason: string | null;
  emergencyBlockNewWork: boolean;
  emergencySetBy: string | null;
  emergencySetAt: number | null;
}

/** The editable content and window of a rule (everything an admin writes). */
export interface RuleFields {
  mode: AppExperienceRuleMode;
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  imageUrl: string | null;
  countdownTo: number | null;
  ctaLabelAr: string | null;
  ctaLabelEn: string | null;
  ctaUrl: string | null;
  startsAt: number;
  endsAt: number | null;
  priority: number;
  allowActiveWork: boolean;
  blockNewWork: boolean;
  dismissible: boolean;
}
export const RULE_FIELDS: readonly (keyof RuleFields)[] = Object.freeze([
  "mode",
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
]);

/** A full rule row as an admin sees it. */
export interface AdminRule extends RuleFields {
  id: string;
  appKey: AppExperienceKey;
  status: AppExperienceRuleStatus;
  createdBy: string;
  updatedBy: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export enum AuditEntityType {
  APP_CONFIG = "APP_EXPERIENCE_CONFIG",
  RULE = "APP_EXPERIENCE_RULE",
}

export enum AuditAction {
  CONFIG_UPDATE = "APP_CONFIG_UPDATE",
  EMERGENCY_ACTIVATE = "EMERGENCY_ACTIVATE",
  EMERGENCY_DEACTIVATE = "EMERGENCY_DEACTIVATE",
  RULE_CREATE = "RULE_CREATE",
  RULE_UPDATE = "RULE_UPDATE",
  RULE_SCHEDULE = "RULE_SCHEDULE",
  RULE_CANCEL = "RULE_CANCEL",
}

/** Request facts recorded with a change. Never tokens, cookies or bodies. */
export interface AuditContext {
  actorUserId: string;
  actorRole: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
}

export interface AuditEntry {
  id: string;
  actorUserId: string;
  actorRole: string;
  entityType: AuditEntityType;
  entityId: string;
  action: AuditAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
  /** Epoch ms (millisecond precision). Set by the database on insert. */
  createdAt?: number;
}
