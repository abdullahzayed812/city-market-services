import { AppExperienceEmergencyMode, AppExperienceKey } from "@city-market/shared";

// One app's baseline row (app_experience_configs). Shaped to be passed straight to the shared
// resolveAppExperience() as its config argument.
export interface AppExperienceConfig {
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
  emergencySetAt: Date | null;
  configVersion: number;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}
