import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { createHmac, randomUUID } from "crypto";
import { createApp } from "../app";
import { INTERNAL_CALLER_SCOPES } from "../presentation/routes/route-categories";
import { requireServiceScope } from "../presentation/middlewares/access.middleware";
import { fakeCache, fakeDb } from "./helpers/fakes";
import { probeRoutes } from "./helpers/probes";
import { userToken } from "./helpers/http";

// Layer 3 of the internal-route protection (nginx and the api-gateway are layers 1 and 2):
// the service itself authenticates every /internal/* and /admin/* request and checks the
// exact scope or role, whatever network path the request came from.

const SERVICE_SECRET = process.env.JWT_SERVICE_ACCESS_SECRET!;
const serviceToken = (scope: unknown, opts: { secret?: string; iss?: string; expiresIn?: number } = {}) =>
  jwt.sign({ sub: `${String(scope)}-service-id`, scope, iss: opts.iss ?? "auth-service", jti: randomUUID() }, opts.secret ?? SERVICE_SECRET, {
    expiresIn: opts.expiresIn ?? 300,
  });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let base: { host: string; port: number };
let server: http.Server;

// Raw request: the path is sent exactly as given (fetch/URL would resolve ./ and ../)
const req = (method: string, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: any }>((resolve, reject) => {
    const r = http.request({ ...base, method, path, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        let body: any = raw;
        try {
          body = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode!, body });
      });
    });
    r.on("error", reject);
    r.end();
  });
const get = (path: string, headers: Record<string, string> = {}) => req("GET", path, headers);

before(async () => {
  server = createApp({ db: fakeDb("up"), cache: fakeCache("up"), extraRoutes: probeRoutes }).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
});
after(() => new Promise<void>((r) => server.close(() => r())));

describe("internal routes (/internal/*)", () => {
  test("no token → 401", async () => {
    const r = await get("/internal/__probe");
    assert.equal(r.status, 401);
    assert.equal(r.body.success, false);
  });

  test("user tokens are refused, every role including ADMIN → 403", async () => {
    for (const role of ["CUSTOMER", "VENDOR", "DELIVERY", "DELIVERY_OFFICE", "ADMIN"]) {
      const r = await get("/internal/__probe", bearer(userToken(role)));
      assert.equal(r.status, 403, role);
      assert.equal(r.body.message, "insufficient_permissions");
    }
  });

  test("a valid service token with another scope is refused → 403 (no generic service access)", async () => {
    for (const scope of ["admin", "catalog", "notification", "payment", "rating", "vendor", "websocket", "marketing"]) {
      const r = await get("/internal/__probe", bearer(serviceToken(scope)));
      assert.equal(r.status, 403, scope);
    }
  });

  test("scope must match exactly: no case variants, lists, prefixes or non-strings", async () => {
    for (const scope of ["ORDER", "Order", " order", "order ", "order delivery", "order,delivery", "orders", "ord", "*", "", ["order"], { order: true }]) {
      const r = await get("/internal/__probe", bearer(serviceToken(scope)));
      assert.ok(r.status === 401 || r.status === 403, `${JSON.stringify(scope)} → ${r.status}`);
    }
  });

  test("each allowed scope (order, delivery) is accepted → 200", async () => {
    assert.deepEqual([...INTERNAL_CALLER_SCOPES], ["order", "delivery"]);
    for (const scope of INTERNAL_CALLER_SCOPES) {
      const r = await get("/internal/__probe", bearer(serviceToken(scope)));
      assert.equal(r.status, 200, scope);
      assert.equal(r.body.data.category, "internal");
      assert.equal(r.body.data.scope, scope);
    }
  });

  test("forged or broken service tokens → 401", async () => {
    const forged = [
      serviceToken("order", { secret: "not-the-service-secret" }),
      // A user-secret signature can't pass as a service token
      serviceToken("order", { secret: process.env.JWT_ACCESS_SECRET! }),
      serviceToken("order", { expiresIn: -10 }),
      // alg "none"
      `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
        JSON.stringify({ sub: "x", scope: "order", iss: "auth-service" }),
      ).toString("base64url")}.`,
      "not-a-jwt",
    ];
    for (const t of forged) assert.equal((await get("/internal/__probe", bearer(t))).status, 401, t.slice(0, 20));
  });

  test("a scoped token with another issuer is not a service token → 401", async () => {
    assert.equal((await get("/internal/__probe", bearer(serviceToken("order", { iss: "someone-else" })))).status, 401);
  });

  test("the guard covers every method and every path below /internal (unknown paths too)", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/internal/__probe", "/internal/app-availability/CUSTOMER", "/internal/x/y/z"]) {
        assert.equal((await req(method, path)).status, 401, `${method} ${path} anon`);
        assert.equal((await req(method, path, bearer(serviceToken("catalog")))).status, 403, `${method} ${path} catalog`);
        assert.equal((await req(method, path, bearer(userToken("ADMIN")))).status, 403, `${method} ${path} admin user`);
      }
    }
    // With an allowed scope an unknown internal path is a plain 404
    assert.equal((await get("/internal/nope", bearer(serviceToken("order")))).status, 404);
  });

  test("alternate path forms never reach an internal handler without the right token", async () => {
    const forms = [
      "/INTERNAL/__probe",
      "/Internal/__Probe",
      "/internal/__probe/",
      "/internal//__probe",
      "/internal/./__probe",
      "//internal/__probe",
      "/%69nternal/__probe",
      "/internal%2F__probe",
      "/public/../internal/__probe",
      "/internal/__probe?x=1",
      "/internal/__probe;x=1",
    ];
    for (const path of forms) {
      const anon = await get(path);
      const wrong = await get(path, bearer(serviceToken("catalog")));
      const user = await get(path, bearer(userToken("ADMIN")));
      // Either refused by the internal guard, or not matched at all (global 401 / 404)
      for (const [who, r] of [["anon", anon], ["catalog", wrong], ["admin", user]] as const) {
        assert.notEqual(r.status, 200, `${path} as ${who} → 200`);
        assert.ok(r.body?.data?.category !== "internal", `${path} as ${who} reached the internal handler`);
      }
    }
  });
});

describe("admin routes (/admin/*)", () => {
  test("no token → 401", async () => {
    assert.equal((await get("/admin/__probe")).status, 401);
  });

  test("service tokens are refused, every scope including the internal callers → 403", async () => {
    for (const scope of ["admin", "order", "delivery", "catalog", "marketing"]) {
      const r = await get("/admin/__probe", bearer(serviceToken(scope)));
      assert.equal(r.status, 403, scope);
      assert.equal(r.body.message, "insufficient_permissions");
    }
  });

  test("non-admin users → 403", async () => {
    for (const role of ["CUSTOMER", "VENDOR", "DELIVERY", "DELIVERY_OFFICE"]) {
      assert.equal((await get("/admin/__probe", bearer(userToken(role)))).status, 403, role);
    }
  });

  test("ADMIN user → 200; unknown admin path → 404 (still behind the guard)", async () => {
    const ok = await get("/admin/__probe", bearer(userToken("ADMIN")));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.category, "admin");
    assert.equal((await get("/admin/nope", bearer(userToken("ADMIN")))).status, 404);
    assert.equal((await get("/admin/nope")).status, 401);
    assert.equal((await get("/ADMIN/__probe", bearer(serviceToken("admin")))).status, 403);
  });

  test("a user token signed with the wrong secret → 401", async () => {
    const t = jwt.sign({ userId: randomUUID(), role: "ADMIN" }, "wrong-secret", { expiresIn: 60 });
    assert.equal((await get("/admin/__probe", bearer(t))).status, 401);
  });
});

describe("public routes (/public/*)", () => {
  test("reachable without a token → 200", async () => {
    const r = await get("/public/__probe");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.category, "public");
  });

  test("unknown public paths → 404 without a token (no auth challenge, no fall-through)", async () => {
    const r = await get("/public/nope");
    assert.equal(r.status, 404);
    assert.equal(r.body.message, "route_not_found");
  });

  test("the public router can't be used to reach internal or admin handlers", async () => {
    for (const path of ["/public/internal/__probe", "/public/admin/__probe", "/public/../internal/__probe", "/public/%2e%2e/internal/__probe"]) {
      const r = await get(path);
      assert.notEqual(r.status, 200, path);
    }
  });
});

describe("requireServiceScope", () => {
  test("refuses to build without a usable scope", () => {
    assert.throws(() => requireServiceScope());
    assert.throws(() => requireServiceScope(""));
    assert.throws(() => requireServiceScope(" order"));
  });
});

describe("production app (as server.ts builds it: no extraRoutes)", () => {
  let prod: http.Server;
  let prodBase: { host: string; port: number };
  const prodGet = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const r = http.request({ ...prodBase, method: "GET", path, headers }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(raw || "null") }));
      });
      r.on("error", reject);
      r.end();
    });
  before(async () => {
    prod = createApp({ db: fakeDb("up"), cache: fakeCache("up") }).listen(0);
    await new Promise((r) => prod.once("listening", r));
    prodBase = { host: "127.0.0.1", port: (prod.address() as AddressInfo).port };
  });
  after(() => new Promise<void>((r) => prod.close(() => r())));

  test("no ping or probe endpoint exists in any category, even for an authorized caller", async () => {
    for (const name of ["ping", "__probe"]) {
      assert.equal((await prodGet(`/public/${name}`)).status, 404);
      assert.equal((await prodGet(`/admin/${name}`, bearer(userToken("ADMIN")))).status, 404);
      assert.equal((await prodGet(`/internal/${name}`, bearer(serviceToken("order")))).status, 404);
    }
  });

  test("the category guards still apply without any endpoints", async () => {
    assert.equal((await prodGet("/internal/anything")).status, 401);
    assert.equal((await prodGet("/internal/anything", bearer(serviceToken("catalog")))).status, 403);
    assert.equal((await prodGet("/internal/anything", bearer(userToken("ADMIN")))).status, 403);
    assert.equal((await prodGet("/admin/anything", bearer(serviceToken("admin")))).status, 403);
    assert.equal((await prodGet("/admin/anything")).status, 401);
    assert.equal((await prodGet("/health/live")).status, 200);
  });
});

describe("internal scope: trusted claims only, no impersonation", () => {
  const IMPERSONATION_HEADERS = {
    "x-service-client-id": "order-service-id",
    "x-service-scope": "order",
    "x-client-id": "order-service-id",
    "x-scope": "order",
    "x-auth-type": "service",
    "x-internal-request": "true",
    "x-forwarded-for": "127.0.0.1",
    "x-real-ip": "127.0.0.1",
    "x-forwarded-host": "marketing-service",
  };

  test("client-supplied headers alone grant nothing → 401", async () => {
    assert.equal((await get("/internal/__probe", IMPERSONATION_HEADERS)).status, 401);
  });

  test("headers can't upgrade a user token (any role) → 403", async () => {
    for (const role of ["CUSTOMER", "ADMIN"]) {
      assert.equal((await get("/internal/__probe", { ...IMPERSONATION_HEADERS, ...bearer(userToken(role)) })).status, 403, role);
    }
  });

  test("headers or query parameters can't change the scope of a valid service token → 403", async () => {
    const r1 = await get("/internal/__probe", { ...IMPERSONATION_HEADERS, ...bearer(serviceToken("catalog")) });
    assert.equal(r1.status, 403);
    const r2 = await get("/internal/__probe?scope=order&client_id=order-service-id", bearer(serviceToken("catalog")));
    assert.equal(r2.status, 403);
  });

  test("a user token that also carries scope/sub claims is still a user token → 403", async () => {
    const t = jwt.sign({ userId: randomUUID(), role: "ADMIN", sub: "order-service-id", scope: "order" }, process.env.JWT_ACCESS_SECRET!, {
      expiresIn: 60,
    });
    assert.equal((await get("/internal/__probe", bearer(t))).status, 403);
  });

  test("scope under another claim name is not a scope → 401", async () => {
    for (const claims of [{ scopes: ["order"] }, { scp: "order" }, { roles: ["order"] }]) {
      const t = jwt.sign({ sub: "order-service-id", iss: "auth-service", ...claims }, SERVICE_SECRET, { expiresIn: 60 });
      assert.equal((await get("/internal/__probe", bearer(t))).status, 401, JSON.stringify(claims));
    }
  });

  test("the identity name doesn't matter, only the verified scope: order-service-id with scope catalog → 403", async () => {
    const t = jwt.sign({ sub: "order-service-id", scope: "catalog", iss: "auth-service" }, SERVICE_SECRET, { expiresIn: 60 });
    assert.equal((await get("/internal/__probe", bearer(t))).status, 403);
  });

  test("malformed scopes are rejected", async () => {
    // "оrder" starts with a Cyrillic о; null/0/false are falsy (not a service token → 401)
    for (const scope of ["order\n", "order\u0000", "оrder", "order/delivery", "delivery;order", 1, true, null, 0, false]) {
      const r = await get("/internal/__probe", bearer(serviceToken(scope)));
      assert.ok(r.status === 401 || r.status === 403, `${JSON.stringify(scope)} → ${r.status}`);
    }
  });

  test("a token tampered after signing (scope swapped) → 401", async () => {
    const [h, , sig] = serviceToken("catalog").split(".");
    const p = Buffer.from(JSON.stringify({ sub: "x", scope: "order", iss: "auth-service", exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
    assert.equal((await get("/internal/__probe", bearer(`${h}.${p}.${sig}`))).status, 401);
  });

  test("an HS256 token signed with an empty secret → 401", async () => {
    const [h, p] = serviceToken("order").split(".");
    const sig = createHmac("sha256", "").update(`${h}.${p}`).digest("base64url");
    assert.equal((await get("/internal/__probe", bearer(`${h}.${p}.${sig}`))).status, 401);
  });
});
