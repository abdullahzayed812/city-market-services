// npm run db:seed:marketing, and the db-seed container on every start. Inserts the NORMAL
// baseline config for each of the five gated apps when it is missing. Existing rows are
// never modified, so this is safe on a database that is already in use. Never resets.
import * as mysql from "mysql2/promise";
import { loadDbScriptConfig } from "./db-config";
import { assertSafeDbName, seedAppConfigs, SEEDED_APP_KEYS } from "./schema-tools";

const seedDb = async () => {
  const cfg = loadDbScriptConfig();
  const conn = await mysql.createConnection({
    host: cfg.dbHost,
    port: cfg.dbPort,
    user: cfg.dbUser,
    password: cfg.dbPassword,
    database: assertSafeDbName(cfg.dbName),
  });
  try {
    const inserted = await seedAppConfigs(conn);
    console.log(
      `[marketing db:seed] ${inserted} app config(s) inserted, ${SEEDED_APP_KEYS.length - inserted} already present (left unchanged).`,
    );
  } finally {
    await conn.end();
  }
};

seedDb()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[marketing db:seed] Failed:", err?.message ?? err);
    process.exit(1);
  });
