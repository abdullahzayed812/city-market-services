import { AppExperienceBlockingMode, AppExperienceKey, AppExperienceModeSource } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { IAppAvailabilityRepository } from "../../core/interfaces/app-availability.repository";
import { nextAvailabilityTransition, resolveForBackend } from "./block-period";
import { blockStateFromRecord } from "./app-experience-state";
import { AppConfigUnavailableError } from "./public-app-config.service";

/**
 * GET /internal/app-availability/:appKey (MEM P1-08.2). Field by field, never a row: no
 * content, reason, actor or version data. Instants are ISO-8601 UTC.
 */
export interface AppAvailability {
  appKey: AppExperienceKey;
  /** Versionless effective.blockNewWork: new orders / freelance claims are refused while true. */
  blockNewWork: boolean;
  /** Versionless effective mode (never FORCE_UPDATE: that needs a client version). */
  mode: AppExperienceBlockingMode;
  source: AppExperienceModeSource;
  /** The winning rule when source is RULE, else null. */
  ruleId: string | null;
  /** The instant this answer was computed for. */
  evaluatedAt: string;
  /**
   * Next instant at which this answer changes by schedule (a rule start/end that changes
   * blockNewWork, mode, source or rule), or null when none is scheduled. Not a cache deadline.
   */
  nextTransitionAt: string | null;
  /**
   * Start of the current continuous new-work block, kept across source changes. null when
   * blockNewWork is false; ALSO null while blocked since an unknown instant (D-K: callers
   * must then refuse freelance claims).
   */
  blockStartedAt: string | null;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export class AppAvailabilityService {
  private readonly clock: () => number;

  constructor(private readonly deps: { repo: IAppAvailabilityRepository; clock?: () => number }) {
    this.clock = deps.clock ?? Date.now;
  }

  async get(appKey: AppExperienceKey): Promise<AppAvailability> {
    const now = this.clock();
    let inputs;
    try {
      inputs = await this.deps.repo.read(appKey, now);
    } catch (err) {
      Logger.warn(`[marketing] app availability read failed for ${appKey}`, { error: err instanceof Error ? err.message : String(err) });
      throw new AppConfigUnavailableError();
    }
    if (!inputs) {
      Logger.error(`[marketing] app_experience_configs has no row for ${appKey}; run the marketing seed`);
      throw new AppConfigUnavailableError();
    }
    const { config, state, rules } = inputs;
    // Computed live from the raw rows, never from the (possibly lagging) stored row
    const resolution = resolveForBackend(config, rules, now);
    const block = blockStateFromRecord(state, config, rules, now);
    const e = resolution.effective;
    if (block.blockNewWork !== e.blockNewWork) {
      // Both evaluate the same resolver at the same instant: this would be a bug
      throw new Error(`app availability of ${appKey}: block state disagrees with the resolver`);
    }
    if (e.blockNewWork && block.blockStartedAt === null) {
      Logger.warn("[marketing] app_availability_block_start_unknown", { appKey });
    }
    return {
      appKey,
      blockNewWork: e.blockNewWork,
      mode: e.mode,
      source: e.source,
      ruleId: e.ruleId,
      evaluatedAt: iso(now)!,
      nextTransitionAt: iso(nextAvailabilityTransition(config, rules, now, resolution)),
      blockStartedAt: e.blockNewWork ? iso(block.blockStartedAt) : null,
    };
  }
}
