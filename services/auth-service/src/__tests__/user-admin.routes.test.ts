import "./helpers/env";

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import { UserRole } from "@city-market/shared";
import { errorHandler } from "@city-market/shared/node";
import { User } from "../core/entities/user.entity";
import { IUserRepository, UserListFilter } from "../core/interfaces/user.repository";
import { ISessionRepository } from "../core/interfaces/session.repository";
import { AuthService } from "../application/services/auth.service";
import { AuthController } from "../presentation/controllers/auth.controller";
import { createAuthRoutes } from "../presentation/routes/auth.routes";
import { AdminPermissionService } from "../application/services/admin-permission.service";
import { AdminPermissionController } from "../presentation/controllers/admin-permission.controller";
import { InternalPermissionController } from "../presentation/controllers/internal-permission.controller";
import { config } from "../config/env";

type PublicUser = Omit<User, "passwordHash">;

class MemoryUserRepository implements IUserRepository {
  users = new Map<string, User>();
  add(role: UserRole, isActive = true): User {
    const u: User = { id: randomUUID(), email: `${role.toLowerCase()}-${randomUUID()}@test`, passwordHash: "x", role, isActive, createdAt: new Date(), updatedAt: new Date() };
    this.users.set(u.id, u);
    return u;
  }
  private strip({ passwordHash, ...rest }: User): PublicUser {
    return rest;
  }
  private filtered(role?: string, filter: UserListFilter = {}) {
    return [...this.users.values()].filter(
      (u) => (!role || u.role === role) && (filter.isActive === undefined || u.isActive === filter.isActive),
    );
  }
  async create(user: User) {
    this.users.set(user.id, user);
    return user;
  }
  async findByEmail(email: string) {
    const u = [...this.users.values()].find((x) => x.email === email);
    return u ? this.strip(u) : null;
  }
  async findWithPasswordByEmail(email: string) {
    return [...this.users.values()].find((x) => x.email === email) ?? null;
  }
  async findById(id: string) {
    const u = this.users.get(id);
    return u ? this.strip(u) : null;
  }
  async findAll(limit: number, offset: number, role?: string, filter?: UserListFilter) {
    return this.filtered(role, filter).slice(offset, offset + limit).map((u) => this.strip(u));
  }
  async countAll(role?: string, filter?: UserListFilter) {
    return this.filtered(role, filter).length;
  }
  async updateActivity(userId: string, isActive: boolean) {
    const u = this.users.get(userId);
    if (u) u.isActive = isActive;
  }
}

const repo = new MemoryUserRepository();
// None of the routes under test touch sessions
const authService = new AuthService(repo, {} as ISessionRepository, { listActive: async () => [] });

// Tokens are minted the same way production mints them: user tokens with the user secret,
// service tokens through the real client-credentials issuer (so scopes match config/env.ts).
const userToken = (role: UserRole) =>
  jwt.sign({ userId: randomUUID(), role, email: "x@test", sessionId: randomUUID() }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
const serviceToken = async (scope: string) => {
  const client = config.registeredServiceClients.find((c) => c.scope === scope)!;
  const res = await authService.issueServiceToken(client.clientId, client.clientSecret);
  return res.access_token;
};

let base = "";
let server: ReturnType<express.Express["listen"]>;

before(async () => {
  const app = express();
  app.use(express.json());
  // Permission routes are covered by admin-permissions.routes.test.ts; this verifier refuses all
  const permissionService = new AdminPermissionService({ checkAccess: async () => "session_invalid" } as any);
  const permissions = {
    controller: new AdminPermissionController(permissionService),
    verifier: permissionService.verifier,
    internal: { controller: new InternalPermissionController(permissionService, process.env.JWT_ACCESS_SECRET!), caller: { clientId: "marketing-service-id", scope: "marketing" } },
  };
  app.use("/", createAuthRoutes(new AuthController(authService), permissions));
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

let target: User;
beforeEach(() => {
  repo.users.clear();
  repo.add(UserRole.ADMIN);
  repo.add(UserRole.ADMIN, false);
  target = repo.add(UserRole.CUSTOMER);
  repo.add(UserRole.VENDOR);
});

const routes = () => [
  { method: "GET", path: "/users" },
  { method: "GET", path: "/users/count" },
  { method: "GET", path: `/users/${target.id}` },
  { method: "PATCH", path: `/users/${target.id}/status`, body: { status: "inactive" } },
];

describe("auth-service /users*: unauthenticated", () => {
  test("every route rejects a request with no token (401) and changes nothing", async () => {
    for (const r of routes()) {
      const res = await call(r.method, r.path, undefined, r.body);
      assert.equal(res.status, 401, `${r.method} ${r.path}`);
      assert.equal(res.body.success, false);
    }
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });

  test("tokens with a bad signature are rejected (401), including a forged service token", async () => {
    const forgedAdmin = jwt.sign({ userId: randomUUID(), role: UserRole.ADMIN, email: "x" }, "wrong-secret");
    // Service-shaped claims signed with the *user* secret must not pass as a service
    const forgedService = jwt.sign({ sub: "admin-service-id", scope: "admin", iss: "auth-service" }, process.env.JWT_ACCESS_SECRET!);
    for (const token of [forgedAdmin, forgedService, "not-a-jwt"]) {
      for (const r of routes()) {
        const res = await call(r.method, r.path, token, r.body);
        assert.equal(res.status, 401, `${r.method} ${r.path}`);
      }
    }
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });

  test("an expired ADMIN token is rejected (401)", async () => {
    const expired = jwt.sign({ userId: randomUUID(), role: UserRole.ADMIN, email: "x", exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_ACCESS_SECRET!);
    const res = await call("GET", "/users", expired);
    assert.equal(res.status, 401);
  });
});

describe("auth-service /users*: non-admin users", () => {
  for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
    test(`${role} gets 403 on every route and cannot deactivate anyone`, async () => {
      const token = userToken(role);
      for (const r of routes()) {
        const res = await call(r.method, r.path, token, r.body);
        assert.equal(res.status, 403, `${role} ${r.method} ${r.path}`);
        assert.equal(res.body.message, "insufficient_permissions");
      }
      assert.equal(repo.users.get(target.id)!.isActive, true);
    });
  }
});

describe("auth-service /users*: service tokens are limited to their real callers", () => {
  test("services that never call these routes get 403", async () => {
    for (const scope of ["order", "websocket", "rating", "payment", "catalog", "vendor"]) {
      const token = await serviceToken(scope);
      for (const r of routes()) {
        const res = await call(r.method, r.path, token, r.body);
        assert.equal(res.status, 403, `${scope} ${r.method} ${r.path}`);
      }
    }
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });

  test("notification-service may list users but not count, read one, or change status", async () => {
    const token = await serviceToken("notification");
    assert.equal((await call("GET", "/users/count", token)).status, 403);
    assert.equal((await call("GET", `/users/${target.id}`, token)).status, 403);
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "inactive" })).status, 403);
  });

  test("delivery-service may read one user but not list or change status", async () => {
    const token = await serviceToken("delivery");
    assert.equal((await call("GET", "/users", token)).status, 403);
    assert.equal((await call("GET", "/users/count", token)).status, 403);
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "inactive" })).status, 403);
  });
});

describe("auth-service /users*: existing service-to-service integrations keep working", () => {
  test("notification-service AdminDirectory: GET /users?role=ADMIN&status=active&page&limit", async () => {
    // Same request shape as notification-service/src/infrastructure/clients/admin-directory.ts
    const token = await serviceToken("notification");
    const res = await call("GET", `/users?role=${UserRole.ADMIN}&status=active&page=1&limit=200`, token);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.total, 1);
    assert.equal(res.body.data.data.length, 1);
    assert.equal(res.body.data.data[0].role, UserRole.ADMIN);
    assert.equal(res.body.data.data[0].passwordHash, undefined);
  });

  test("delivery-service AuthHttpClient.getUserRole: GET /users/:id returns the role", async () => {
    // Same request shape as delivery-service/src/infrastructure/http/auth-http-client.ts
    const token = await serviceToken("delivery");
    const res = await call("GET", `/users/${target.id}`, token);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.role, UserRole.CUSTOMER);
    assert.equal(res.body.data.passwordHash, undefined);
  });

  test("admin-service AuthClient: list with filters and count", async () => {
    // Same request shapes as admin-service/src/infrastructure/http/clients/AuthClient.ts (+ X-User-Id)
    const token = await serviceToken("admin");
    const list = await call("GET", `/users?page=1&limit=50&role=${UserRole.CUSTOMER}`, token);
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 1);
    const count = await call("GET", "/users/count", token);
    assert.equal(count.status, 200);
    assert.equal(count.body.data.total, 4);
  });

  test("admin-service may change a user's status", async () => {
    const token = await serviceToken("admin");
    const res = await call("PATCH", `/users/${target.id}/status`, token, { status: "inactive" });
    assert.equal(res.status, 200);
    assert.equal(repo.users.get(target.id)!.isActive, false);
  });
});

describe("auth-service /users*: ADMIN users", () => {
  test("can list, count and read users", async () => {
    const token = userToken(UserRole.ADMIN);
    const list = await call("GET", "/users?status=inactive", token);
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 1);
    assert.equal((await call("GET", `/users/count?role=${UserRole.VENDOR}`, token)).body.data.total, 1);
    const one = await call("GET", `/users/${target.id}`, token);
    assert.equal(one.status, 200);
    assert.equal(one.body.data.id, target.id);
  });

  test("can deactivate and reactivate a user", async () => {
    const token = userToken(UserRole.ADMIN);
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "inactive" })).status, 200);
    assert.equal(repo.users.get(target.id)!.isActive, false);
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "active" })).status, 200);
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });

  test("accepts the admin apps' UserStatus enum values (ACTIVE / INACTIVE)", async () => {
    const token = userToken(UserRole.ADMIN);
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "INACTIVE" })).status, 200);
    assert.equal(repo.users.get(target.id)!.isActive, false);
    // Used to deactivate the account, because only lowercase "active" counted as active
    assert.equal((await call("PATCH", `/users/${target.id}/status`, token, { status: "ACTIVE" })).status, 200);
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });

  test("an unknown status is rejected (400) instead of silently deactivating", async () => {
    const token = userToken(UserRole.ADMIN);
    for (const body of [{ status: "SUSPENDED" }, { status: "disabled" }, { status: 1 }, {}]) {
      const res = await call("PATCH", `/users/${target.id}/status`, token, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.message, "invalid_user_status");
    }
    assert.equal(repo.users.get(target.id)!.isActive, true);
  });
});

describe("auth-service: public routes stay public", () => {
  test("/login and /oauth/token do not require a token", async () => {
    // Fails validation (no deviceId), but must not be a 401 from an auth guard
    assert.equal((await call("POST", "/login", undefined, {})).status, 400);
    assert.equal((await call("POST", "/oauth/token", undefined, { grant_type: "password" })).status, 400);
  });
});
