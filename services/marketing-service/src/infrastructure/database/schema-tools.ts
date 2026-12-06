import * as fs from "fs";
import * as path from "path";
import type { Connection } from "mysql2/promise";
import { AppExperienceKey } from "@city-market/shared";

export const SCHEMA_PATH = path.join(__dirname, "schema.sql");

// Every gated app gets exactly one config row. Admin apps have none.
export const SEEDED_APP_KEYS: readonly AppExperienceKey[] = [
  AppExperienceKey.CUSTOMER,
  AppExperienceKey.MERCHANT,
  AppExperienceKey.DELIVERY_OFFICE,
  AppExperienceKey.COURIER,
  AppExperienceKey.FREE_COURIER,
];

// Only a plain identifier is ever interpolated into CREATE/DROP DATABASE
export const assertSafeDbName = (name: string): string => {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw new Error(`Refusing unsafe database name: ${JSON.stringify(name)}`);
  return name;
};

/**
 * schema.sql as individual statements. Same normalization as docker/mysql/init-schemas.sh:
 * every CREATE TABLE becomes CREATE TABLE IF NOT EXISTS, so applying it again is a no-op.
 */
export const readSchemaStatements = (schemaPath: string = SCHEMA_PATH): string[] =>
  fs
    .readFileSync(schemaPath, "utf8")
    .replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?/g, "CREATE TABLE IF NOT EXISTS ")
    .split(/;\s*$/m)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);

/** Creates the database if needed and applies the schema. Never drops or alters anything. */
export const applySchema = async (
  conn: Connection,
  dbName: string,
  statements: readonly string[] = readSchemaStatements(),
): Promise<number> => {
  const name = assertSafeDbName(dbName);
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4`);
  await conn.query(`USE \`${name}\``);
  for (const stmt of statements) await conn.query(stmt);
  return statements.length;
};

/**
 * Inserts the NORMAL baseline row for each app that has none. Existing rows (and any admin
 * edits in them) are never touched, so this is safe on a database that is already in use.
 * Returns how many rows were inserted.
 */
export const seedAppConfigs = async (conn: Connection): Promise<number> => {
  let inserted = 0;
  for (const appKey of SEEDED_APP_KEYS) {
    // Not INSERT IGNORE: that would also hide unrelated errors
    const [result] = await conn.query(
      `INSERT INTO app_experience_configs (app_key, emergency_mode, emergency_block_new_work, config_version)
       SELECT ?, 'NONE', TRUE, 1 FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM app_experience_configs WHERE app_key = ?)`,
      [appKey, appKey],
    );
    inserted += (result as { affectedRows: number }).affectedRows;
  }
  return inserted;
};
