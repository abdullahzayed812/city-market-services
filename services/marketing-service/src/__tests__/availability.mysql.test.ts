import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import * as mysql from "mysql2/promise";
import { AppExperienceKey } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { applySchema, readSchemaStatements, seedAppConfigs } from "../infrastructure/database/schema-tools";
import { AppExperienceAdminRepository } from "../infrastructure/repositories/app-experience-admin.repository";
import { AppAvailabilityRepository } from "../infrastructure/repositories/app-availability.repository";
import { AppAvailabilityService } from "../application/services/app-availability.service";
import { recordEffectiveState } from "../application/services/app-experience-state";
import { StateChangedBy } from "../core/entities/app-experience-events.entity";

// MEM P1-08.2 on real MySQL: the two block-tracking columns of app_experience_effective_state
// (round trip, CHECK constraint), the availability read's consistent snapshot, and the
// documented additive ALTER for an installation whose table predates the columns (existing
// rows preserved, NULL = "not tracked yet"). Throwaway database marketing_it_*_avl, dropped
// afterwards. Run with MARKETING_TEST_DB_HOST (/ _PORT / _USER / _PASSWORD); skipped otherwise.
const host = process.env.MARKETING_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
  user: process.env.MARKETING_TEST_DB_USER ?? "root",
  password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
};
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const dbName = `marketing_it_${suffix}_avl`;
const oldDbName = `marketing_it_${suffix}_old`;
const MIN = 60_000;
const BASE = Math.floor(Date.now() / 1000) * 1000;

/** The forward-only, additive change for an existing installation (docs/mem-p1-08-backend-enforcement.md §3.6). */
export const ADD_BLOCK_TRACKING_SQL = `ALTER TABLE app_experience_effective_state
  ADD COLUMN block_new_work BOOLEAN NULL DEFAULT NULL,
  ADD COLUMN block_started_at_ms BIGINT NULL DEFAULT NULL,
  ADD CONSTRAINT chk_app_state_block_start CHECK (block_started_at_ms IS NULL OR block_new_work = TRUE)`;

describe("P1-08.2 block tracking on MySQL", { skip: !host && "set MARKETING_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  let db: Database;

  before(async () => {
    conn = await mysql.createConnection(dbConfig);
    await applySchema(conn, dbName);
    await seedAppConfigs(conn);
    db = new Database({ ...dbConfig, database: dbName });
  });

  after(async () => {
    await db?.close().catch(() => {});
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.query(`DROP DATABASE IF EXISTS \`${oldDbName}\``);
    await conn.end();
  });

  test("columns: types and nullability", async () => {
    const [cols] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'app_experience_effective_state' AND COLUMN_NAME LIKE 'block_%' ORDER BY COLUMN_NAME`,
      [dbName],
    );
    assert.deepEqual(
      cols.map((c) => [c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT]),
      [
        ["block_new_work", "tinyint(1)", "YES", null],
        ["block_started_at_ms", "bigint", "YES", null],
      ],
    );
  });

  test("CHECK: a start without a block is refused", async () => {
    await assert.rejects(
      conn.query(
        `INSERT INTO \`${dbName}\`.app_experience_effective_state (app_key, fingerprint, config_version, effective_mode, evaluated_at_ms, changed_at_ms, changed_by, block_new_work, block_started_at_ms)
         VALUES ('MERCHANT', 'v1:x', 1, 'NORMAL', 1, 1, 'ADMIN', FALSE, 123)`,
      ),
      (e: any) => e.errno === 3819,
    );
  });

  test("recordEffectiveState round trip + availability read on real rows", async () => {
    const admin = new AppExperienceAdminRepository(db);
    const key = AppExperienceKey.FREE_COURIER;
    // Rule from BASE+10 to BASE+60 min, inserted directly; the scheduler first sees it at BASE (not yet active)
    await conn.query(
      `INSERT INTO \`${dbName}\`.app_experience_rules (id, app_key, mode, title_en, starts_at, ends_at, status, created_by)
       VALUES (?, ?, 'MAINTENANCE', 'M', FROM_UNIXTIME(?), FROM_UNIXTIME(?), 'SCHEDULED', 'test')`,
      [randomUUID(), key, (BASE + 10 * MIN) / 1000, (BASE + 60 * MIN) / 1000],
    );
    await admin.transaction(async (tx) => {
      const cfg = await tx.lockConfig(key);
      await recordEffectiveState(tx, cfg!, BASE, StateChangedBy.SCHEDULER);
    });
    let [row] = (await conn.query<mysql.RowDataPacket[]>(`SELECT block_new_work, block_started_at_ms FROM \`${dbName}\`.app_experience_effective_state WHERE app_key = ?`, [key]))[0];
    assert.deepEqual([row.block_new_work, row.block_started_at_ms], [0, null]);

    // The scheduler runs late, at +25 min: the start is the rule's edge, not the run time
    await admin.transaction(async (tx) => {
      const cfg = await tx.lockConfig(key);
      await recordEffectiveState(tx, cfg!, BASE + 25 * MIN, StateChangedBy.SCHEDULER);
    });
    [row] = (await conn.query<mysql.RowDataPacket[]>(`SELECT block_new_work, block_started_at_ms FROM \`${dbName}\`.app_experience_effective_state WHERE app_key = ?`, [key]))[0];
    assert.deepEqual([row.block_new_work, Number(row.block_started_at_ms)], [1, BASE + 10 * MIN]);

    const svc = new AppAvailabilityService({ repo: new AppAvailabilityRepository(db), clock: () => BASE + 30 * MIN });
    const a = await svc.get(key);
    assert.equal(a.blockNewWork, true);
    assert.equal(a.blockStartedAt, new Date(BASE + 10 * MIN).toISOString());
    assert.equal(a.nextTransitionAt, new Date(BASE + 60 * MIN).toISOString());

    // Another app without a state row yet: answer computed live, not blocked
    const c = await new AppAvailabilityService({ repo: new AppAvailabilityRepository(db), clock: () => BASE }).get(AppExperienceKey.CUSTOMER);
    assert.deepEqual([c.blockNewWork, c.blockStartedAt], [false, null]);
  });

  test("the availability read takes no locks: it answers while an admin transaction holds the config row", async () => {
    const admin = new AppExperienceAdminRepository(db);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const tx = admin.transaction(async (t) => {
      await t.lockConfig(AppExperienceKey.FREE_COURIER);
      await t.getEffectiveState(AppExperienceKey.FREE_COURIER); // FOR UPDATE on the state row too
      locked();
      await held;
    });
    await isLocked;
    const svc = new AppAvailabilityService({ repo: new AppAvailabilityRepository(db), clock: () => BASE + 30 * MIN });
    const a = await svc.get(AppExperienceKey.FREE_COURIER);
    assert.equal(a.blockNewWork, true);
    release();
    await tx;
  });

  test("availability reads never modify the state row, even past rule edges", async () => {
    const key = AppExperienceKey.FREE_COURIER;
    const row = async () =>
      ({ ...(await conn.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${dbName}\`.app_experience_effective_state WHERE app_key = ?`, [key]))[0][0] });
    const before = await row();
    for (const t of [BASE + 59 * MIN, BASE + 2 * 60 * MIN, BASE + 5 * MIN]) {
      await new AppAvailabilityService({ repo: new AppAvailabilityRepository(db), clock: () => t }).get(key);
    }
    assert.deepEqual(await row(), before);
  });

  test("concurrent scheduler transactions with out-of-order clocks serialize on the row lock and agree on one start", async () => {
    const admin = new AppExperienceAdminRepository(db);
    const key = AppExperienceKey.FREE_COURIER;
    const svc = (t: number) => new AppAvailabilityService({ repo: new AppAvailabilityRepository(db), clock: () => t });
    const runs = [26, 24, 31, 28, 35, 27, 40, 33].map((m) =>
      admin.transaction(async (tx) => {
        const cfg = await tx.lockConfig(key);
        await recordEffectiveState(tx, cfg!, BASE + m * MIN, StateChangedBy.SCHEDULER);
      }),
    );
    const reads = [30, 36].map((m) => svc(BASE + m * MIN).get(key));
    await Promise.all(runs);
    for (const r of await Promise.all(reads)) assert.equal(r.blockStartedAt, new Date(BASE + 10 * MIN).toISOString());
    const [row] = (await conn.query<mysql.RowDataPacket[]>(`SELECT block_new_work, block_started_at_ms FROM \`${dbName}\`.app_experience_effective_state WHERE app_key = ?`, [key]))[0];
    assert.deepEqual([row.block_new_work, Number(row.block_started_at_ms)], [1, BASE + 10 * MIN]);
  });

  test("additive ALTER on a table that predates the columns: rows preserved, new columns NULL, repeat refused without change", async () => {
    // The table as P1-07 shipped it (a5d0ac8): no block columns
    const statements = readSchemaStatements().map((s) =>
      s.includes("app_experience_effective_state (")
        ? s
            .replace(/\s*block_new_work BOOLEAN NULL DEFAULT NULL,/, "")
            .replace(/\s*block_started_at_ms BIGINT NULL DEFAULT NULL,/, "")
            .replace(/\s*CONSTRAINT chk_app_state_block_start CHECK \(block_started_at_ms IS NULL OR block_new_work = TRUE\),/, "")
        : s,
    );
    assert.ok(!statements.some((s) => s.includes("block_started_at_ms")), "old table shape");
    await applySchema(conn, oldDbName, statements);
    await seedAppConfigs(conn);
    await conn.query(
      `INSERT INTO app_experience_effective_state (app_key, fingerprint, config_version, effective_mode, effective_rule_id, announcement_rule_id, next_transition_at_ms, evaluated_at_ms, changed_at_ms, changed_by)
       VALUES ('CUSTOMER', 'v1:abc', 7, 'MAINTENANCE', 'r-1', NULL, 999, 111, 100, 'SCHEDULER'), ('COURIER', 'v1:def', 3, 'NORMAL', NULL, NULL, NULL, 222, 200, 'ADMIN')`,
    );
    const snapshot = async () =>
      (await conn.query<mysql.RowDataPacket[]>(
        `SELECT app_key, fingerprint, config_version, effective_mode, effective_rule_id, next_transition_at_ms, evaluated_at_ms, changed_at_ms, changed_by FROM app_experience_effective_state ORDER BY app_key`,
      ))[0].map((r) => ({ ...r }));
    const before = await snapshot();

    await conn.query(ADD_BLOCK_TRACKING_SQL);
    assert.deepEqual(await snapshot(), before, "existing data unchanged");
    const [blocks] = await conn.query<mysql.RowDataPacket[]>(`SELECT block_new_work, block_started_at_ms FROM app_experience_effective_state`);
    assert.ok(blocks.every((b) => b.block_new_work === null && b.block_started_at_ms === null), "not tracked yet");

    // Running it again changes nothing: refused as a whole (duplicate constraint 3822 / column 1060)
    await assert.rejects(conn.query(ADD_BLOCK_TRACKING_SQL), (e: any) => e.errno === 3822 || e.errno === 1060);
    assert.deepEqual(await snapshot(), before);

    // A pre-column row reads back as "no history"
    const st = (await conn.query<mysql.RowDataPacket[]>(
      `SELECT block_new_work FROM app_experience_effective_state WHERE app_key = 'CUSTOMER'`,
    ))[0][0];
    assert.equal(st.block_new_work, null);

    // And the canonical schema applied afterwards (db-init on every start) is still a no-op
    await applySchema(conn, oldDbName);
    assert.deepEqual(await snapshot(), before);
  });
});
