import { ConfigLoader } from "@city-market/shared/node";

// Database settings only, for the db:init / db:seed / db:reset scripts. They don't load the
// full service config, so seeding doesn't need JWT or client secrets.
export interface DbScriptConfig {
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
}

export const loadDbScriptConfig = (): DbScriptConfig =>
  ConfigLoader.load<DbScriptConfig>({
    dbHost: { env: "DB_HOST", default: "localhost" },
    dbPort: { env: "DB_PORT", default: 3306 },
    dbUser: { env: "DB_USER", required: true },
    dbPassword: { env: "DB_PASSWORD", required: true, sensitive: true },
    dbName: { env: "DB_NAME", default: "marketing_db" },
  });
