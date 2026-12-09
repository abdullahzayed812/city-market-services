import { createHash, randomUUID } from "crypto";
import { AppExperienceConfigInput, AppExperienceKey, AppExperienceRuleInput, EventType, resolveAppExperience } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { AdminAppConfig } from "../../core/entities/app-experience-admin.entity";
import { EffectiveStateRecord, OutboxEvent, StateChangedBy } from "../../core/entities/app-experience-events.entity";
import { AppExperienceAdminTx } from "../../core/interfaces/app-experience-admin.repository";
import { toPublicAppConfig } from "../dto/public-app-config.dto";
import { advanceBlockState, BlockState, bootstrapBlockState, resolveForBackend, stepBlockState } from "./block-period";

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
  /** Versionless effective.blockNewWork (P1-08.2). */
  blockNewWork: boolean;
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
    blockNewWork: resolution.effective.blockNewWork,
  };
};

/**
 * P1-08.2: the app's block state at `nowMs` from the stored row, when the row may be trusted
 * as the history up to its evaluatedAt under `config` and `rules` (the live rules at
 * min(row.evaluatedAt, nowMs)). With no usable history (no row, a row from before block
 * tracking, or a config changed outside the admin API since the row was written) a block
 * already in effect has an UNKNOWN start (D-K).
 */
export const blockStateFromRecord = (
  previous: EffectiveStateRecord | null,
  config: AppExperienceConfigInput & { configVersion: number },
  rules: readonly AppExperienceRuleInput[],
  nowMs: number,
): BlockState => {
  if (previous && previous.blockNewWork !== null && previous.configVersion === config.configVersion) {
    const recorded: BlockState = { blockNewWork: previous.blockNewWork, blockStartedAt: previous.blockNewWork ? previous.blockStartedAt : null };
    return advanceBlockState(recorded, config, rules, previous.evaluatedAt, nowMs);
  }
  if (previous && previous.blockNewWork !== null) {
    Logger.warn("[marketing] block_tracking_history_unknown: config changed outside the admin API", {
      appKey: config.appKey,
      recordedConfigVersion: previous.configVersion,
      configVersion: config.configVersion,
    });
  }
  return bootstrapBlockState(resolveForBackend(config, rules, nowMs).effective.blockNewWork);
};

/**
 * P1-08.2, admin writes: the block state just BEFORE this write, from the inputs as they were
 * (call it under the config row lock, before changing anything). recordEffectiveState then
 * applies the write's own effect at the same instant.
 */
export const carryBlockState = async (tx: AppExperienceAdminTx, config: AdminAppConfig, nowMs: number): Promise<BlockState> => {
  const previous = await tx.getEffectiveState(config.appKey);
  const from = previous ? Math.min(previous.evaluatedAt, nowMs) : nowMs;
  const rules = await tx.liveRules(config.appKey, from);
  return blockStateFromRecord(previous, config, rules, nowMs);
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
  /** Admin writes: the block state just before the write (carryBlockState). */
  carried?: BlockState,
): Promise<RecordedState> => {
  const previous = await tx.getEffectiveState(config.appKey);
  let block: BlockState;
  let rules: AppExperienceRuleInput[];
  if (carried) {
    // The inputs changed at nowMs: the write's effect applies at that instant
    rules = await tx.liveRules(config.appKey, nowMs);
    block = stepBlockState(carried, resolveForBackend(config, rules, nowMs).effective.blockNewWork, nowMs);
  } else {
    // Scheduler: same inputs since the row was written; walk the rule edges in between
    rules = await tx.liveRules(config.appKey, previous ? Math.min(previous.evaluatedAt, nowMs) : nowMs);
    block = blockStateFromRecord(previous, config, rules, nowMs);
  }
  const evaluated = evaluateEffectiveState(config, rules, nowMs);
  const changed = !previous || previous.fingerprint !== evaluated.fingerprint;
  const { blockNewWork: _b, ...visible } = evaluated;
  const state: EffectiveStateRecord = {
    appKey: config.appKey,
    ...visible,
    configVersion: config.configVersion,
    evaluatedAt: nowMs,
    changedAt: changed ? nowMs : previous!.changedAt,
    changedBy: changed ? by : previous!.changedBy,
    blockNewWork: block.blockNewWork,
    blockStartedAt: block.blockStartedAt,
  };
  if (block.blockNewWork && block.blockStartedAt === null && (!previous || previous.blockStartedAt !== null || previous.blockNewWork !== true)) {
    Logger.warn("[marketing] block_start_unknown: new-work block in effect with no known start; freelance claims will be refused until it ends", {
      appKey: config.appKey,
    });
  }
  const stale =
    changed ||
    previous!.configVersion !== state.configVersion ||
    previous!.nextTransitionAt !== state.nextTransitionAt ||
    previous!.effectiveRuleId !== state.effectiveRuleId ||
    previous!.announcementRuleId !== state.announcementRuleId ||
    previous!.blockNewWork !== state.blockNewWork ||
    previous!.blockStartedAt !== state.blockStartedAt;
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
