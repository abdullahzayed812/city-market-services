import { createHash, randomUUID } from "crypto";
import { AppExperienceConfigInput, AppExperienceKey, AppExperienceRuleInput, EventType, resolveAppExperience } from "@city-market/shared";
import { AdminAppConfig } from "../../core/entities/app-experience-admin.entity";
import { EffectiveStateRecord, OutboxEvent, StateChangedBy } from "../../core/entities/app-experience-events.entity";
import { AppExperienceAdminTx } from "../../core/interfaces/app-experience-admin.repository";
import { toPublicAppConfig } from "../dto/public-app-config.dto";

// MEM P1-07: when has an app's effective configuration changed?
//
// The answer comes from the ONE shared resolver (resolveAppExperience, P1-01) and the public
// DTO (P1-05), evaluated for a client without platform/version (no version gating: force
// update depends only on the baseline, and every baseline change is an admin write that
// announces itself). The fingerprint covers what an app shows and enforces: the effective
// mode, source, rule, flags, end and content, and the active announcement. It leaves out the
// informational parts (upcoming list, nextTransitionAt), which change at every boundary even
// when nothing visible does; clients refresh those by polling.

export const FINGERPRINT_VERSION = "v1";

/**
 * How long the writer of an event has to publish it itself before any relay may take it
 * (the writer first deletes the app's cache snapshot, so a client that reacts to the event
 * reads the new state). Also bounds the extra delay when the writer's publish fails.
 */
export const EVENT_HANDOFF_MS = 3000;

/** ADMIN_DATA_CHANGED action of a scheduler-detected change (no admin actor). */
export const SCHEDULE_TRANSITION_ACTION = "SCHEDULE_TRANSITION";

export interface EvaluatedState {
  fingerprint: string;
  effectiveMode: string;
  effectiveRuleId: string | null;
  announcementRuleId: string | null;
  nextTransitionAt: number | null;
}

export const evaluateEffectiveState = (
  config: AppExperienceConfigInput,
  rules: readonly AppExperienceRuleInput[],
  nowMs: number,
): EvaluatedState => {
  const resolution = resolveAppExperience(config, rules, { now: nowMs });
  const view = toPublicAppConfig(resolution, { configVersion: 0, refreshIntervalSeconds: 0, maxStaleSeconds: 0 });
  const digest = createHash("sha256")
    .update(JSON.stringify({ effective: view.effective, announcement: view.announcement }))
    .digest("hex");
  return {
    fingerprint: `${FINGERPRINT_VERSION}:${digest}`,
    effectiveMode: view.effective.mode,
    effectiveRuleId: view.effective.ruleId,
    announcementRuleId: view.announcement?.ruleId ?? null,
    nextTransitionAt: resolution.nextTransitionAt === null ? null : Date.parse(resolution.nextTransitionAt),
  };
};

export interface RecordedState {
  state: EffectiveStateRecord;
  previous: EffectiveStateRecord | null;
  /** The fingerprint differs from the stored one (or nothing was stored). */
  changed: boolean;
}

/**
 * Evaluates the app's effective state inside `tx` (whose caller holds the app's config row
 * lock) and stores it. `config` must be the row as this transaction sees it. The stored row
 * is rewritten only when something in it changed.
 */
export const recordEffectiveState = async (
  tx: AppExperienceAdminTx,
  config: AdminAppConfig,
  nowMs: number,
  by: StateChangedBy,
): Promise<RecordedState> => {
  const rules = await tx.liveRules(config.appKey, nowMs);
  const evaluated = evaluateEffectiveState(config, rules, nowMs);
  const previous = await tx.getEffectiveState(config.appKey);
  const changed = !previous || previous.fingerprint !== evaluated.fingerprint;
  const state: EffectiveStateRecord = {
    appKey: config.appKey,
    ...evaluated,
    configVersion: config.configVersion,
    evaluatedAt: nowMs,
    changedAt: changed ? nowMs : previous!.changedAt,
    changedBy: changed ? by : previous!.changedBy,
  };
  const stale =
    changed ||
    previous!.configVersion !== state.configVersion ||
    previous!.nextTransitionAt !== state.nextTransitionAt ||
    previous!.effectiveRuleId !== state.effectiveRuleId ||
    previous!.announcementRuleId !== state.announcementRuleId;
  if (stale) await tx.saveEffectiveState(state);
  return { state, previous, changed };
};

const event = (type: OutboxEvent["type"], appKey: AppExperienceKey, payload: Record<string, unknown>, nowMs: number): OutboxEvent => ({
  eventId: randomUUID(),
  type,
  appKey,
  payload,
  createdAt: nowMs,
  availableAt: nowMs + EVENT_HANDOFF_MS,
});

/** What caused an APP_CONFIG_CHANGED. */
export type AppConfigChangeTrigger = "ADMIN" | "SCHEDULE";

/**
 * {appKey, configVersion, trigger}: P1-06's payload plus `trigger` (additive). Nothing else
 * (no reason, no content).
 *
 * configVersion is the app's PERSISTED config version when the event was created. An admin
 * write bumps it; a scheduled rule starting or ending does NOT (no row changes), so a
 * SCHEDULE event repeats the version of the previous event. It is informational: a client
 * must re-fetch on EVERY APP_CONFIG_CHANGED and never skip one because it has "seen" that
 * version. Duplicates are recognised by eventId, not by configVersion.
 */
export const appConfigChangedEvent = (appKey: AppExperienceKey, configVersion: number, nowMs: number, trigger: AppConfigChangeTrigger) =>
  event(EventType.APP_CONFIG_CHANGED, appKey, { appKey, configVersion, trigger }, nowMs);

/**
 * Payload keys unchanged since P1-06. actorUserId is null when the scheduler (not an admin)
 * found the change: no admin actor is ever invented.
 */
export const adminDataChangedEvent = (
  appKey: AppExperienceKey,
  resourceId: string,
  action: string,
  actorUserId: string | null,
  nowMs: number,
) => event(EventType.ADMIN_DATA_CHANGED, appKey, { resource: "app-experience", resourceId, action, appKey, actorUserId }, nowMs);
