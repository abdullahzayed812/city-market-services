import { IDatabase } from "@city-market/shared/node";
import { DependencyProbe } from "../core/interfaces/health";
import { ICache } from "../core/interfaces/cache";

// marketing_db is required: without it the service can't answer correctly
export const databaseProbe = (db: Pick<IDatabase, "getPool">): DependencyProbe => ({
  name: "database",
  required: true,
  enabled: true,
  check: async () => {
    await db.getPool().query("SELECT 1");
  },
});

// Redis is optional: reads fall back to the database while it is down
export const redisProbe = (cache: ICache): DependencyProbe => ({
  name: "redis",
  required: false,
  enabled: cache.enabled,
  check: () => cache.ping(),
});
