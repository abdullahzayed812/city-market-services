import { RowDataPacket } from "mysql2/promise";
import { AppExperienceKey } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
import { AppAvailabilityInputs, IAppAvailabilityRepository } from "../../core/interfaces/app-availability.repository";
import { CONFIG_COLUMNS, STATE_COLUMNS, toConfig, toState } from "./app-experience-admin.repository";
import { LIVE_RULES_SQL, liveRulesParams, toLiveRule } from "./app-experience-rule.repository";

// MEM P1-08.2: inputs of GET /internal/app-availability/:appKey. The effective-state row,
// the config row and the rules are read in one REPEATABLE READ, read-only transaction with a
// consistent snapshot, so an admin write committing between the reads can never pair a row
// written before it with inputs written after it. Plain SELECTs: no locks, never waits on an
// admin write or the scheduler.
export class AppAvailabilityRepository implements IAppAvailabilityRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async read(appKey: AppExperienceKey, nowMs: number): Promise<AppAvailabilityInputs | null> {
    const conn = await this.db.getPool().getConnection();
    let open = false;
    try {
      await conn.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      await conn.query(`START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`);
      open = true;
      const [cfg] = await conn.query<RowDataPacket[]>(`SELECT ${CONFIG_COLUMNS} FROM app_experience_configs WHERE app_key = ?`, [appKey]);
      if (!cfg[0]) return null;
      const [st] = await conn.query<RowDataPacket[]>(`SELECT ${STATE_COLUMNS} FROM app_experience_effective_state WHERE app_key = ?`, [appKey]);
      const state = st[0] ? toState(st[0]) : null;
      const from = state ? Math.min(state.evaluatedAt, nowMs) : nowMs;
      const [rules] = await conn.query<RowDataPacket[]>(LIVE_RULES_SQL, liveRulesParams(appKey, from));
      return { config: toConfig(cfg[0]), state, rules: rules.map(toLiveRule) };
    } finally {
      if (open) await conn.query(`COMMIT`).catch(() => {});
      conn.release();
    }
  }
}
