import { AppExperienceKey } from "@city-market/shared";
import { AppExperienceRule } from "../entities/app-experience-rule.entity";

export interface IAppExperienceRuleRepository {
  /**
   * SCHEDULED rules of one app that have not ended at `nowMs` (active now or starting later),
   * earliest start first. DRAFT, CANCELLED and ended rules are never returned.
   */
  findLiveByAppKey(appKey: AppExperienceKey, nowMs: number): Promise<AppExperienceRule[]>;
}
