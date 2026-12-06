// npm run db:reset:marketing [-- --confirm=marketing_db] [-- --force]
// DESTRUCTIVE: drops marketing_db and recreates it from schema.sql (empty, not seeded).
// Guarded by reset-guard.ts. Never called by service startup, docker compose or seeding.
import * as readline from "readline";
import * as mysql from "mysql2/promise";
import { loadDbScriptConfig } from "./db-config";
import { applySchema, assertSafeDbName, readSchemaStatements } from "./schema-tools";
import { evaluateResetGuard } from "./reset-guard";

const ask = (question: string): Promise<string> =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });

const resetDb = async (): Promise<number> => {
  const cfg = loadDbScriptConfig();
  const argv = process.argv.slice(2);

  console.log("[marketing db:reset] Target of this DESTRUCTIVE reset:");
  console.log(`  database: ${cfg.dbName}`);
  console.log(`  host:     ${cfg.dbHost}:${cfg.dbPort}`);
  console.log(`  user:     ${cfg.dbUser}`);
  console.log(`  NODE_ENV: ${process.env.NODE_ENV ?? "(unset)"}`);

  const decision = evaluateResetGuard({ nodeEnv: process.env.NODE_ENV, host: cfg.dbHost, dbName: cfg.dbName, argv });
  if (!decision.allowed) {
    console.error(`[marketing db:reset] REFUSED: ${decision.reason}`);
    return 2;
  }
  if (decision.force) console.warn("[marketing db:reset] --force given: the non-local host check is skipped.");

  if (!decision.confirmedByFlag) {
    if (!process.stdin.isTTY) {
      console.error(`[marketing db:reset] REFUSED: no confirmation. Run interactively, or pass --confirm=${cfg.dbName}.`);
      return 2;
    }
    const typed = await ask(`Type the database name (${cfg.dbName}) to DROP it and recreate it empty: `);
    if (typed !== cfg.dbName) {
      console.error("[marketing db:reset] Aborted: the name did not match. Nothing was changed.");
      return 1;
    }
  }

  const name = assertSafeDbName(cfg.dbName);
  // Read the schema before dropping anything: if it can't be loaded, nothing is destroyed
  const statements = readSchemaStatements();
  if (statements.length === 0) throw new Error("schema.sql has no statements; nothing was changed");
  const conn = await mysql.createConnection({ host: cfg.dbHost, port: cfg.dbPort, user: cfg.dbUser, password: cfg.dbPassword });
  try {
    await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
    console.log(`[marketing db:reset] Dropped ${name}.`);
    const count = await applySchema(conn, name, statements);
    console.log(`[marketing db:reset] Recreated ${name} (${count} schema statements). It is empty: run npm run db:seed:marketing.`);
  } finally {
    await conn.end();
  }
  return 0;
};

resetDb()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[marketing db:reset] Failed:", err?.message ?? err);
    process.exit(1);
  });
