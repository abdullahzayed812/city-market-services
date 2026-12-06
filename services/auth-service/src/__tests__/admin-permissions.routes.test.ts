import "./helpers/env";

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import * as bcrypt from "bcrypt";
import { AdminPermission, SEED_DATA, UserRole } from "@city-market/shared";
import { authenticate, correlation, errorHandler, requirePermission } from "@city-market/shared/node";
import { AuthService } from "../application/services/auth.service";
import { AdminPermissionService } from "../application/services/admin-permission.service";
import { AuthController } from "../presentation/controllers/auth.controller";
import { AdminPermissionController } from "../presentation/controllers/admin-permission.controller";
import { InternalPermissionController, PERMISSION_CHECK_CALLER } from "../presentation/controllers/internal-permission.controller";
import { createAuthRoutes } from "../presentation/routes/auth.routes";
import { config } from "../config/env";
import { MemoryPermissionRepository, MemorySessionRepository, MemoryUserRepository } from "./helpers/memory-repos";

// MEM P1-02 end to end: real login/refresh, real token issuance, real authenticate +
// requirePermission + verifier, through Express; only the repositories are in memory.

const { APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE, ADMIN_PERMISSIONS_MANAGE } = AdminPermission;
const ALL = Object.values(AdminPermission);
const PASSWORD = "correct horse battery staple";
let PASSWORD_HASH = "";

let users: MemoryUserRepository;
let sessions: MemorySessionRepository;
let perms: MemoryPermissionRepository;
let authService: AuthService;
let permissionService: AdminPermissionService;
let base = "";
let server: ReturnType<express.Express["listen"]>;

type Res = { status: number; body: any; headers: Headers };
const call = async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> => {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, headers: res.headers };
};

const claims = (token: string) => jwt.decode(token) as any;
// Payload of a token without its timing claims, for re-signing
const bare = (c: any) => {
  const { iat: _i, exp: _e, ...rest } = c;
  return rest;
};

const login = async (email: string, deviceId = `dev-${randomUUID()}`) => {
  const r = await call("POST", "/login", { body: { email, password: PASSWORD, deviceId } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { access: r.body.data.accessToken as string, refresh: r.body.data.refreshToken as string, deviceId };
};
const refresh = (refreshToken: string, deviceId: string) => call("POST", "/refresh", { body: { refreshToken, deviceId } });

const admin = (...p: AdminPermission[]) => {
  const u = users.add(UserRole.ADMIN, { passwordHash: PASSWORD_HASH });
  perms.give(u.id, ...p);
  return u;
};
const userOf = (role: UserRole) => users.add(role, { passwordHash: PASSWORD_HASH });

const grant = (token: string, targetId: string, permission: unknown, reason: unknown = "needed for the release", headers: Record<string, string> = {}) =>
  call("POST", `/admin/users/${targetId}/permissions`, { token, body: { permission, reason }, headers });
const revoke = (token: string, targetId: string, permission: string, reason: unknown = "no longer on the team") =>
  call("DELETE", `/admin/users/${targetId}/permissions/${permission}`, { token, body: { reason } });

const serviceToken = async (scope: string) => {
  const c = config.registeredServiceClients.find((x) => x.scope === scope)!;
  return (await authService.issueServiceToken(c.clientId, c.clientSecret)).access_token;
};

beforeEach(async () => {
  PASSWORD_HASH ||= await bcrypt.hash(PASSWORD, 4);
  users = new MemoryUserRepository();
  sessions = new MemorySessionRepository();
  perms = new MemoryPermissionRepository(users, sessions);
  authService = new AuthService(users, sessions, perms);
  permissionService = new AdminPermissionService(perms);
  const app = express();
  app.use(correlation);
  app.use(express.json());
  const marketingClient = config.registeredServiceClients.find((c) => c.clientId === PERMISSION_CHECK_CALLER.clientId && c.scope === "marketing")!;
  app.use(
    "/",
    createAuthRoutes(new AuthController(authService), {
      controller: new AdminPermissionController(permissionService),
      verifier: permissionService.verifier,
      internal: {
        controller: new InternalPermissionController(permissionService, process.env.JWT_ACCESS_SECRET!),
        caller: { clientId: marketingClient.clientId, scope: marketingClient.scope },
      },
    }),
  );
  // Stand-ins for future P1-06 routes, guarded exactly as they will be
  for (const p of [APP_CONTROL, APP_EMERGENCY]) {
    app.get(`/probe/${p}`, authenticate, requirePermission(p, permissionService.verifier), (_req, res) => res.json({ ok: p }));
  }
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

describe("tokens: the perms claim", () => {
  test("login: an ADMIN's token carries exactly its current permissions, sorted", async () => {
    const a = admin(APP_EMERGENCY, APP_CONTROL);
    const { access } = await login(a.email);
    assert.deepEqual(claims(access).perms, [APP_CONTROL, APP_EMERGENCY]);
  });

  test("a new ADMIN has no permissions: created through /register by admin-service → perms []", async () => {
    const email = `new-admin-${randomUUID()}@citymarket.test`;
    const r = await call("POST", "/register", { token: await serviceToken("admin"), body: { email, password: PASSWORD, role: "ADMIN", deviceId: "d1" } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(claims(r.body.data.accessToken).perms, []);
    const id = r.body.data.user.id;
    assert.deepEqual(await perms.listActive(id), []);
    const me = await call("GET", "/admin/permissions/me", { token: r.body.data.accessToken });
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.data.permissions, []);
    assert.deepEqual(me.body.data.available, ALL);
  });

  test("ordinary users' tokens are unchanged: no perms claim at all", async () => {
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
      const u = userOf(role);
      perms.give(u.id, APP_CONTROL); // even a stray row in the table is ignored for non-ADMINs
      const c = claims((await login(u.email)).access);
      assert.deepEqual(Object.keys(c).sort(), ["email", "exp", "iat", "role", "sessionId", "userId"], role);
    }
  });

  test("service tokens never carry permissions", async () => {
    const c = claims(await serviceToken("admin"));
    assert.equal(c.perms, undefined);
    assert.equal(c.userId, undefined);
    assert.equal(c.role, undefined);
  });

  test("refresh reads auth_db again: a grant made after login appears in the refreshed token", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin();
    const t = await login(target.email);
    assert.deepEqual(claims(t.access).perms, []);
    const m = await login(mgr.email);
    assert.equal((await grant(m.access, target.id, APP_CONTROL)).status, 201);
    const r = await refresh(t.refresh, t.deviceId);
    assert.equal(r.status, 200);
    assert.deepEqual(claims(r.body.data.accessToken).perms, [APP_CONTROL]);
    assert.equal(sessions.sessions.get(claims(t.access).sessionId)!.revoked, false, "a grant revokes no session");
  });

  test("login fails closed when permissions can't be read", async () => {
    const a = admin(APP_CONTROL);
    perms.failReads = true;
    const r = await call("POST", "/login", { body: { email: a.email, password: PASSWORD, deviceId: "d" } });
    assert.equal(r.status, 500);
    assert.equal(r.body.data, undefined);
  });
});

describe("requirePermission with the real verifier", () => {
  test("APP_CONTROL and APP_EMERGENCY are independent; MARKETING_APPROVE grants neither", async () => {
    const control = await login(admin(APP_CONTROL).email);
    const emergency = await login(admin(APP_EMERGENCY).email);
    const approve = await login(admin(MARKETING_APPROVE).email);
    assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: control.access })).status, 200);
    assert.equal((await call("GET", `/probe/${APP_EMERGENCY}`, { token: control.access })).status, 403);
    assert.equal((await call("GET", `/probe/${APP_EMERGENCY}`, { token: emergency.access })).status, 200);
    assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: emergency.access })).status, 403);
    for (const p of [APP_CONTROL, APP_EMERGENCY]) assert.equal((await call("GET", `/probe/${p}`, { token: approve.access })).status, 403);
  });

  test("USER tokens never pass, even with a validly signed perms claim", async () => {
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
      const u = userOf(role);
      const { access } = await login(u.email);
      const forged = jwt.sign({ ...bare(claims(access)), perms: ALL }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
      assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: forged })).status, 403, role);
      assert.equal((await call("GET", `/admin/users/${u.id}/permissions`, { token: forged })).status, 403, role);
    }
  });

  test("service tokens never pass a permission check, whatever their scope", async () => {
    for (const scope of ["admin", "order", "delivery", "marketing"]) {
      const t = await serviceToken(scope);
      assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: t })).status, 403, scope);
      assert.equal((await grant(t, admin().id, APP_CONTROL)).status, 403, scope);
      assert.equal((await call("GET", "/admin/permissions/me", { token: t })).status, 403, scope);
    }
    // A service-shaped token signed with the USER key is not a service token (and vice versa)
    const crossed = jwt.sign({ sub: "admin-service-id", scope: "admin", iss: "auth-service" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
    assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: crossed })).status, 401);
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    const userAsService = jwt.sign({ ...bare(claims(access)) }, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: "5m" });
    assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: userAsService })).status, 401);
  });

  test("a stale claim fails closed: claim says yes, auth_db says no → 401 stale_permission_claim", async () => {
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    perms.rows.get(`${a.id}|${APP_CONTROL}`)!.revokedAt = new Date(); // revoked behind the token's back
    const r = await call("GET", `/probe/${APP_CONTROL}`, { token: access });
    assert.deepEqual([r.status, r.body.message], [401, "stale_permission_claim"]);
  });

  test("malformed or missing claims fail closed (401), never partly trusted", async () => {
    const a = admin(APP_CONTROL, ADMIN_PERMISSIONS_MANAGE);
    const base = claims((await login(a.email)).access);
    for (const p of [undefined, "APP_CONTROL", ["APP_CONTROL", "GOD"], ["app_control"], [APP_CONTROL, APP_CONTROL], {}]) {
      const t = jwt.sign({ ...bare(base), perms: p }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
      const r = await call("GET", `/probe/${APP_CONTROL}`, { token: t });
      assert.deepEqual([r.status, r.body.message], [401, "invalid_permission_claim"], JSON.stringify(p));
    }
  });

  test("verification errors fail closed → 503", async () => {
    const { access } = await login(admin(APP_CONTROL).email);
    perms.failReads = true;
    const r = await call("GET", `/probe/${APP_CONTROL}`, { token: access });
    assert.deepEqual([r.status, r.body.message], [503, "permission_check_unavailable"]);
  });

  test("a deactivated ADMIN's still-valid token is refused", async () => {
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    users.users.get(a.id)!.isActive = false;
    assert.deepEqual((await call("GET", `/probe/${APP_CONTROL}`, { token: access })).body.message, "session_revoked");
  });
});

describe("permission management: who may do what", () => {
  test("unauthenticated, non-admin, admin without ADMIN_PERMISSIONS_MANAGE → refused, nothing changes", async () => {
    const target = admin();
    assert.equal((await grant("", target.id, APP_CONTROL)).status, 401);
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
      assert.equal((await grant((await login(userOf(role).email)).access, target.id, APP_CONTROL)).status, 403, role);
    }
    for (const p of [APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE]) {
      const t = (await login(admin(p).email)).access;
      assert.equal((await grant(t, target.id, APP_CONTROL)).status, 403, p);
      assert.equal((await revoke(t, target.id, APP_CONTROL)).status, 403, p);
      assert.equal((await call("GET", `/admin/users/${target.id}/permissions`, { token: t })).status, 403, p);
      assert.equal((await call("GET", `/admin/users/${target.id}/permissions/audit`, { token: t })).status, 403, p);
    }
    assert.deepEqual(await perms.listActive(target.id), []);
    assert.equal(perms.audit.length, 0);
  });

  test("no self-escalation: nobody can grant to themselves; body/query/header claims are ignored", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const m = await login(mgr.email);
    const r = await grant(m.access, mgr.id, APP_EMERGENCY);
    assert.deepEqual([r.status, r.body.message], [403, "self_permission_grant_forbidden"]);

    // An ADMIN without the permission tries every way of claiming it
    const plain = admin();
    const p = await login(plain.email);
    const attempt = await call("POST", `/admin/users/${plain.id}/permissions?perms=ADMIN_PERMISSIONS_MANAGE&role=ADMIN`, {
      token: p.access,
      body: { permission: APP_CONTROL, reason: "x", perms: ALL, role: "ADMIN", actorUserId: mgr.id },
      headers: { "x-permissions": ALL.join(","), "x-user-role": "ADMIN", "x-user-id": mgr.id },
    });
    assert.equal(attempt.status, 403);
    assert.deepEqual(await perms.listActive(plain.id), []);
    assert.deepEqual(await perms.listActive(mgr.id), [ADMIN_PERMISSIONS_MANAGE]);
  });

  test("grant: validation of permission, reason, target", async () => {
    const m = (await login(admin(ADMIN_PERMISSIONS_MANAGE).email)).access;
    const target = admin();
    for (const bad of ["SUPER_ADMIN", "app_control", "*", "", null, 3, ["APP_CONTROL"]]) {
      assert.deepEqual([(await grant(m, target.id, bad)).status, (await grant(m, target.id, bad)).body.message], [400, "invalid_permission"], String(bad));
    }
    assert.equal((await grant(m, target.id, APP_CONTROL, "   ")).body.message, "reason_required");
    assert.equal((await grant(m, target.id, APP_CONTROL, null)).body.message, "reason_required");
    assert.equal((await grant(m, target.id, APP_CONTROL, "x".repeat(501))).body.message, "reason_too_long");
    assert.deepEqual([(await grant(m, randomUUID(), APP_CONTROL)).status, (await grant(m, randomUUID(), APP_CONTROL)).body.message], [404, "user_not_found"]);
    assert.equal((await grant(m, "bad id!", APP_CONTROL)).body.message, "invalid_user_id");
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
      assert.deepEqual((await grant(m, userOf(role).id, APP_CONTROL)).body.message, "target_not_admin", role);
    }
    const inactive = admin();
    users.users.get(inactive.id)!.isActive = false;
    assert.equal((await grant(m, inactive.id, APP_CONTROL)).body.message, "target_inactive");
    assert.equal(perms.audit.length, 0, "nothing audited for refused requests");
  });

  test("grant: duplicate → 409; re-grant after revoke works", async () => {
    const mgrA = admin(ADMIN_PERMISSIONS_MANAGE);
    const m = (await login(mgrA.email)).access;
    const target = admin();
    assert.equal((await grant(m, target.id, APP_CONTROL)).status, 201);
    const dup = await grant(m, target.id, APP_CONTROL);
    assert.deepEqual([dup.status, dup.body.message], [409, "permission_already_granted"]);
    assert.equal((await revoke(m, target.id, APP_CONTROL)).status, 200);
    assert.equal((await grant(m, target.id, APP_CONTROL)).status, 201);
    assert.deepEqual(perms.audit.map((a) => a.action), ["GRANT", "REVOKE", "GRANT"]);
  });

  test("revoke: not granted → 409; unknown permission → 400; last manager can't be removed; self-revoke otherwise allowed", async () => {
    const a = admin(ADMIN_PERMISSIONS_MANAGE);
    const ta = await login(a.email);
    const target = admin();
    assert.deepEqual((await revoke(ta.access, target.id, APP_CONTROL)).body.message, "permission_not_granted");
    assert.deepEqual((await revoke(ta.access, target.id, "NOT_A_PERMISSION")).body.message, "invalid_permission");
    const last = await revoke(ta.access, a.id, ADMIN_PERMISSIONS_MANAGE);
    assert.deepEqual([last.status, last.body.message], [409, "last_permission_manager"]);

    // With a second manager, A may give up its own
    const b = admin(ADMIN_PERMISSIONS_MANAGE);
    const self = await revoke(ta.access, a.id, ADMIN_PERMISSIONS_MANAGE);
    assert.equal(self.status, 200);
    // ...and B, now the last one, can't be removed by anyone
    const tb = await login(b.email);
    assert.equal((await revoke(tb.access, b.id, ADMIN_PERMISSIONS_MANAGE)).body.message, "last_permission_manager");
  });

  test("an inactive or non-ADMIN holder doesn't count as a manager", async () => {
    const a = admin(ADMIN_PERMISSIONS_MANAGE);
    const ghost = admin(ADMIN_PERMISSIONS_MANAGE);
    users.users.get(ghost.id)!.isActive = false;
    const ta = await login(a.email);
    assert.equal((await revoke(ta.access, a.id, ADMIN_PERMISSIONS_MANAGE)).body.message, "last_permission_manager");
  });
});

describe("revocation ends every session", () => {
  test("all sessions/devices revoked; old access tokens refused at once; refresh can't restore", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin(APP_CONTROL, APP_EMERGENCY);
    const first = await login(target.email, "phone");
    const firstSession = claims(first.access).sessionId;
    // A second live device (login is single-device, so add it the way a race would leave it)
    sessions.sessions.get(firstSession)!.revoked = false;
    const second = await login(target.email, "laptop");
    sessions.sessions.get(firstSession)!.revoked = false;
    sessions.sessions.get(firstSession)!.revokedReason = null;
    const live = [...sessions.sessions.values()].filter((s) => s.userId === target.id && !s.revoked);
    assert.equal(live.length, 2);
    for (const t of [first, second]) assert.equal((await call("GET", `/probe/${APP_EMERGENCY}`, { token: t.access })).status, 200);

    const m = await login(mgr.email);
    const r = await revoke(m.access, target.id, APP_EMERGENCY, "  left the on-call rota  ");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { permission: APP_EMERGENCY, sessionsRevoked: 2 });

    for (const s of sessions.sessions.values()) if (s.userId === target.id) assert.deepEqual([s.revoked, s.revokedReason], [true, "permissions_revoked"]);
    for (const t of [first, second]) {
      // The JWTs are still unexpired; the verifier refuses them anyway, for every permission
      for (const p of [APP_EMERGENCY, APP_CONTROL]) {
        const x = await call("GET", `/probe/${p}`, { token: t.access });
        assert.deepEqual([x.status, x.body.message], [401, "session_revoked"]);
      }
      const rf = await refresh(t.refresh, t.deviceId);
      assert.equal(rf.status, 401);
    }
    // A fresh login gets only what is left
    const again = await login(target.email);
    assert.deepEqual(claims(again.access).perms, [APP_CONTROL]);
    assert.equal((await call("GET", `/probe/${APP_EMERGENCY}`, { token: again.access })).status, 403);
    // The manager's own session is untouched
    assert.equal((await call("GET", `/admin/users/${target.id}/permissions`, { token: m.access })).status, 200);
  });

  test("the revoking manager loses nothing; a self-revoke ends the actor's own sessions too", async () => {
    const a = admin(ADMIN_PERMISSIONS_MANAGE, APP_CONTROL);
    admin(ADMIN_PERMISSIONS_MANAGE);
    const ta = await login(a.email);
    assert.equal((await revoke(ta.access, a.id, APP_CONTROL)).status, 200);
    assert.equal((await call("GET", `/admin/users/${a.id}/permissions`, { token: ta.access })).body.message, "session_revoked");
  });
});

describe("audit", () => {
  test("grant and revoke rows: actor, target, permission, action, trimmed reason, sessions, ip, user agent, correlation id", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin();
    const m = (await login(mgr.email)).access;
    await grant(m, target.id, APP_CONTROL, "  release 2.1  ", { "x-correlation-id": "corr-123", "user-agent": "AdminWeb/1.0" });
    await login(target.email);
    await call("DELETE", `/admin/users/${target.id}/permissions/${APP_CONTROL}`, { token: m, body: { reason: "done" }, headers: { "x-correlation-id": "bad id with spaces" } });
    const [g, r] = perms.audit;
    assert.equal(g.actorType, "ADMIN");
    assert.equal(g.actorUserId, mgr.id);
    assert.equal(g.targetUserId, target.id);
    assert.equal(g.permission, APP_CONTROL);
    assert.equal(g.action, "GRANT");
    assert.equal(g.reason, "release 2.1");
    assert.equal(g.sessionsRevoked, 0);
    assert.equal(g.correlationId, "corr-123");
    assert.equal(g.userAgent, "AdminWeb/1.0");
    assert.ok(g.ip);
    assert.ok(g.createdAt instanceof Date);
    assert.deepEqual([r.action, r.sessionsRevoked, r.correlationId === null || /^[A-Za-z0-9._:-]+$/.test(r.correlationId)], ["REVOKE", 1, true]);
    const serialized = JSON.stringify(perms.audit);
    assert.ok(!serialized.includes("Bearer") && !serialized.includes(m), "no token in the audit trail");

    const list = await call("GET", `/admin/users/${target.id}/permissions/audit?limit=10`, { token: m });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data.map((x: any) => x.action), ["REVOKE", "GRANT"]);
    assert.equal((await call("GET", `/admin/users/${target.id}/permissions/audit?limit=0`, { token: m })).body.message, "invalid_limit");
    assert.equal((await call("GET", `/admin/users/${target.id}/permissions/audit?limit=abc`, { token: m })).body.message, "invalid_limit");
  });

  test("audit failure rolls the whole change back (permission and sessions), and the request fails", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin(APP_CONTROL);
    const m = (await login(mgr.email)).access;
    const t = await login(target.email);
    perms.failAudit = true;

    const g = await grant(m, target.id, APP_EMERGENCY);
    assert.equal(g.status, 500);
    assert.deepEqual(await perms.listActive(target.id), [APP_CONTROL]);

    const r = await revoke(m, target.id, APP_CONTROL);
    assert.equal(r.status, 500);
    assert.deepEqual(await perms.listActive(target.id), [APP_CONTROL], "permission still held");
    assert.equal(sessions.sessions.get(claims(t.access).sessionId)!.revoked, false, "session revocation rolled back too");
    assert.equal(perms.audit.length, 0);
    assert.equal((await call("GET", `/probe/${APP_CONTROL}`, { token: t.access })).status, 200);
  });
});

describe("listing", () => {
  test("GET /admin/users/:id/permissions shows active assignments with grantor; /me reads auth_db, not the token", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin(APP_CONTROL);
    const m = await login(mgr.email);
    await grant(m.access, target.id, APP_EMERGENCY);
    const r = await call("GET", `/admin/users/${target.id}/permissions`, { token: m.access });
    assert.deepEqual(r.body.data.permissions.map((p: any) => [p.permission, p.grantedBy]), [[APP_CONTROL, null], [APP_EMERGENCY, mgr.id]]);

    const t = await login(target.email);
    perms.give(target.id, MARKETING_APPROVE); // changed after the token was issued
    const me = await call("GET", "/admin/permissions/me", { token: t.access });
    assert.deepEqual(me.body.data.permissions, [APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE].sort());
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR]) {
      assert.equal((await call("GET", "/admin/permissions/me", { token: (await login(userOf(role).email)).access })).status, 403);
    }
  });
});

describe("seed", () => {
  test("the seed ADMIN gets every permission, idempotently, audited as SYSTEM; revoked ones stay revoked", async () => {
    const seed = users.add(UserRole.ADMIN, { id: SEED_DATA.USERS.ADMIN, passwordHash: PASSWORD_HASH });
    const other = admin();
    assert.deepEqual((await permissionService.seedAll(seed.id)).sort(), [...ALL].sort());
    assert.deepEqual(await perms.listActive(seed.id), [...ALL].sort());
    assert.equal(perms.audit.length, ALL.length);
    assert.ok(perms.audit.every((a) => a.actorType === "SYSTEM" && a.actorUserId === null && a.action === "GRANT"));

    assert.deepEqual(await permissionService.seedAll(seed.id), [], "second run grants nothing");
    assert.equal(perms.audit.length, ALL.length);

    // An administrator revokes one; re-seeding must not undo it
    perms.rows.get(`${seed.id}|${APP_EMERGENCY}`)!.revokedAt = new Date();
    assert.deepEqual(await permissionService.seedAll(seed.id), []);
    assert.ok(!(await perms.listActive(seed.id)).includes(APP_EMERGENCY));

    assert.deepEqual(await perms.listActive(other.id), [], "no other ADMIN is touched");
    assert.deepEqual(claims((await login(seed.email)).access).perms.length, ALL.length - 1);
  });

  test("seeding does nothing when the seed account is missing, inactive or not an ADMIN", async () => {
    assert.deepEqual(await permissionService.seedAll(SEED_DATA.USERS.ADMIN), []);
    const c = users.add(UserRole.CUSTOMER, { id: SEED_DATA.USERS.ADMIN });
    assert.deepEqual(await permissionService.seedAll(c.id), []);
    users.users.set(c.id, { ...c, role: UserRole.ADMIN, isActive: false });
    assert.deepEqual(await permissionService.seedAll(c.id), []);
    assert.equal(perms.audit.length, 0);
  });
});

describe("concurrency", () => {
  test("two managers revoking each other at once: the last-manager rule still holds", async () => {
    const a = admin(ADMIN_PERMISSIONS_MANAGE);
    const b = admin(ADMIN_PERMISSIONS_MANAGE);
    const [ta, tb] = [await login(a.email), await login(b.email)];
    const [ra, rb] = await Promise.all([revoke(ta.access, b.id, ADMIN_PERMISSIONS_MANAGE), revoke(tb.access, a.id, ADMIN_PERMISSIONS_MANAGE)]);
    const statuses = [ra.status, rb.status].sort();
    assert.deepEqual(statuses[0], 200);
    assert.ok([401, 403, 409].includes(statuses[1]), String(statuses));
    const holders = [a, b].filter((u) => perms.rows.get(`${u.id}|${ADMIN_PERMISSIONS_MANAGE}`)!.revokedAt === null);
    assert.equal(holders.length, 1);
  });
});

// ---------------------------------------------------------------------------
// POST /internal/admin-permissions/check (P1-06 prerequisite)

describe("internal permission check: caller", () => {
  const check = (callerToken: string | undefined, body: unknown) =>
    call("POST", "/internal/admin-permissions/check", { token: callerToken, body });

  test("only the registered marketing-service client (exact id AND scope) is served", async () => {
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    const ok = await check(await serviceToken("marketing"), { accessToken: access, permission: APP_CONTROL });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");

    assert.equal((await check(undefined, { accessToken: access, permission: APP_CONTROL })).status, 401);
    // Every other registered service
    for (const scope of ["admin", "order", "delivery", "websocket", "rating", "payment", "catalog", "notification", "vendor"]) {
      const c = config.registeredServiceClients.find((x) => x.scope === scope);
      if (!c) continue;
      const r = await check(await serviceToken(scope), { accessToken: access, permission: APP_CONTROL });
      assert.equal(r.status, 403, scope);
      assert.equal(r.body.data, undefined);
    }
    // A user token as the caller, even the ADMIN's own token
    assert.equal((await check(access, { accessToken: access, permission: APP_CONTROL })).status, 403);
  });

  test("right scope with another client id, or the right id with another scope → 403 (validly signed)", async () => {
    const { access } = await login(admin(APP_CONTROL).email);
    const sign = (sub: string, scope: string) =>
      jwt.sign({ sub, scope, iss: "auth-service" }, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: "5m", audience: "city-market-services", jwtid: randomUUID() });
    for (const [sub, scope] of [["evil-service-id", "marketing"], ["order-service-id", "marketing"], ["marketing-service-id", "order"], ["marketing-service-id", "marketing "], ["MARKETING-SERVICE-ID", "marketing"]]) {
      const r = await check(sign(sub, scope), { accessToken: access, permission: APP_CONTROL });
      assert.equal(r.status, 403, `${sub}/${scope}`);
    }
    // Same claims signed with the USER key: not a service token at all
    const userKeyed = jwt.sign({ sub: "marketing-service-id", scope: "marketing", iss: "auth-service" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
    assert.equal((await check(userKeyed, { accessToken: access, permission: APP_CONTROL })).status, 401);
  });
});

describe("internal permission check: verdicts", () => {
  const check = async (body: unknown) => call("POST", "/internal/admin-permissions/check", { token: await serviceToken("marketing"), body });

  test("ok echoes the identity taken from the verified token", async () => {
    const a = admin(APP_CONTROL, APP_EMERGENCY);
    const { access } = await login(a.email);
    const r = await check({ accessToken: access, permission: APP_EMERGENCY });
    assert.deepEqual(r.body.data, { decision: "ok", userId: a.id, sessionId: claims(access).sessionId, permission: APP_EMERGENCY });
  });

  test("identity and permissions come only from the token and auth_db: smuggled fields are ignored", async () => {
    const victim = admin(APP_EMERGENCY);
    await login(victim.email);
    const attacker = admin(APP_CONTROL);
    const { access } = await login(attacker.email);
    const r = await call("POST", "/internal/admin-permissions/check?userId=" + victim.id, {
      token: await serviceToken("marketing"),
      body: { accessToken: access, permission: APP_EMERGENCY, userId: victim.id, sessionId: "x", role: "ADMIN", perms: ALL },
      headers: { "x-user-id": victim.id, "x-user-role": "ADMIN", "x-permissions": ALL.join(",") },
    });
    assert.equal(r.body.data.decision, "permission_missing");
    assert.equal(r.body.data.userId, attacker.id);
  });

  test("the token's role/perms claims don't decide; auth_db does (revoked behind the token → permission_missing)", async () => {
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    perms.rows.get(`${a.id}|${APP_CONTROL}`)!.revokedAt = new Date();
    assert.equal((await check({ accessToken: access, permission: APP_CONTROL })).body.data.decision, "permission_missing");
    // A validly signed token claiming a permission the DB never granted
    const inflated = jwt.sign({ ...bare(claims(access)), perms: ALL }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
    assert.equal((await check({ accessToken: inflated, permission: APP_EMERGENCY })).body.data.decision, "permission_missing");
  });

  test("session_invalid: revoked (all devices after a revoke), someone else's session, inactive, or DB role not ADMIN", async () => {
    const mgr = admin(ADMIN_PERMISSIONS_MANAGE);
    const target = admin(APP_CONTROL, APP_EMERGENCY);
    const t = await login(target.email);
    const m = await login(mgr.email);
    await revoke(m.access, target.id, APP_EMERGENCY);
    assert.equal((await check({ accessToken: t.access, permission: APP_CONTROL })).body.data.decision, "session_invalid");

    const other = admin(APP_CONTROL);
    const o = await login(other.email);
    const mixed = jwt.sign({ ...bare(claims(o.access)), sessionId: claims(m.access).sessionId }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
    assert.equal((await check({ accessToken: mixed, permission: APP_CONTROL })).body.data.decision, "session_invalid");

    users.users.get(other.id)!.isActive = false;
    assert.equal((await check({ accessToken: o.access, permission: APP_CONTROL })).body.data.decision, "session_invalid");

    const demoted = admin(APP_CONTROL);
    const d = await login(demoted.email);
    users.users.get(demoted.id)!.role = UserRole.CUSTOMER; // token still says ADMIN
    assert.equal((await check({ accessToken: d.access, permission: APP_CONTROL })).body.data.decision, "session_invalid");
  });

  test("token_invalid: bad signature, expired, alg none/HS512, service-key signed, a service token, missing claims, service claims", async () => {
    const a = admin(APP_CONTROL);
    const { access } = await login(a.email);
    const c = bare(claims(access));
    const secret = process.env.JWT_ACCESS_SECRET!;
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const tokens: Record<string, string> = {
      tampered: `${access.slice(0, -4)}AAAA`,
      expired: jwt.sign({ ...c, exp: Math.floor(Date.now() / 1000) - 10 }, secret),
      none: `${b64({ alg: "none", typ: "JWT" })}.${b64(c)}.`,
      hs512: jwt.sign(c, secret, { algorithm: "HS512", expiresIn: "5m" }),
      serviceKey: jwt.sign(c, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: "5m" }),
      serviceToken: await serviceToken("marketing"),
      noSession: jwt.sign({ ...c, sessionId: undefined }, secret, { expiresIn: "5m" }),
      noUser: jwt.sign({ role: "ADMIN", sessionId: c.sessionId }, secret, { expiresIn: "5m" }),
      withScope: jwt.sign({ ...c, scope: "marketing" }, secret, { expiresIn: "5m" }),
      withAud: jwt.sign(c, secret, { expiresIn: "5m", audience: "city-market-services" }),
      garbage: "not-a-jwt",
    };
    for (const [name, token] of Object.entries(tokens)) {
      const r = await check({ accessToken: token, permission: APP_CONTROL });
      assert.equal(r.status, 200, name);
      assert.deepEqual(r.body.data, { decision: "token_invalid", userId: null, sessionId: null, permission: APP_CONTROL }, name);
    }
  });

  test("bad requests are 400/403, never a verdict", async () => {
    const { access } = await login(admin(APP_CONTROL).email);
    for (const [body, status, message] of [
      [{ accessToken: access, permission: "app_control" }, 400, "invalid_permission"],
      [{ accessToken: access, permission: "SUPER" }, 400, "invalid_permission"],
      [{ accessToken: access }, 400, "invalid_permission"],
      [{ accessToken: access, permission: ADMIN_PERMISSIONS_MANAGE }, 403, "permission_not_checkable"],
      [{ permission: APP_CONTROL }, 400, "invalid_access_token"],
      [{ accessToken: "", permission: APP_CONTROL }, 400, "invalid_access_token"],
      [{ accessToken: ["x"], permission: APP_CONTROL }, 400, "invalid_access_token"],
      [{ accessToken: "x".repeat(8193), permission: APP_CONTROL }, 400, "invalid_access_token"],
    ] as const) {
      const r = await check(body);
      assert.deepEqual([r.status, r.body.message, r.body.data], [status, message, undefined], JSON.stringify(body).slice(0, 80));
    }
  });

  test("a database failure is a 5xx, never a verdict", async () => {
    const { access } = await login(admin(APP_CONTROL).email);
    perms.failReads = true;
    const r = await check({ accessToken: access, permission: APP_CONTROL });
    assert.equal(r.status, 500);
    assert.equal(r.body.data, undefined);
  });

  test("the forwarded token is never logged", async () => {
    const { access } = await login(admin(APP_CONTROL).email);
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => (lines.push(String(chunk)), orig(chunk, ...rest));
    const prev = process.env.LOG_LEVEL;
    try {
      perms.failReads = true; // forces the error path, which logs
      await check({ accessToken: access, permission: APP_CONTROL });
      await check({ accessToken: access, permission: "BAD" });
    } finally {
      (process.stdout as any).write = orig;
      process.env.LOG_LEVEL = prev;
    }
    assert.ok(!lines.join("").includes(access));
    assert.ok(!lines.join("").includes(access.split(".")[2]));
  });
});
