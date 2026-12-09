import { AppExperienceKey } from "@city-market/shared";
import { AdminAppConfig } from "../entities/app-experience-admin.entity";
import { AppExperienceRule } from "../entities/app-experience-rule.entity";
import { EffectiveStateRecord } from "../entities/app-experience-events.entity";

/** What the internal availability answer is computed from, read as ONE consistent snapshot. */
export interface AppAvailabilityInputs {
  config: AdminAppConfig;
  /** The app's P1-07 effective-state row (block tracking), or null when none was recorded yet. */
  state: EffectiveStateRecord | null;
  /** SCHEDULED rules not ended at min(state.evaluatedAt, nowMs) (nowMs when there is no row). */
  rules: AppExperienceRule[];
}

export interface IAppAvailabilityRepository {
  /** null when the app has no config row (seed missing). Takes no locks. */
  read(appKey: AppExperienceKey, nowMs: number): Promise<AppAvailabilityInputs | null>;
}
