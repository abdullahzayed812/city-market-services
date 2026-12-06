// npm run db:init:marketing. Creates marketing_db if it is missing and applies schema.sql.
// Non-destructive and safe to repeat: it never drops, truncates or alters existing data.
import * as mysql from "mysql2/promise";
import { loadDbScriptConfig } from "./db-config";
import { applySchema } from "./schema-tools";

const initDb = async () => {
  const cfg = loadDbScriptConfig();
  console.log(`[marketing db:init] Target: ${cfg.dbName} on ${cfg.dbHost}:${cfg.dbPort} (user ${cfg.dbUser})`);
  // No default database: marketing_db may not exist yet
  const conn = await mysql.createConnection({ host: cfg.dbHost, port: cfg.dbPort, user: cfg.dbUser, password: cfg.dbPassword });
  try {
    const count = await applySchema(conn, cfg.dbName);
    console.log(`[marketing db:init] Applied ${count} schema statements (existing tables and rows untouched).`);
  } finally {
    await conn.end();
  }
};

initDb()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[marketing db:init] Failed:", err?.message ?? err);
    process.exit(1);
  });
