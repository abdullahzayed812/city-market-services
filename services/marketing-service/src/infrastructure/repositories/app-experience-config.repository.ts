import { RowDataPacket } from "mysql2/promise";
import { AppExperienceEmergencyMode, AppExperienceKey } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
import { AppExperienceConfig } from "../../core/entities/app-experience-config.entity";
import { IAppExperienceConfigRepository } from "../../core/interfaces/app-experience-config.repository";

const COLUMNS = `app_key, min_version_android, min_version_ios, latest_version_android, latest_version_ios,
  store_url_android, store_url_ios, emergency_mode, emergency_reason, emergency_block_new_work,
  emergency_set_by, emergency_set_at, config_version, updated_by, created_at, updated_at`;

const toEntity = (r: RowDataPacket): AppExperienceConfig => ({
  appKey: r.app_key as AppExperienceKey,
  minVersionAndroid: r.min_version_android ?? null,
  minVersionIos: r.min_version_ios ?? null,
  latestVersionAndroid: r.latest_version_android ?? null,
  latestVersionIos: r.latest_version_ios ?? null,
  storeUrlAndroid: r.store_url_android ?? null,
  storeUrlIos: r.store_url_ios ?? null,
  emergencyMode: r.emergency_mode as AppExperienceEmergencyMode,
  emergencyReason: r.emergency_reason ?? null,
  emergencyBlockNewWork: Boolean(r.emergency_block_new_work),
  emergencySetBy: r.emergency_set_by ?? null,
  emergencySetAt: r.emergency_set_at ?? null,
  configVersion: Number(r.config_version),
  updatedBy: r.updated_by ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// Read side only for now. Writes (baseline, emergency, rules) arrive with the admin API.
export class AppExperienceConfigRepository implements IAppExperienceConfigRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async findAll(): Promise<AppExperienceConfig[]> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(`SELECT ${COLUMNS} FROM app_experience_configs ORDER BY app_key`);
    return rows.map(toEntity);
  }

  async findByKey(appKey: AppExperienceKey): Promise<AppExperienceConfig | null> {
    const [rows] = await this.db
      .getPool()
      .query<RowDataPacket[]>(`SELECT ${COLUMNS} FROM app_experience_configs WHERE app_key = ?`, [appKey]);
    return rows[0] ? toEntity(rows[0]) : null;
  }
}
