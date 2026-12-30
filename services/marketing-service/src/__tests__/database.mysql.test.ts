import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import * as net from "net";
import * as mysql from "mysql2/promise";
import { AppExperienceKey, AppExperienceMode, AppExperienceRuleMode, resolveAppExperience } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { applySchema, seedAppConfigs } from "../infrastructure/database/schema-tools";
import { AppExperienceConfigRepository } from "../infrastructure/repositories/app-experience-config.repository";
import { AppExperienceRuleRepository } from "../infrastructure/repositories/app-experience-rule.repository";
import { NoCache } from "../infrastructure/cache/redis-cache";
import { RedisCache } from "../infrastructure/cache/redis-cache";
import { createApp } from "../app";
import { startApp } from "./helpers/http";
import { runTs } from "./helpers/spawn";

// Real MySQL: throwaway databases (marketing_it_*) created here and dropped afterwards.
// Run with MARKETING_TEST_DB_HOST / _PORT / _USER / _PASSWORD; skipped otherwise.
const host = process.env.MARKETING_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
  user: process.env.MARKETING_TEST_DB_USER ?? "root",
  password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
};
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const dbName = `marketing_it_${suffix}`;
const scriptDbName = `marketing_it_${suffix}_s`;

describe("marketing_db on MySQL", { skip: !host && "set MARKETING_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  const rows = async (sql: string, params: unknown[] = []) => (await conn.query<mysql.RowDataPacket[]>(sql, params))[0];

  before(async () => {
    conn = await mysql.createConnection(dbConfig);
  });

  after(async () => {
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.query(`DROP DATABASE IF EXISTS \`${scriptDbName}\``);
    await conn.end();
  });

  test("schema initializes a database that doesn't exist yet", async () => {
    await applySchema(conn, dbName);
    const tables = (await rows(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? ORDER BY 1`, [dbName])).map((r) => r.t);
    assert.deepEqual(tables, [
      "ad_placements",
      "admin_audit_log",
      "ads",
      "app_experience_configs",
      "app_experience_effective_state",
      "app_experience_event_outbox",
      "app_experience_rules",
      "campaigns",
      "home_layout_versions",
      "home_layouts",
      "marketing_daily_stats",
      "offer_history",
      "offer_items",
      "offers",
    ]);
  });

  test("seed creates exactly five NORMAL app configs", async () => {
    assert.equal(await seedAppConfigs(conn), 5);
    const cfgs = await rows(`SELECT * FROM app_experience_configs ORDER BY app_key`);
    assert.deepEqual(cfgs.map((r) => r.app_key).sort(), Object.values(AppExperienceKey).sort());
    for (const r of cfgs) {
      assert.equal(r.emergency_mode, "NONE");
      assert.equal(r.emergency_reason, null);
      assert.equal(r.emergency_block_new_work, 1);
      assert.equal(r.min_version_android, null);
      assert.equal(r.min_version_ios, null);
      assert.equal(r.config_version, 1);
    }
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_rules`))[0].n, 0);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_audit_log`))[0].n, 0);
  });

  test("re-running schema and seed on a database in use changes nothing", async () => {
    // Simulate admin edits and live data
    await conn.query(`UPDATE app_experience_configs SET min_version_android = '2.0.0', config_version = 7 WHERE app_key = 'CUSTOMER'`);
    const ruleId = randomUUID();
    await conn.query(
      `INSERT INTO app_experience_rules (id, app_key, mode, starts_at, ends_at, status, created_by) VALUES (?, 'MERCHANT', 'MAINTENANCE', '2030-01-01 00:00:00', '2030-01-02 00:00:00', 'SCHEDULED', ?)`,
      [ruleId, randomUUID()],
    );
    await conn.query(`INSERT INTO admin_audit_log (id, actor_user_id, actor_role, entity_type, entity_id, action) VALUES (?, ?, 'ADMIN', 'app_config', 'CUSTOMER', 'UPDATE')`, [randomUUID(), randomUUID()]);

    await applySchema(conn, dbName);
    await applySchema(conn, dbName);
    assert.equal(await seedAppConfigs(conn), 0);

    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_configs`))[0].n, 5);
    const customer = (await rows(`SELECT * FROM app_experience_configs WHERE app_key = 'CUSTOMER'`))[0];
    assert.equal(customer.min_version_android, "2.0.0");
    assert.equal(customer.config_version, 7);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_rules WHERE id = ?`, [ruleId]))[0].n, 1);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_audit_log`))[0].n, 1);
  });

  test("constraints: rule window, emergency reason, foreign key, defaults", async () => {
    const createdBy = randomUUID();
    await assert.rejects(
      conn.query(`INSERT INTO app_experience_rules (id, app_key, mode, starts_at, ends_at, created_by) VALUES (?, 'CUSTOMER', 'MAINTENANCE', '2030-01-02', '2030-01-02', ?)`, [randomUUID(), createdBy]),
      /chk_app_rules_window/,
    );
    await assert.rejects(
      conn.query(`UPDATE app_experience_configs SET emergency_mode = 'MAINTENANCE', emergency_reason = NULL WHERE app_key = 'COURIER'`),
      /chk_app_cfg_emergency_reason/,
    );
    await assert.rejects(
      conn.query(`INSERT INTO app_experience_rules (id, app_key, mode, starts_at, created_by) VALUES (?, 'ADMIN', 'MAINTENANCE', '2030-01-01', ?)`, [randomUUID(), createdBy]),
    );
    await assert.rejects(conn.query(`DELETE FROM app_experience_configs WHERE app_key = 'MERCHANT'`), /foreign key constraint/i);
    await assert.rejects(
      conn.query(`INSERT INTO app_experience_rules (id, app_key, mode, starts_at, created_by) VALUES (?, 'CUSTOMER', 'FORCE_UPDATE', '2030-01-01', ?)`, [randomUUID(), createdBy]),
    );
    const id = randomUUID();
    await conn.query(`INSERT INTO app_experience_rules (id, app_key, mode, starts_at, created_by) VALUES (?, 'CUSTOMER', 'ANNOUNCEMENT', '2030-01-01', ?)`, [id, createdBy]);
    const r = (await rows(`SELECT * FROM app_experience_rules WHERE id = ?`, [id]))[0];
    assert.equal(r.status, "DRAFT");
    assert.equal(r.priority, 0);
    assert.equal(r.allow_active_work, 1);
    assert.equal(r.block_new_work, 1);
    assert.equal(r.dismissible, 1);
    assert.equal(r.ends_at, null);
  });

  test("repository maps rows into the shared resolver's input (seeded app resolves NORMAL)", async () => {
    const db = new Database({ ...dbConfig, database: dbName });
    try {
      const repo = new AppExperienceConfigRepository(db);
      const all = await repo.findAll();
      assert.equal(all.length, 5);
      const merchant = await repo.findByKey(AppExperienceKey.MERCHANT);
      assert.ok(merchant);
      assert.equal(merchant!.emergencyBlockNewWork, true);
      assert.equal(merchant!.configVersion, 1);
      const r = resolveAppExperience(merchant!, [], { now: Date.now(), platform: "android", version: "1.0" });
      assert.equal(r.effective.mode, AppExperienceMode.NORMAL);
      assert.equal(await repo.findByKey("ADMIN" as AppExperienceKey), null);
    } finally {
      await db.close();
    }
  });

  test("rule repository: only SCHEDULED rules of the app that haven't ended, exact instants in any session time zone", async () => {
    await conn.query(`DELETE FROM app_experience_rules`);
    const now = Date.parse("2031-06-01T10:00:00Z");
    const by = randomUUID();
    const ins = (id: string, app: string, mode: string, status: string, start: string, end: string | null, extra = "") =>
      conn.query(
        `INSERT INTO app_experience_rules (id, app_key, mode, status, starts_at, ends_at, created_by, updated_by${extra ? ", countdown_to, priority, title_en" : ""})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?${extra ? ", ?, 7, 'Soon'" : ""})`,
        [id, app, mode, status, start, end, by, by, ...(extra ? [extra] : [])],
      );
    // Literals in the session zone below: +00:00
    await conn.query(`SET time_zone = '+00:00'`);
    await ins("r-active", "CUSTOMER", "MAINTENANCE", "SCHEDULED", "2031-06-01 09:00:00", "2031-06-01 11:00:00");
    await ins("r-future", "CUSTOMER", "COMING_SOON", "SCHEDULED", "2031-06-02 00:00:00", null, "2031-06-03 00:00:00");
    await ins("r-ended", "CUSTOMER", "MAINTENANCE", "SCHEDULED", "2031-06-01 08:00:00", "2031-06-01 10:00:00");
    await ins("r-cancelled", "CUSTOMER", "MAINTENANCE", "CANCELLED", "2031-06-01 09:00:00", null);
    await ins("r-draft", "CUSTOMER", "ANNOUNCEMENT", "DRAFT", "2031-06-01 09:00:00", null);
    await ins("r-other-app", "MERCHANT", "MAINTENANCE", "SCHEDULED", "2031-06-01 09:00:00", null);

    // Read in a different session zone: the epoch values must not move
    await conn.query(`SET time_zone = '+05:30'`);
    const repo = new AppExperienceRuleRepository({ getPool: () => conn as any });
    const rules = await repo.findLiveByAppKey(AppExperienceKey.CUSTOMER, now);
    assert.deepEqual(rules.map((r) => r.id), ["r-active", "r-future"]);
    assert.equal(rules[0].startsAt, Date.parse("2031-06-01T09:00:00Z"));
    assert.equal(rules[0].endsAt, Date.parse("2031-06-01T11:00:00Z"));
    assert.equal(rules[0].blockNewWork, true);
    assert.equal(rules[1].endsAt, null);
    assert.equal(rules[1].countdownTo, Date.parse("2031-06-03T00:00:00Z"));
    assert.equal(rules[1].priority, 7);
    assert.equal(rules[1].titleEn, "Soon");
    assert.ok(!("createdBy" in rules[0]) && !("updatedBy" in rules[0]), "admin columns are not read");
    await conn.query(`SET time_zone = '+00:00'`);
  });

  test("GET /public/app-config end to end on the real database", async () => {
    const db = new Database({ ...dbConfig, database: dbName });
    const ruleNow = Date.parse("2031-06-01T10:00:00Z");
    const http = await startApp(createApp({ db, cache: new NoCache(), clock: () => ruleNow }));
    try {
      // An earlier test set CUSTOMER's Android minimum to 2.0.0: an older client must update
      const old = await http.get("/public/app-config/CUSTOMER?platform=android&version=1.0.0");
      assert.equal(old.body.data.effective.mode, AppExperienceMode.FORCE_UPDATE);
      assert.equal(old.body.data.effective.forceUpdate.minVersion, "2.0.0");
      assert.equal(old.body.data.effective.blockNewWork, false);
      const r = await http.get("/public/app-config/CUSTOMER?platform=android&version=2.0.0");
      assert.equal(r.status, 200);
      assert.equal(r.body.data.effective.mode, AppExperienceMode.MAINTENANCE);
      assert.equal(r.body.data.effective.ruleId, "r-active");
      assert.equal(r.body.data.effective.endsAt, "2031-06-01T11:00:00.000Z");
      assert.equal(r.body.data.upcoming[0].ruleId, "r-future");
      assert.equal(r.body.data.upcoming[0].mode, AppExperienceRuleMode.COMING_SOON);
      assert.equal(r.headers.get("cache-control"), "public, max-age=30");
      const m = await http.get("/public/app-config/MERCHANT");
      assert.equal(m.body.data.effective.ruleId, "r-other-app");
      assert.equal((await http.get("/public/app-config/ADMIN")).status, 404);
    } finally {
      await http.close();
      await db.close();
    }
  });

  test("readiness with the real database: Redis down → 200 degraded", async () => {
    const db = new Database({ ...dbConfig, database: dbName });
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r()));
    const cache = new RedisCache(`redis://127.0.0.1:${port}`, { retryStrategy: () => 200 });
    const http = await startApp(createApp({ db, cache, healthCheckTimeoutMs: 1000 }));
    try {
      const r = await http.get("/health/ready");
      assert.equal(r.status, 200);
      assert.equal(r.body.status, "degraded");
      assert.equal(r.body.checks.database.status, "up");
      assert.equal(r.body.checks.redis.status, "down");
    } finally {
      await http.close();
      await cache.close();
      await db.close();
    }
  });

  test("db:init and db:seed scripts: create, repeat safely, seed once", () => {
    const env = {
      DB_HOST: dbConfig.host,
      DB_PORT: String(dbConfig.port),
      DB_USER: dbConfig.user,
      DB_PASSWORD: dbConfig.password,
      DB_NAME: scriptDbName,
    };
    for (let i = 0; i < 2; i++) {
      const init = runTs("src/infrastructure/database/init-db.ts", [], env);
      assert.equal(init.code, 0, init.out);
      assert.match(init.out, /Applied 14 schema statements/);
    }
    const first = runTs("src/infrastructure/database/seed-db.ts", [], env);
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /5 app config\(s\) inserted, 0 already present/);
    const second = runTs("src/infrastructure/database/seed-db.ts", [], env);
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /0 app config\(s\) inserted, 5 already present/);
  });
});
