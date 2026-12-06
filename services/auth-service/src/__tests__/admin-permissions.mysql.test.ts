import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import * as mysql from "mysql2/promise";
import jwt from "jsonwebtoken";
import { AdminPermission, SEED_DATA } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { AdminPermissionRepository } from "../infrastructure/repositories/admin-permission.repository";
import { AdminPermissionService } from "../application/services/admin-permission.service";
import { validAuthEnv } from "./helpers/env";
import { runTs } from "./helpers/spawn";

// Real MySQL: a throwaway database (auth_it_*) created here and dropped afterwards.
// Run with AUTH_TEST_DB_HOST / _PORT / _USER / _PASSWORD; skipped otherwise.
const host = process.env.AUTH_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.AUTH_TEST_DB_PORT ?? 3306),
  user: process.env.AUTH_TEST_DB_USER ?? "root",
  password: process.env.AUTH_TEST_DB_PASSWORD ?? "",
};
const dbName = `auth_it_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const { APP_CONTROL, APP_EMERGENCY, ADMIN_PERMISSIONS_MANAGE } = AdminPermission;
const ALL = Object.values(AdminPermission);
const ctx = { ip: "10.0.0.1", userAgent: "it", correlationId: "corr-it" };

describe("admin permissions on MySQL", { skip: !host && "set AUTH_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  let db: Database;
  let repo: AdminPermissionRepository;
  let service: AdminPermissionService;
  const rows = async (sql: string, params: unknown[] = []) => (await conn.query<mysql.RowDataPacket[]>(sql, params))[0];
  const addUser = async (role = "ADMIN", isActive = true, id: string = randomUUID()) => {
    await conn.query(`INSERT INTO users (id, email, password_hash, role, is_active) VALUES (?, ?, 'x', ?, ?)`, [id, `${id}@it.test`, role, isActive]);
    return id;
  };
  const addSession = async (userId: string, opts: { expiresInMs?: number; revoked?: boolean } = {}) => {
    const id = randomUUID();
    await conn.query(
      `INSERT INTO sessions (id, user_id, device_id, refresh_token_hash, expires_at, revoked) VALUES (?, ?, ?, ?, FROM_UNIXTIME(?), ?)`,
      [id, userId, `dev-${id}`, randomUUID().replace(/-/g, "").padEnd(64, "0"), Math.floor((Date.now() + (opts.expiresInMs ?? 3_600_000)) / 1000), opts.revoked ?? false],
    );
    return id;
  };
  const give = (userId: string, ...perms: AdminPermission[]) =>
    Promise.all(perms.map((p) => conn.query(`INSERT INTO admin_permissions (user_id, permission) VALUES (?, ?)`, [userId, p])));

  before(async () => {
    conn = await mysql.createConnection({ ...dbConfig, multipleStatements: true });
    await conn.query(`CREATE DATABASE \`${dbName}\``);
    await conn.query(`USE \`${dbName}\``);
    const schema = fs.readFileSync(path.join(__dirname, "../infrastructure/database/schema.sql"), "utf8");
    for (const stmt of schema.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await conn.query(stmt);
    db = new Database({ ...dbConfig, database: dbName });
    repo = new AdminPermissionRepository(db);
    service = new AdminPermissionService(repo);
  });

  after(async () => {
    await db?.close();
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.end();
  });

  test("schema: both tables; ENUMs match the shared AdminPermission enum exactly; applying it again changes nothing", async () => {
    for (const table of ["admin_permissions", "admin_permission_audit"]) {
      const [col] = await rows(`SELECT column_type AS t FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = 'permission'`, [dbName, table]);
      const values = [...String(col.t).matchAll(/'([^']+)'/g)].map((m) => m[1]);
      assert.deepEqual(values.sort(), [...ALL].sort(), table);
    }
    const schema = fs.readFileSync(path.join(__dirname, "../infrastructure/database/schema.sql"), "utf8");
    for (const stmt of schema.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await conn.query(stmt);
  });

  test("constraints: one row per (admin, permission), unknown names refused, revoked_by needs revoked_at, SYSTEM audit has no actor, cascade on user delete", async () => {
    const u = await addUser();
    await give(u, APP_CONTROL);
    await assert.rejects(give(u, APP_CONTROL), /Duplicate entry/);
    await assert.rejects(conn.query(`INSERT INTO admin_permissions (user_id, permission) VALUES (?, 'SUPER_ADMIN')`, [u]));
    await assert.rejects(conn.query(`UPDATE admin_permissions SET revoked_by = ? WHERE user_id = ?`, [u, u]), /chk_admin_permissions_revoked/);
    await assert.rejects(
      conn.query(`INSERT INTO admin_permission_audit (id, actor_type, actor_user_id, target_user_id, permission, action, reason) VALUES (?, 'SYSTEM', ?, ?, 'APP_CONTROL', 'GRANT', 'r')`, [randomUUID(), u, u]),
      /chk_perm_audit_actor/,
    );
    await assert.rejects(
      conn.query(`INSERT INTO admin_permission_audit (id, actor_type, target_user_id, permission, action, reason) VALUES (?, 'ADMIN', ?, 'APP_CONTROL', 'GRANT', 'r')`, [randomUUID(), u]),
      /chk_perm_audit_actor/,
    );
    await conn.query(`DELETE FROM users WHERE id = ?`, [u]);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_permissions WHERE user_id = ?`, [u]))[0].n, 0);
  });

  test("seed: all permissions to the seed ADMIN, once, with SYSTEM audit rows; a revoked one stays revoked", async () => {
    const seed = await addUser("ADMIN", true, SEED_DATA.USERS.ADMIN);
    assert.deepEqual((await service.seedAll(seed)).sort(), [...ALL].sort());
    assert.deepEqual(await repo.listActive(seed), [...ALL].sort());
    const audit = await rows(`SELECT actor_type, actor_user_id, action FROM admin_permission_audit WHERE target_user_id = ?`, [seed]);
    assert.equal(audit.length, ALL.length);
    assert.ok(audit.every((a) => a.actor_type === "SYSTEM" && a.actor_user_id === null && a.action === "GRANT"));
    assert.deepEqual(await service.seedAll(seed), []);
    await conn.query(`UPDATE admin_permissions SET revoked_at = NOW() WHERE user_id = ? AND permission = 'APP_EMERGENCY'`, [seed]);
    assert.deepEqual(await service.seedAll(seed), []);
    assert.ok(!(await repo.listActive(seed)).includes(APP_EMERGENCY));
  });

  test("seed script (npm run db:seed:admin-permissions) on an existing database: idempotent", () => {
    const env = { ...validAuthEnv(), DB_HOST: dbConfig.host, DB_PORT: String(dbConfig.port), DB_USER: dbConfig.user, DB_PASSWORD: dbConfig.password, DB_NAME: dbName };
    const r = runTs("src/infrastructure/database/seed-admin-permissions.ts", [], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /nothing to grant/);
    assert.ok(!r.out.includes(dbConfig.password || "\u0000"), "no password in the output");
  });

  test("grant, revoke and checkAccess with real SQL; revoke ends every session", async () => {
    const mgr = await addUser();
    await give(mgr, ADMIN_PERMISSIONS_MANAGE);
    const target = await addUser();
    const s1 = await addSession(target);
    const s2 = await addSession(target);
    const s3 = await addSession(target);
    const old = await addSession(target, { revoked: true });

    const a = await service.grant({ actorUserId: mgr, targetUserId: target, permission: APP_CONTROL, reason: "r", context: ctx });
    assert.equal(a.grantedBy, mgr);
    assert.equal(await repo.checkAccess(target, s1, APP_CONTROL), "ok");
    assert.equal(await repo.checkAccess(target, s1, APP_EMERGENCY), "permission_missing");
    assert.equal(await repo.checkAccess(mgr, s1, APP_CONTROL), "session_invalid", "someone else's session");
    assert.equal(await repo.checkAccess(target, old, APP_CONTROL), "session_invalid");
    assert.equal(await repo.checkAccess(target, randomUUID(), APP_CONTROL), "session_invalid");

    const r = await service.revoke({ actorUserId: mgr, targetUserId: target, permission: APP_CONTROL, reason: "r", context: ctx });
    assert.equal(r.sessionsRevoked, 3);
    for (const s of [s1, s2, s3]) {
      const [row] = await rows(`SELECT revoked, revoked_reason FROM sessions WHERE id = ?`, [s]);
      assert.deepEqual([row.revoked, row.revoked_reason], [1, "permissions_revoked"]);
      assert.equal(await repo.checkAccess(target, s, null), "session_invalid");
    }
    const [perm] = await rows(`SELECT granted_by, revoked_by, revoked_at FROM admin_permissions WHERE user_id = ? AND permission = 'APP_CONTROL'`, [target]);
    assert.equal(perm.revoked_by, mgr);
    assert.ok(perm.revoked_at);
    const audit = await repo.listAudit(target, 10);
    assert.deepEqual(audit.map((x) => [x.action, x.actorUserId, x.sessionsRevoked, x.correlationId]), [["REVOKE", mgr, 3, "corr-it"], ["GRANT", mgr, 0, "corr-it"]]);

    // Re-grant reuses the row
    await service.grant({ actorUserId: mgr, targetUserId: target, permission: APP_CONTROL, reason: "back", context: ctx });
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_permissions WHERE user_id = ?`, [target]))[0].n, 1);
    assert.deepEqual(await repo.listActive(target), [APP_CONTROL]);
  });

  test("checkAccess: expired session, inactive or non-ADMIN user → session_invalid", async () => {
    const expiredOwner = await addUser();
    await give(expiredOwner, APP_CONTROL);
    assert.equal(await repo.checkAccess(expiredOwner, await addSession(expiredOwner, { expiresInMs: -1000 }), APP_CONTROL), "session_invalid");
    const inactive = await addUser("ADMIN", false);
    await give(inactive, APP_CONTROL);
    assert.equal(await repo.checkAccess(inactive, await addSession(inactive), APP_CONTROL), "session_invalid");
    const customer = await addUser("CUSTOMER");
    await give(customer, APP_CONTROL);
    assert.equal(await repo.checkAccess(customer, await addSession(customer), APP_CONTROL), "session_invalid");
  });

  test("internal check (checkForService): decision from real auth_db state, identity from the verified token only", async () => {
    const secret = process.env.JWT_ACCESS_SECRET!;
    const tokenFor = (userId: string, sessionId: string, role = "ADMIN") =>
      jwt.sign({ userId, email: "x@it.test", role, sessionId, perms: ALL }, secret, { expiresIn: "5m" });
    const a = await addUser();
    await give(a, APP_CONTROL);
    const s = await addSession(a);
    const t = tokenFor(a, s);
    assert.deepEqual(await service.checkForService("marketing", t, APP_CONTROL, secret), { decision: "ok", userId: a, sessionId: s, permission: APP_CONTROL });
    // The token claims every permission; the DB holds only APP_CONTROL
    assert.equal((await service.checkForService("marketing", t, APP_EMERGENCY, secret)).decision, "permission_missing");
    await conn.query(`UPDATE sessions SET revoked = TRUE WHERE id = ?`, [s]);
    assert.equal((await service.checkForService("marketing", t, APP_CONTROL, secret)).decision, "session_invalid");
    // DB role CUSTOMER, token says ADMIN
    const c = await addUser("CUSTOMER");
    await give(c, APP_CONTROL);
    assert.equal((await service.checkForService("marketing", tokenFor(c, await addSession(c)), APP_CONTROL, secret)).decision, "session_invalid");
    assert.equal((await service.checkForService("marketing", tokenFor(a, s), APP_CONTROL, "another-secret-of-enough-length-123456")).decision, "token_invalid");
    await assert.rejects(service.checkForService("marketing", t, ADMIN_PERMISSIONS_MANAGE, secret), /permission_not_checkable/);
    await assert.rejects(service.checkForService("order", t, APP_CONTROL, secret), /permission_not_checkable/);
  });

  test("audit failure rolls back the permission change and the session revocation", async () => {
    const mgr = await addUser();
    await give(mgr, ADMIN_PERMISSIONS_MANAGE);
    const target = await addUser();
    await give(target, APP_CONTROL);
    const s = await addSession(target);
    const auditBefore = (await rows(`SELECT COUNT(*) AS n FROM admin_permission_audit`))[0].n;

    await conn.query(`RENAME TABLE admin_permission_audit TO admin_permission_audit_away`);
    try {
      await assert.rejects(service.revoke({ actorUserId: mgr, targetUserId: target, permission: APP_CONTROL, reason: "r", context: ctx }), /admin_permission_audit/);
      await assert.rejects(service.grant({ actorUserId: mgr, targetUserId: target, permission: APP_EMERGENCY, reason: "r", context: ctx }), /admin_permission_audit/);
    } finally {
      await conn.query(`RENAME TABLE admin_permission_audit_away TO admin_permission_audit`);
    }
    assert.deepEqual(await repo.listActive(target), [APP_CONTROL]);
    assert.equal((await rows(`SELECT revoked FROM sessions WHERE id = ?`, [s]))[0].revoked, 0);
    assert.equal(await repo.checkAccess(target, s, APP_CONTROL), "ok");
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_permission_audit`))[0].n, auditBefore);
  });

  test("concurrent revokes between the last two managers: exactly one wins, one manager remains", async () => {
    // Fresh state: only these two hold ADMIN_PERMISSIONS_MANAGE
    await conn.query(`UPDATE admin_permissions SET revoked_at = NOW() WHERE permission = 'ADMIN_PERMISSIONS_MANAGE' AND revoked_at IS NULL`);
    const a = await addUser();
    const b = await addUser();
    await give(a, ADMIN_PERMISSIONS_MANAGE);
    await give(b, ADMIN_PERMISSIONS_MANAGE);
    for (let round = 0; round < 3; round++) {
      const results = await Promise.allSettled([
        service.revoke({ actorUserId: a, targetUserId: b, permission: ADMIN_PERMISSIONS_MANAGE, reason: "r", context: ctx }),
        service.revoke({ actorUserId: b, targetUserId: a, permission: ADMIN_PERMISSIONS_MANAGE, reason: "r", context: ctx }),
      ]);
      const ok = results.filter((r) => r.status === "fulfilled").length;
      assert.equal(ok, 1, JSON.stringify(results.map((r) => (r.status === "rejected" ? (r.reason as any).message : "ok"))));
      for (const r of results) if (r.status === "rejected") assert.match((r.reason as any).message, /insufficient_permissions|last_permission_manager|concurrent_modification/);
      const holders = await rows(`SELECT user_id FROM admin_permissions WHERE permission = 'ADMIN_PERMISSIONS_MANAGE' AND revoked_at IS NULL`);
      assert.equal(holders.length, 1);
      // Restore both for the next round
      await conn.query(`UPDATE admin_permissions SET revoked_at = NULL, revoked_by = NULL WHERE user_id IN (?, ?) AND permission = 'ADMIN_PERMISSIONS_MANAGE'`, [a, b]);
    }
  });
});
