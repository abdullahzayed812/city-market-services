import {
  AppExperienceConfigInput,
  AppExperienceKey,
  AppExperienceResolution,
  AppExperienceRuleInput,
  nextTransitionAt,
  resolveAppExperience,
} from "@city-market/shared";

// MEM P1-08.2: the start of the current continuous new-work block (decision D-D).
//
// blockNewWork(t) is the shared resolver's effective.blockNewWork for a client without
// platform/version (no version gating, so a force update never hides a block). Between two
// admin writes the inputs (config row + rules) are fixed, and blockNewWork can only change
// at a rule start or end. Every admin write records the block state in its own transaction
// (app-experience-state.ts), so the stored state plus the CURRENT inputs describe the whole
// history since the state was evaluated. Advancing it means walking the rule edges in
// between, in order: the exact instant a block began is the edge (or the admin write) where
// blockNewWork went false → true, however late the scheduler or this request runs.
//
// A continuous block keeps its start across any change of source, mode or rule
// (MAINTENANCE → EMERGENCY, one rule handing over to another). Only an instant where
// blockNewWork is false ends it.
//
// blockStartedAt === null while blockNewWork is true means UNKNOWN (D-K): the block was
// already in effect when tracking began (first record of an app, or a change made outside
// the admin API). It stays unknown until the block genuinely ends. Never replaced by a guess.

export interface BlockState {
  blockNewWork: boolean;
  /** Epoch ms. null when not blocked, or when blocked since an unknown instant. */
  blockStartedAt: number | null;
}

export const UNBLOCKED: BlockState = { blockNewWork: false, blockStartedAt: null };

/** Versionless, platformless resolution: what the backend enforces. */
export const resolveForBackend = (
  config: AppExperienceConfigInput,
  rules: readonly AppExperienceRuleInput[],
  atMs: number,
): AppExperienceResolution => resolveAppExperience(config, rules, { now: atMs });

/** The block state just after an instant where blockNewWork is `blocked`, given the state just before. */
export const stepBlockState = (prev: BlockState, blocked: boolean, atMs: number): BlockState => {
  if (!blocked) return UNBLOCKED;
  if (prev.blockNewWork) return prev; // continuous: keep the start (or keep it unknown)
  return { blockNewWork: true, blockStartedAt: atMs };
};

/** A first observation with no history: a block already in effect has an unknown start. */
export const bootstrapBlockState = (blocked: boolean): BlockState => (blocked ? { blockNewWork: true, blockStartedAt: null } : UNBLOCKED);

/**
 * Advances `prev` (the state at `fromMs`) to `toMs` under fixed inputs, visiting every rule
 * edge in (fromMs, toMs] in order. Rule edges come from the shared resolver's own
 * nextTransitionAt, so eligibility (status, app, valid window) is exactly the resolver's.
 * `rules` must hold every rule that could be active anywhere in (fromMs, toMs]: the live
 * rules at fromMs. When toMs <= fromMs (another replica's clock ahead), only toMs is evaluated.
 */
export const advanceBlockState = (
  prev: BlockState,
  config: AppExperienceConfigInput,
  rules: readonly AppExperienceRuleInput[],
  fromMs: number,
  toMs: number,
): BlockState => {
  let state = prev;
  if (toMs > fromMs) {
    let edge = nextTransitionAt(rules, fromMs, config.appKey as AppExperienceKey);
    // At most two edges per rule, so this ends
    while (edge !== null) {
      const t = Date.parse(edge);
      if (t > toMs) break;
      state = stepBlockState(state, resolveForBackend(config, rules, t).effective.blockNewWork, t);
      edge = nextTransitionAt(rules, t, config.appKey as AppExperienceKey);
    }
  }
  return stepBlockState(state, resolveForBackend(config, rules, toMs).effective.blockNewWork, toMs);
};

/** The part of a resolution that the availability answer exposes. */
const availabilityKey = (r: AppExperienceResolution) =>
  `${r.effective.blockNewWork}|${r.effective.mode}|${r.effective.source}|${r.effective.ruleId ?? ""}`;

/**
 * The next instant after `nowMs` at which the availability answer (blockNewWork, mode,
 * source, ruleId) actually changes under the current inputs, or null when no scheduled
 * change is ahead (an emergency has no scheduled end). Rule edges that change nothing here
 * (an announcement, a lower-priority rule under the winner) are skipped. An admin write can
 * change the answer at any time: callers bound that with their own short cache.
 */
export const nextAvailabilityTransition = (
  config: AppExperienceConfigInput,
  rules: readonly AppExperienceRuleInput[],
  nowMs: number,
  current: AppExperienceResolution = resolveForBackend(config, rules, nowMs),
): number | null => {
  const key = availabilityKey(current);
  let edge = nextTransitionAt(rules, nowMs, config.appKey as AppExperienceKey);
  while (edge !== null) {
    const t = Date.parse(edge);
    if (availabilityKey(resolveForBackend(config, rules, t)) !== key) return t;
    edge = nextTransitionAt(rules, t, config.appKey as AppExperienceKey);
  }
  return null;
};
