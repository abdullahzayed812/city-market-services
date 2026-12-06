import { AppExperienceKey } from "@city-market/shared";
import { AppExperienceConfig } from "../entities/app-experience-config.entity";

export interface IAppExperienceConfigRepository {
  findAll(): Promise<AppExperienceConfig[]>;
  findByKey(appKey: AppExperienceKey): Promise<AppExperienceConfig | null>;
}
