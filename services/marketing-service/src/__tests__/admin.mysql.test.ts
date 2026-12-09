import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { AddressInfo } from "net";
import * as mysql from "mysql2/promise";
import { AdminPermission } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { applySchema, seedAppConfigs } from "../infrastructure/database/schema-tools";
import { AppExperienceAdminRepository } from "../infrastructure/repositories/app-experience-admin.repository";
import { AppExperienceConfigRepository } from "../infrastructure/repositories/app-experience-config.repository";
import { AppExperienceRuleRepository } from "../infrastructure/repositories/app-experience-rule.repository";
import { AppExperienceAdminTx, IAppExperienceAdminRepository } from "../core/interfaces/app-experience-admin.repository";
import { NoCache, RedisCache } from "../infrastructure/cache/redis-cache";
import { ICache } from "../core/interfaces/cache";
import { IAppExperienceRuleRepository } from "../core/interfaces/app-experience-rule.repository";
import { appConfigSnapshotKey } from "../application/services/public-app-config.service";
import { createAuthPermissionVerifier } from "../infrastructure/http/auth-permission.verifier";
import { createApp } from "../app";
import { fakeAuthFetch, makeAdmin, newAuthWorld } from "./helpers/admin-world";

// MEM P1-06 on real MySQL: transactions, row locks, rollback, audit rows and time zones.
// Throwaway database marketing_it_*_adm, dropped afterwards. Run with MARKETING_TEST_DB_HOST
// (/ _PORT / _USER / _PASSWORD); skipped otherwise.
const host = process.env.MARKETING_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
  user: process.env.MARKETING_TEST_DB_USER ?? "root",
  password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
};
const dbName = `marketing_it_${randomUUID().replace(/-/g, "").slice(0, 10)}_adm`;
const REASON = "Payment provider outage, incident OPS-4711";
const iso = (ms: number) => new Date(ms).toISOString();

describe("P1-06 admin API on MySQL", { skip: !host && "set MARKETING_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  let db: Database;
  const rows = async (sql: string, params: unknown[] = []) => (await conn.query<mysql.RowDataPacket[]>(sql, params))[0];
  const configVersion = async (appKey: string) =>
    Number((await rows(`SELECT config_version AS v FROM app_experience_configs WHERE app_key = ?`, [appKey]))[0].v);

  // Every pool connection runs in a non-UTC session zone and gives up on a lock after 1 s
  const SESSION_ZONE = "+05:30";

  const start = async (
    opts: {
      repo?: (real: IAppExperienceAdminRepository) => IAppExperienceAdminRepository;
      cache?: ICache;
      /** Wraps the public read path's rule repository (race tests) */
      publicRules?: (real: IAppExperienceRuleRepository) => IAppExperienceRuleRepository;
    } = {},
  ) => {
    const { repo, cache = new NoCache(), publicRules } = opts;
    const auth = newAuthWorld();
    const real = new AppExperienceAdminRepository(db);
    const app = createApp({
      db,
      cache,
      permissionVerifier: createAuthPermissionVerifier({
        authServiceUrl: "http://auth.test:3001",
        timeoutMs: 2000,
        tokens: { getServiceToken: async () => "svc", invalidate: () => {} },
        fetchImpl: fakeAuthFetch(auth),
      }),
      ...(repo || publicRules
        ? {
            repositories: {
              configs: new AppExperienceConfigRepository(db),
              rules: publicRules ? publicRules(new AppExperienceRuleRepository(db)) : new AppExperienceRuleRepository(db),
              admin: repo ? repo(real) : real,
            },
          }
        : {}),
      secondInvalidationDelayMs: 0,
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const control = makeAdmin(auth, [AdminPermission.APP_CONTROL]);
    const emergency = makeAdmin(auth, [AdminPermission.APP_EMERGENCY]);
    // Like an admin UI that re-reads before writing: a write without expectedConfigVersion gets
    // the app's current config_version from MySQL. noVersion: send the body as given.
    const call = async (method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}, noVersion = false) => {
      const app = /^\/admin\/app-experience\/([A-Z_]+)(?:\/|$|\?)/.exec(path)?.[1];
      if (method !== "GET" && app && !noVersion) {
        const b = (body ?? {}) as Record<string, unknown>;
        if (!("expectedConfigVersion" in b)) body = { ...b, expectedConfigVersion: await configVersion(app) };
      }
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const getPublic = async (path: string) => {
      const res = await fetch(`${base}${path}`);
      return { status: res.status, body: (await res.json()) as any };
    };
    return { call, getPublic, control, emergency, close: () => new Promise<void>((r) => server.close(() => r())) };
  };

  before(async () => {
    conn = await mysql.createConnection(dbConfig);
    await applySchema(conn, dbName);
    await seedAppConfigs(conn);
    await conn.query(`SET time_zone = '+00:00'`);
    db = new Database({ ...dbConfig, database: dbName });
    db.getPool().on("connection", (c: any) => {
      c.query(`SET SESSION time_zone = '${SESSION_ZONE}'`);
      c.query(`SET SESSION innodb_lock_wait_timeout = 1`);
    });
  });

  after(async () => {
    if (db) await db.close();
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.end();
  });

  test("baseline, emergency and rule writes: stored exactly, audited in the same transaction, session zone restored", async () => {
    const s = await start();
    try {
      const put = await s.call("PUT", "/admin/app-experience/CUSTOMER", s.control.token, {
        minVersionAndroid: "v2.0",
        latestVersionAndroid: "2.1.0",
        storeUrlAndroid: "https://play.google.com/store/apps/details?id=x",
      }, { "x-correlation-id": "it-corr-1" });
      assert.equal(put.status, 200, put.body?.message);
      const cfg = (await rows(`SELECT * FROM app_experience_configs WHERE app_key = 'CUSTOMER'`))[0];
      assert.equal(cfg.min_version_android, "2.0.0");
      assert.equal(cfg.config_version, 2);
      assert.equal(cfg.updated_by, s.control.userId);

      const on = await s.call("POST", "/admin/app-experience/MERCHANT/emergency", s.emergency.token, { mode: "COMING_SOON", reason: REASON, blockNewWork: false });
      assert.equal(on.status, 200, on.body?.message);
      const m = (await rows(`SELECT emergency_mode, emergency_reason, emergency_block_new_work, emergency_set_by, UNIX_TIMESTAMP(emergency_set_at) AS at FROM app_experience_configs WHERE app_key = 'MERCHANT'`))[0];
      assert.equal(m.emergency_mode, "COMING_SOON");
      assert.equal(m.emergency_reason, REASON);
      assert.equal(m.emergency_block_new_work, 0);
      assert.equal(m.emergency_set_by, s.emergency.userId);
      assert.ok(Math.abs(Number(m.at) * 1000 - Date.now()) < 10_000, "set_at is the real instant whatever the session zone");
      assert.equal(on.body.data.config.emergency.setAt, iso(Number(m.at) * 1000));

      // Rule instants given with an offset, written from a +05:30 session
      const created = await s.call("POST", "/admin/app-experience/COURIER/rules", s.control.token, {
        mode: "COMING_SOON",
        titleAr: "قريبا",
        titleEn: "Soon",
        bodyAr: "نص",
        bodyEn: "Body",
        startsAt: "2031-06-01T12:00:00+03:00",
        endsAt: "2031-06-02T09:00:00Z",
        countdownTo: "2031-06-02T09:00:00Z",
        status: "SCHEDULED",
      });
      assert.equal(created.status, 201, created.body?.message);
      const id = created.body.data.rule.id;
      const r = (await rows(`SELECT status, UNIX_TIMESTAMP(starts_at) AS s, UNIX_TIMESTAMP(ends_at) AS e, UNIX_TIMESTAMP(countdown_to) AS c, created_by FROM app_experience_rules WHERE id = ?`, [id]))[0];
      assert.equal(Number(r.s) * 1000, Date.parse("2031-06-01T09:00:00Z"));
      assert.equal(Number(r.e) * 1000, Date.parse("2031-06-02T09:00:00Z"));
      assert.equal(Number(r.c) * 1000, Date.parse("2031-06-02T09:00:00Z"));
      assert.equal(r.status, "SCHEDULED");
      const view = await s.call("GET", `/admin/app-experience/COURIER/rules/${id}`, s.emergency.token);
      assert.equal(view.body.data.rule.startsAt, "2031-06-01T09:00:00.000Z");

      // Pool sessions keep their own zone after a transaction pinned it to UTC
      const [[tz]] = await db.getPool().query<mysql.RowDataPacket[]>(`SELECT @@session.time_zone AS tz`);
      assert.equal(tz.tz, SESSION_ZONE);

      // Audit rows: one per write, JSON snapshots, ms timestamps, correlation id, no secrets
      const audit = await rows(`SELECT *, UNIX_TIMESTAMP(created_at) AS t FROM admin_audit_log ORDER BY created_at, id`);
      assert.deepEqual(audit.map((a) => a.action).sort(), ["APP_CONFIG_UPDATE", "EMERGENCY_ACTIVATE", "RULE_CREATE"].sort());
      const a = audit.find((x) => x.action === "APP_CONFIG_UPDATE")!;
      assert.equal(a.entity_type, "APP_EXPERIENCE_CONFIG");
      assert.equal(a.entity_id, "CUSTOMER");
      assert.equal(a.actor_user_id, s.control.userId);
      assert.equal(a.actor_role, "ADMIN");
      assert.equal(a.correlation_id, "it-corr-1");
      assert.equal(a.before_data.minVersionAndroid, null);
      assert.equal(a.after_data.minVersionAndroid, "2.0.0");
      assert.equal(a.after_data.configVersion, 2);
      const e = audit.find((x) => x.action === "EMERGENCY_ACTIVATE")!;
      assert.equal(e.reason, REASON);
      const ruleAudit = audit.find((x) => x.action === "RULE_CREATE")!;
      assert.equal(ruleAudit.entity_id, id);
      assert.equal(ruleAudit.after_data.startsAt, "2031-06-01T09:00:00.000Z");
      assert.ok(!JSON.stringify(audit).includes(s.control.token));

      // Lists and audit read back through the API
      const trail = await s.call("GET", "/admin/app-experience/MERCHANT/audit", s.control.token);
      assert.equal(trail.body.data.entries.length, 1);
      assert.equal(trail.body.data.entries[0].reason, REASON);
      const list = await s.call("GET", "/admin/app-experience/COURIER/rules?status=SCHEDULED", s.control.token);
      assert.equal(list.body.data.total, 1);
    } finally {
      await s.close();
    }
  });

  test("public endpoint and admin preview agree on the real database", async () => {
    const s = await start();
    try {
      const at = "2031-06-01T10:00:00Z";
      const prev = await s.call("GET", `/admin/app-experience/COURIER/preview?at=${encodeURIComponent(at)}&platform=android&version=1.0.0`, s.control.token);
      assert.equal(prev.status, 200);
      assert.equal(prev.body.data.response.effective.mode, "COMING_SOON");
      assert.equal(prev.body.data.response.effective.content.countdownTo, "2031-06-02T09:00:00.000Z");
      const merchant = await s.call("GET", `/admin/app-experience/MERCHANT/preview`, s.control.token);
      assert.equal(merchant.body.data.response.effective.source, "EMERGENCY");
      assert.equal(merchant.body.data.response.effective.blockNewWork, false);
      assert.ok(!JSON.stringify(merchant.body.data.response).includes("OPS-4711"));
    } finally {
      await s.close();
    }
  });

  test("audit insert rejected by MySQL → the change is rolled back and the request fails", async () => {
    const before = (await rows(`SELECT * FROM app_experience_configs WHERE app_key = 'DELIVERY_OFFICE'`))[0];
    const auditBefore = (await rows(`SELECT COUNT(*) AS n FROM admin_audit_log`))[0].n;
    const rulesBefore = (await rows(`SELECT COUNT(*) AS n FROM app_experience_rules`))[0].n;
    // The audit row is made invalid for its column (entity_id VARCHAR(64)): MySQL itself refuses it
    const breakAudit = (real: IAppExperienceAdminRepository): IAppExperienceAdminRepository => ({
      ...Object.fromEntries(["listConfigs", "findConfig", "listRules", "findRule", "listAudit"].map((k) => [k, (real as any)[k].bind(real)])),
      transaction: (fn) =>
        real.transaction((tx: AppExperienceAdminTx) =>
          fn({
            ...Object.fromEntries(Object.getOwnPropertyNames(Object.getPrototypeOf(tx)).filter((k) => k !== "constructor").map((k) => [k, (tx as any)[k].bind(tx)])),
            insertAudit: (e) => tx.insertAudit({ ...e, entityId: "x".repeat(200) }),
          } as AppExperienceAdminTx),
        ),
    }) as IAppExperienceAdminRepository;
    const s = await start({ repo: breakAudit });
    try {
      const put = await s.call("PUT", "/admin/app-experience/DELIVERY_OFFICE", s.control.token, { latestVersionIos: "9.9.9" });
      assert.equal(put.status, 500);
      const em = await s.call("POST", "/admin/app-experience/DELIVERY_OFFICE/emergency", s.emergency.token, { mode: "MAINTENANCE", reason: REASON });
      assert.equal(em.status, 500);
      const rule = await s.call("POST", "/admin/app-experience/DELIVERY_OFFICE/rules", s.control.token, {
        mode: "ANNOUNCEMENT", titleAr: "a", titleEn: "a", bodyAr: "b", bodyEn: "b", startsAt: "2031-01-01T00:00:00Z",
      });
      assert.equal(rule.status, 500);
    } finally {
      await s.close();
    }
    const after = (await rows(`SELECT * FROM app_experience_configs WHERE app_key = 'DELIVERY_OFFICE'`))[0];
    assert.deepEqual(after, before);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_audit_log`))[0].n, auditBefore);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_rules`))[0].n, rulesBefore);
  });

  test("row locks: concurrent writes to one app are serialized; expectedConfigVersion lets exactly one win", async () => {
    const s = await start();
    try {
      const version = Number((await rows(`SELECT config_version AS v FROM app_experience_configs WHERE app_key = 'FREE_COURIER'`))[0].v);
      const race = await Promise.all(
        Array.from({ length: 10 }, (_, i) => s.call("PUT", "/admin/app-experience/FREE_COURIER", s.control.token, { latestVersionIos: `1.0.${i}`, expectedConfigVersion: version })),
      );
      assert.equal(race.filter((r) => r.status === 200).length, 1);
      assert.ok(race.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.message === "config_version_conflict"));

      // A client that re-reads before each write: every write applies, versions consecutive
      const serial: number[] = [];
      for (let i = 0; i < 8; i++) {
        const r = await s.call("PUT", "/admin/app-experience/FREE_COURIER", s.control.token, { latestVersionAndroid: `3.0.${i}` });
        assert.equal(r.status, 200, r.body?.message);
        serial.push(r.body.data.configVersion);
      }
      assert.deepEqual(serial, Array.from({ length: 8 }, (_, i) => version + 2 + i));
      const audits = await rows(`SELECT COUNT(*) AS n FROM admin_audit_log WHERE entity_id = 'FREE_COURIER'`);
      assert.equal(Number(audits[0].n), 9);
      assert.equal(Number((await rows(`SELECT config_version AS v FROM app_experience_configs WHERE app_key = 'FREE_COURIER'`))[0].v), version + 9);

      const v = await configVersion("FREE_COURIER");
      const emergencies = await Promise.all(
        Array.from({ length: 5 }, () => s.call("POST", "/admin/app-experience/FREE_COURIER/emergency", s.emergency.token, { mode: "MAINTENANCE", reason: REASON, expectedConfigVersion: v })),
      );
      assert.equal(emergencies.filter((r) => r.status === 200).length, 1);
      assert.equal(emergencies.filter((r) => r.body.message === "config_version_conflict").length, 4);
    } finally {
      await s.close();
    }
  });

  test("a lock held elsewhere → 409 concurrent_modification after the lock wait timeout; nothing written", async () => {
    const s = await start();
    const holder = await mysql.createConnection({ ...dbConfig, database: dbName });
    try {
      await holder.beginTransaction();
      await holder.query(`SELECT * FROM app_experience_configs WHERE app_key = 'CUSTOMER' FOR UPDATE`);
      const before = (await rows(`SELECT config_version AS v FROM app_experience_configs WHERE app_key = 'CUSTOMER'`))[0].v;
      const r = await s.call("PUT", "/admin/app-experience/CUSTOMER", s.control.token, { latestVersionIos: "7.7.7" });
      assert.equal(r.status, 409);
      assert.equal(r.body.message, "concurrent_modification");
      // Another app is not blocked by that lock
      const other = await s.call("PUT", "/admin/app-experience/MERCHANT", s.control.token, { latestVersionIos: "7.7.7" });
      assert.equal(other.status, 200);
      await holder.rollback();
      assert.equal((await rows(`SELECT config_version AS v FROM app_experience_configs WHERE app_key = 'CUSTOMER'`))[0].v, before);
    } finally {
      await holder.end();
      await s.close();
    }
  });

  test("status transitions persist; cancel keeps the row", async () => {
    const s = await start();
    try {
      const c = await s.call("POST", "/admin/app-experience/CUSTOMER/rules", s.control.token, {
        mode: "MAINTENANCE", titleAr: "صيانة", titleEn: "Maintenance", bodyAr: "نص", bodyEn: "Body", startsAt: "2031-01-01T00:00:00Z", endsAt: "2031-01-02T00:00:00Z",
      });
      const id = c.body.data.rule.id;
      assert.equal((await s.call("POST", `/admin/app-experience/CUSTOMER/rules/${id}/schedule`, s.control.token)).status, 200);
      assert.equal((await s.call("PUT", `/admin/app-experience/CUSTOMER/rules/${id}`, s.control.token, { endsAt: null, priority: 3 })).status, 200);
      assert.equal((await s.call("DELETE", `/admin/app-experience/CUSTOMER/rules/${id}`, s.control.token, { reason: "not needed" })).status, 200);
      const row = (await rows(`SELECT status, ends_at, priority, updated_by FROM app_experience_rules WHERE id = ?`, [id]))[0];
      assert.equal(row.status, "CANCELLED");
      assert.equal(row.ends_at, null);
      assert.equal(row.priority, 3);
      assert.equal(row.updated_by, s.control.userId);
      const trail = await rows(`SELECT action, after_data FROM admin_audit_log WHERE entity_id = ?`, [id]);
      // One row per transition; ordered by the config_version each one produced
      const ordered = trail.sort((a, b) => a.after_data.configVersion - b.after_data.configVersion).map((t) => t.action);
      assert.deepEqual(ordered, ["RULE_CREATE", "RULE_SCHEDULE", "RULE_UPDATE", "RULE_CANCEL"]);
    } finally {
      await s.close();
    }
  });
  test("app history (admin read view): the app's config and rule entries only, newest first, limit applied", async () => {
    const s = await start();
    const v0 = await configVersion("DELIVERY_OFFICE");
    try {
      const rule = (appKey: string) =>
        s.call("POST", `/admin/app-experience/${appKey}/rules`, s.control.token, {
          mode: "ANNOUNCEMENT", titleAr: "إعلان", titleEn: "Notice", bodyAr: "نص", bodyEn: "Body", startsAt: "2031-01-01T00:00:00Z", endsAt: "2031-01-02T00:00:00Z",
        });
      const a = (await rule("DELIVERY_OFFICE")).body.data.rule.id;
      assert.equal((await s.call("POST", `/admin/app-experience/DELIVERY_OFFICE/rules/${a}/schedule`, s.control.token)).status, 200);
      assert.equal((await s.call("PUT", "/admin/app-experience/DELIVERY_OFFICE", s.control.token, { latestVersionIos: "4.0.0" })).status, 200);
      assert.equal((await s.call("POST", "/admin/app-experience/DELIVERY_OFFICE/emergency", s.emergency.token, { mode: "COMING_SOON", reason: REASON })).status, 200);
      const other = (await rule("FREE_COURIER")).body.data.rule.id;

      const res = await s.call("GET", "/admin/app-experience/DELIVERY_OFFICE/history", s.emergency.token);
      assert.equal(res.status, 200);
      const all = res.body.data.entries as any[];
      // The database is shared with the other tests: look at this test's writes (versions after v0)
      const entries = all.filter((e) => e.after.configVersion > v0);
      assert.deepEqual(
        [...entries].sort((x, y) => x.after.configVersion - y.after.configVersion).map((e) => e.action),
        ["RULE_CREATE", "RULE_SCHEDULE", "APP_CONFIG_UPDATE", "EMERGENCY_ACTIVATE"],
      );
      for (let i = 1; i < entries.length; i++) assert.ok(Date.parse(entries[i - 1].createdAt) >= Date.parse(entries[i].createdAt), "newest first");
      const doRules = new Set((await rows(`SELECT id FROM app_experience_rules WHERE app_key = 'DELIVERY_OFFICE'`)).map((r) => r.id));
      assert.ok(all.every((e) => e.entityId === "DELIVERY_OFFICE" || doRules.has(e.entityId)), "only this app's config and rules");
      assert.ok(!all.some((e) => e.entityId === other));
      assert.equal(entries.find((e) => e.action === "EMERGENCY_ACTIVATE").reason, REASON);
      // Same rows as the existing per-entity audit endpoints, nothing invented
      const cfg = (await s.call("GET", "/admin/app-experience/DELIVERY_OFFICE/audit", s.control.token)).body.data.entries;
      const rl = (await s.call("GET", `/admin/app-experience/DELIVERY_OFFICE/rules/${a}/audit`, s.control.token)).body.data.entries;
      const mine = (xs: any[]) => new Set(xs.filter((e) => e.after.configVersion > v0).map((e) => e.id));
      assert.deepEqual(new Set(entries.map((e) => e.id)), new Set([...mine(cfg), ...mine(rl)]));
      const limited = (await s.call("GET", "/admin/app-experience/DELIVERY_OFFICE/history?limit=2", s.control.token)).body.data.entries;
      assert.deepEqual(limited.map((e: any) => e.id), all.slice(0, 2).map((e) => e.id));
      const fc = (await s.call("GET", "/admin/app-experience/FREE_COURIER/history", s.control.token)).body.data.entries as any[];
      const fcRules = new Set((await rows(`SELECT id FROM app_experience_rules WHERE app_key = 'FREE_COURIER'`)).map((r) => r.id));
      assert.equal(fc[0].entityId, other, "newest FREE_COURIER entry is its new rule");
      assert.ok(fc.every((e) => e.entityId === "FREE_COURIER" || fcRules.has(e.entityId)));
    } finally {
      // Leave the shared test database as the next tests expect it
      await s.call("DELETE", "/admin/app-experience/DELIVERY_OFFICE/emergency", s.emergency.token, { reason: REASON });
      await s.close();
    }
  });

  // ---------------------------------------------------------------------------
  // Final review: required expectedConfigVersion on real transactions

  test("expectedConfigVersion required: missing → 400, stale → 409, retries apply once (real transactions)", async () => {
    const s = await start();
    const app = "DELIVERY_OFFICE";
    const count = async (sql: string, p: unknown[] = []) => Number((await rows(sql, p))[0].n);
    try {
      const draft = await s.call("POST", `/admin/app-experience/${app}/rules`, s.control.token, {
        mode: "MAINTENANCE", titleAr: "ص", titleEn: "M", bodyAr: "ن", bodyEn: "B", startsAt: "2031-01-01T00:00:00Z",
      });
      assert.equal(draft.status, 201, draft.body?.message);
      const rid = draft.body.data.rule.id;
      const writes: [string, string, string, Record<string, unknown>][] = [
        ["PUT", `/admin/app-experience/${app}`, s.control.token, { latestVersionIos: "6.0.0" }],
        ["POST", `/admin/app-experience/${app}/emergency`, s.emergency.token, { mode: "MAINTENANCE", reason: REASON }],
        ["DELETE", `/admin/app-experience/${app}/emergency`, s.emergency.token, { reason: REASON }],
        ["POST", `/admin/app-experience/${app}/rules`, s.control.token, { mode: "ANNOUNCEMENT", titleAr: "ا", titleEn: "A", bodyAr: "ن", bodyEn: "B", startsAt: "2031-01-01T00:00:00Z" }],
        ["PUT", `/admin/app-experience/${app}/rules/${rid}`, s.control.token, { priority: 4 }],
        ["POST", `/admin/app-experience/${app}/rules/${rid}/schedule`, s.control.token, {}],
        ["DELETE", `/admin/app-experience/${app}/rules/${rid}`, s.control.token, {}],
      ];
      for (const [method, path, token, body] of writes) {
        const v = await configVersion(app);
        const audit = await count(`SELECT COUNT(*) AS n FROM admin_audit_log`);
        const ruleRows = await count(`SELECT COUNT(*) AS n FROM app_experience_rules`);
        const missing = await s.call(method, path, token, body, {}, true);
        assert.equal(missing.status, 400, `${method} ${path}`);
        assert.equal(missing.body.message, "expected_config_version_required");
        const stale = await s.call(method, path, token, { ...body, expectedConfigVersion: v - 1 });
        assert.equal(stale.status, 409, `${method} ${path}`);
        assert.equal(stale.body.message, "config_version_conflict");
        assert.equal(await configVersion(app), v, "rejected requests change nothing");
        assert.equal(await count(`SELECT COUNT(*) AS n FROM admin_audit_log`), audit, "rejected requests write no audit row");

        // The real request, then its retry (same body, same version) after a "lost response"
        const ok = await s.call(method, path, token, { ...body, expectedConfigVersion: v });
        assert.ok(ok.status === 200 || ok.status === 201, `${method} ${path}: ${ok.body?.message}`);
        const retry = await s.call(method, path, token, { ...body, expectedConfigVersion: v });
        assert.equal(retry.status, 409, `${method} ${path} retry`);
        assert.equal(retry.body.message, "config_version_conflict");
        assert.equal(await configVersion(app), v + 1, "exactly one increment");
        assert.equal(await count(`SELECT COUNT(*) AS n FROM admin_audit_log`), audit + 1, "exactly one audit row");
        const created = method === "POST" && path.endsWith("/rules") ? 1 : 0;
        assert.equal(await count(`SELECT COUNT(*) AS n FROM app_experience_rules`), ruleRows + created, "a retried create adds no second rule");
      }

      // Original and retry in flight together: the row lock + version check let exactly one apply
      const v = await configVersion(app);
      const body = { mode: "ANNOUNCEMENT", titleAr: "ا", titleEn: "A", bodyAr: "ن", bodyEn: "B", startsAt: "2031-01-01T00:00:00Z", expectedConfigVersion: v };
      const both = await Promise.all([1, 2, 3].map(() => s.call("POST", `/admin/app-experience/${app}/rules`, s.control.token, body)));
      assert.deepEqual(both.map((r) => r.status).sort(), [201, 409, 409]);
      assert.equal(await configVersion(app), v + 1);
    } finally {
      await s.close();
    }
  });

  // ---------------------------------------------------------------------------
  // Final review: public read / admin write race with the real Redis fence

  const redisUrl = process.env.MARKETING_TEST_REDIS_URL;
  test("delayed old snapshot write after the commit is refused by the fence (real MySQL + Redis)", { skip: !redisUrl && "set MARKETING_TEST_REDIS_URL too" }, async () => {
    const Redis = require("ioredis");
    const raw = new Redis(redisUrl);
    const cache = new RedisCache(redisUrl!);
    const app = "COURIER";
    const snapKey = `mem:${appConfigSnapshotKey(app as any)}`;
    await raw.del(snapKey, `${snapKey}:fence`);
    // The public read path pauses after loading its rows, when a gate is set
    let gate: Promise<void> | null = null;
    let reached: (() => void) | null = null;
    const s = await start({
      cache,
      publicRules: (real) => ({
        findLiveByAppKey: async (k, now) => {
          const rows = await real.findLiveByAppKey(k, now);
          if (gate) {
            reached?.();
            await gate;
          }
          return rows;
        },
      }),
    });
    const cachedVersion = async () => {
      const v = await raw.get(snapKey);
      return v ? JSON.parse(v).config.configVersion : null;
    };
    try {
      for (let i = 0; i < 40 && (await cache.ping().then(() => false, () => true)); i++) await new Promise((r) => setTimeout(r, 50));
      const before = await configVersion(app);

      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      const hit = new Promise<void>((r) => (reached = r));
      const pending = s.getPublic(`/public/app-config/${app}?platform=android&version=1.0.0`);
      await hit; // the reader holds rows of version `before`
      gate = null;
      const w = await s.call("PUT", `/admin/app-experience/${app}`, s.control.token, { latestVersionIos: `8.${before}.0` });
      assert.equal(w.status, 200, w.body?.message);
      assert.equal(w.body.data.cacheInvalidated, true);
      assert.equal(await raw.get(`${snapKey}:fence`), String(before + 1));
      release();
      const old = await pending;
      assert.equal(old.body.data.configVersion, before, "that request started before the commit");
      assert.equal(await cachedVersion(), null, "its old snapshot was not stored");

      const fresh = await s.getPublic(`/public/app-config/${app}`);
      assert.equal(fresh.body.data.configVersion, before + 1);
      assert.equal(await cachedVersion(), before + 1);
      const ttl = await raw.ttl(snapKey);
      assert.ok(ttl > 0 && ttl <= 30, "30 s snapshot TTL unchanged");

      // Many reads racing writes: afterwards Redis never holds an older version than MySQL
      for (let round = 0; round < 5; round++) {
        const reads = Array.from({ length: 15 }, () => s.getPublic(`/public/app-config/${app}?platform=ios&version=1.0.0`));
        const write = s.call("PUT", `/admin/app-experience/${app}`, s.control.token, { latestVersionAndroid: `9.${round}.0` });
        const all = await Promise.all([...reads, write]);
        assert.ok(all.every((r) => r.status === 200));
        const cached = await cachedVersion();
        const db = await configVersion(app);
        assert.ok(cached === null || cached === db, `round ${round}: Redis v${cached}, MySQL v${db}`);
      }
      // Other apps have no fence
      assert.equal(await raw.get(`mem:${appConfigSnapshotKey("CUSTOMER" as any)}:fence`), null);
    } finally {
      await s.close();
      await raw.del(snapKey, `${snapKey}:fence`);
      raw.disconnect();
      await cache.close();
    }
  });
});
