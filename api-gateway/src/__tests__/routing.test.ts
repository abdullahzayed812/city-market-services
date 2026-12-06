import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import { normalizeForMatch } from "../middlewares/internal-block.middleware";

// Layer 2 of the marketing internal-route protection (nginx is layer 1, the service's own
// scope check is layer 3), plus a regression lock on every existing gateway route.
// Each backend service is a stub HTTP server that records what it received; the real
// gateway app (createApp) proxies to them.

type Hit = { method: string; url: string; auth?: string; forwardedFor?: string };
const SERVICES = {
  auth: "AUTH_SERVICE_URL",
  user: "USER_SERVICE_URL",
  vendor: "VENDOR_SERVICE_URL",
  catalog: "CATALOG_SERVICE_URL",
  order: "ORDER_SERVICE_URL",
  delivery: "DELIVERY_SERVICE_URL",
  admin: "ADMIN_SERVICE_URL",
  notification: "NOTIFICATIONS_SERVICE_URL",
  rating: "RATING_SERVICE_URL",
  media: "MEDIA_SERVICE_URL",
  marketing: "MARKETING_SERVICE_URL",
} as const;
type Svc = keyof typeof SERVICES;

const hits: Record<string, Hit[]> = {};
const stubs: http.Server[] = [];
let gateway: http.Server;
let port: number;

const listen = (srv: http.Server) =>
  new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));

// Raw request: the path goes on the wire exactly as written
const send = (method: string, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        let body: any = raw;
        try {
          body = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode!, body, headers: res.headers });
      });
    });
    r.on("error", reject);
    r.end();
  });

before(async () => {
  for (const [svc, envName] of Object.entries(SERVICES)) {
    hits[svc] = [];
    const srv = http.createServer((req, res) => {
      hits[svc].push({ method: req.method!, url: req.url!, auth: req.headers.authorization, forwardedFor: req.headers["x-forwarded-for"] as string });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ svc, url: req.url }));
    });
    stubs.push(srv);
    process.env[envName] = `http://127.0.0.1:${await listen(srv)}`;
  }
  process.env.RATE_LIMIT_MAX_REQUESTS = "1000000";
  // Pinned so a local .env can't change the CORS answers under test
  process.env.ALLOWED_ORIGINS = "https://admin.citymarket.tech,https://citymarket.tech";
  process.env.LOG_LEVEL = "error";
  // Loaded after the env is set: config/env reads it at import time
  const { createApp } = require("../app");
  gateway = http.createServer(createApp());
  port = await listen(gateway);
});

after(async () => {
  await new Promise((r) => gateway.close(r));
  await Promise.all(stubs.map((s) => new Promise((r) => s.close(r))));
  // ioredis (idempotency) is never touched: no test sends x-idempotency-key
});

beforeEach(() => {
  for (const k of Object.keys(hits)) hits[k] = [];
});

const totalHits = () => Object.values(hits).reduce((n, h) => n + h.length, 0);

describe("marketing public routing", () => {
  test("/api/v1/marketing/<path> reaches marketing-service as /<path> (prefix stripped)", async () => {
    const cases: [string, string][] = [
      ["/api/v1/marketing/public/__probe", "/public/__probe"],
      ["/api/v1/marketing/public/app-config/CUSTOMER?platform=android&version=1.2.3", "/public/app-config/CUSTOMER?platform=android&version=1.2.3"],
      ["/api/v1/marketing/admin/ping", "/admin/ping"],
      ["/api/v1/marketing/admin/app-experience/CUSTOMER/rules", "/admin/app-experience/CUSTOMER/rules"],
      ["/api/v1/marketing/health", "/health"],
      ["/api/v1/marketing/public/__probe/", "/public/__probe/"],
    ];
    for (const [path, expected] of cases) {
      const r = await send("GET", path);
      assert.equal(r.status, 200, path);
      assert.equal(r.body.svc, "marketing", path);
      assert.equal(r.body.url, expected, path);
    }
  });

  test("the Authorization header and the client IP chain are forwarded", async () => {
    await send("GET", "/api/v1/marketing/admin/ping", { authorization: "Bearer abc" });
    assert.equal(hits.marketing[0].auth, "Bearer abc");
    assert.ok(hits.marketing[0].forwardedFor, "x-forwarded-for set");
  });

  test("lookalike prefixes don't reach marketing-service", async () => {
    for (const path of ["/api/v1/marketinginternal/ping", "/api/v1/marketing-internal/ping", "/api/v1/marketingx/public/ping"]) {
      const r = await send("GET", path);
      assert.equal(r.status, 404, path);
    }
    assert.equal(hits.marketing.length, 0);
  });
});

describe("marketing /internal/* is refused by the gateway", () => {
  const blocked = [
    "/api/v1/marketing/internal",
    "/api/v1/marketing/internal/",
    "/api/v1/marketing/internal/ping",
    "/api/v1/marketing/internal/app-availability/CUSTOMER?x=1",
    "/api/v1/marketing/INTERNAL/ping",
    "/api/v1/marketing/Internal/Ping",
    "/api/v1/Marketing/internal/ping",
    "/api/v1/MARKETING/INTERNAL/ping",
    "/api/v1/marketing//internal/ping",
    "/api/v1/marketing///internal//ping",
    "/api/v1/marketing/./internal/ping",
    "/api/v1/marketing/public/../internal/ping",
    "/api/v1/marketing/public/%2e%2e/internal/ping",
    "/api/v1/marketing/public/..%2finternal/ping",
    "/api/v1/marketing/%69nternal/ping",
    "/api/v1/marketing/%49NTERNAL/ping",
    "/api/v1/marketing/%2569nternal/ping",
    "/api/v1/marketing/%252569nternal/ping",
    "/api/v1/marketing/%2Finternal/ping",
    "/api/v1/marketing/%2finternal%2fping",
    "/api/v1/marketing/internal%2Fping",
    "/api/v1/marketing/%5Cinternal/ping",
    "/api/v1/marketing/internal;x=1/ping",
    "/api/v1/marketing/internal%3Bx/ping",
    "/api/v1/marketing/%20internal/ping",
    "/api/v1/marketing/internalx",
    "/api/v1/marketing/internal%ZZ",
    // Forms Express's /api/v1 → /marketing mounts don't match: refused by the app-level check
    "/api/v1//marketing/internal/ping",
    "//api/v1/marketing/internal/ping",
    "/api/v1/marketing%2Finternal/ping",
    "/api/v1%2Fmarketing%2Finternal%2Fping",
    "/API/V1/MARKETING/INTERNAL/ping",
    "/api/v1/catalog/../marketing/internal/ping",
  ];

  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
    test(`${method}: every alternate form → 404 and marketing-service receives nothing`, async () => {
      for (const path of blocked) {
        const r = await send(method, path, { authorization: "Bearer some-service-token" });
        assert.equal(r.status, 404, `${method} ${path} → ${r.status}`);
      }
      assert.deepEqual(hits.marketing, []);
      assert.equal(totalHits(), 0, "no other service received them either");
    });
  }
});

describe("auth /internal/* is refused by the gateway", () => {
  const blocked = [
    "/api/v1/auth/internal",
    "/api/v1/auth/internal/",
    "/api/v1/auth/internal/admin-permissions/check",
    "/api/v1/auth/INTERNAL/admin-permissions/check",
    "/api/v1/auth/Internal/Admin-Permissions/Check",
    "/api/v1/Auth/internal/admin-permissions/check",
    "/api/v1/AUTH/INTERNAL/admin-permissions/check",
    "/api/v1/auth//internal/admin-permissions/check",
    "/api/v1/auth///internal//admin-permissions/check",
    "/api/v1/auth/./internal/admin-permissions/check",
    "/api/v1/auth/login/../internal/admin-permissions/check",
    "/api/v1/auth/admin/%2e%2e/internal/admin-permissions/check",
    "/api/v1/auth/admin/..%2finternal/admin-permissions/check",
    "/api/v1/auth/%69nternal/admin-permissions/check",
    "/api/v1/auth/%49NTERNAL/admin-permissions/check",
    "/api/v1/auth/%2569nternal/admin-permissions/check",
    "/api/v1/auth/%2Finternal/admin-permissions/check",
    "/api/v1/auth/internal%2Fadmin-permissions%2Fcheck",
    "/api/v1/auth/%5Cinternal/admin-permissions/check",
    "/api/v1/auth/internal;x=1/admin-permissions/check",
    "/api/v1/auth/internal%3Bx/admin-permissions/check",
    "/api/v1/auth/%20internal/admin-permissions/check",
    "/api/v1/auth/internalx",
    "/api/v1/auth/internal/admin-permissions/check?x=1",
    // Forms Express's /api/v1 → /auth mounts don't match: refused by the app-level check
    "/api/v1//auth/internal/admin-permissions/check",
    "//api/v1/auth/internal/admin-permissions/check",
    "/api/v1/auth%2Finternal/admin-permissions/check",
    "/api/v1%2Fauth%2Finternal%2Fadmin-permissions%2Fcheck",
    "/API/V1/AUTH/INTERNAL/admin-permissions/check",
    "/api/v1/catalog/../auth/internal/admin-permissions/check",
    "/api/v1/marketing/../auth/internal/admin-permissions/check",
  ];

  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
    test(`${method}: every alternate form → 404 and auth-service receives nothing`, async () => {
      for (const path of blocked) {
        const r = await send(method, path, { authorization: "Bearer some-service-token" });
        assert.equal(r.status, 404, `${method} ${path} → ${r.status}`);
      }
      assert.deepEqual(hits.auth, []);
      assert.equal(totalHits(), 0, "no other service received them either");
    });
  }

  test("every existing public auth route is still proxied unchanged, undecodable paths included", async () => {
    const routes: [string, string][] = [
      ["/api/v1/auth/login", "/login"],
      ["/api/v1/auth/register", "/register"],
      ["/api/v1/auth/refresh", "/refresh"],
      ["/api/v1/auth/logout", "/logout"],
      ["/api/v1/auth/me", "/me"],
      ["/api/v1/auth/oauth/token", "/oauth/token"],
      ["/api/v1/auth/admin/permissions/me", "/admin/permissions/me"],
      ["/api/v1/auth/admin/users/abc/permissions", "/admin/users/abc/permissions"],
      ["/api/v1/auth/users/123/status", "/users/123/status"],
      ["/api/v1/auth/interna", "/interna"],
      ["/api/v1/auth/x/internal", "/x/internal"],
      ["/api/v1/auth/%ZZ", "/%ZZ"],
    ];
    for (const [path, expected] of routes) {
      const r = await send("GET", path);
      assert.equal(r.body.svc, "auth", path);
      assert.equal(r.body.url, expected, path);
    }
    assert.equal(hits.auth.length, routes.length);
  });
});

describe("undecodable marketing paths", () => {
  test("refused under /marketing for every non-preflight method, never proxied", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      assert.equal((await send(method, "/api/v1/marketing/%ZZ/x")).status, 404, method);
    }
    // Not an internal path, so a preflight gets the ordinary CORS answer; still not proxied
    assert.equal((await send("OPTIONS", "/api/v1/marketing/%ZZ/x")).status, 204);
    assert.equal(totalHits(), 0);
  });
});

describe("CORS preflight (OPTIONS)", () => {
  const preflight = { origin: "https://admin.citymarket.tech", "access-control-request-method": "GET", "access-control-request-headers": "authorization" };

  test("a preflight to a blocked internal path is refused before CORS: 404, no CORS headers, nothing proxied", async () => {
    for (const path of [
      "/api/v1/marketing/internal/app-availability/CUSTOMER",
      "/api/v1/marketing/INTERNAL/x",
      "/api/v1//marketing/internal/x",
      "/api/v1/marketing%2Finternal/x",
      "/api/v1/marketing/public/../internal/x",
    ]) {
      const r = await send("OPTIONS", path, preflight);
      assert.equal(r.status, 404, path);
      assert.equal(r.headers["access-control-allow-origin"], undefined, path);
      assert.equal(r.headers["access-control-allow-methods"], undefined, path);
    }
    assert.equal(totalHits(), 0);
  });

  test("a preflight to a public marketing route keeps normal CORS (204 + allow headers, answered by the gateway)", async () => {
    const r = await send("OPTIONS", "/api/v1/marketing/public/app-config/CUSTOMER", preflight);
    assert.equal(r.status, 204);
    assert.equal(r.headers["access-control-allow-origin"], preflight.origin);
    assert.equal(r.headers["access-control-allow-credentials"], "true");
    assert.match(String(r.headers["access-control-allow-methods"]), /GET/);
    assert.equal(totalHits(), 0, "preflights are answered by the gateway, not proxied");
  });

  test("a CORS GET to a public marketing route is proxied with the allow-origin header", async () => {
    const r = await send("GET", "/api/v1/marketing/public/__probe", { origin: preflight.origin });
    assert.equal(r.status, 200);
    assert.equal(r.body.svc, "marketing");
    assert.equal(r.headers["access-control-allow-origin"], preflight.origin);
  });

  test("preflights to other services are unchanged", async () => {
    for (const path of ["/api/v1/catalog/products", "/api/v1/catalog/internal/x", "/api/v1/orders/1"]) {
      const r = await send("OPTIONS", path, preflight);
      assert.equal(r.status, 204, path);
      assert.equal(r.headers["access-control-allow-origin"], preflight.origin, path);
    }
  });
});

describe("normalizeForMatch", () => {
  test("decodes, merges slashes, resolves dot segments, lowercases", () => {
    assert.equal(normalizeForMatch("/a//B/./c/../d?q=1"), "/a/b/d");
    assert.equal(normalizeForMatch("/%2569nternal"), "/internal");
    assert.equal(normalizeForMatch("\\internal\\x"), "/internal/x");
    assert.equal(normalizeForMatch("/internal;jsessionid=1/x"), "/internal/x");
    assert.equal(normalizeForMatch("/../../internal"), "/internal");
    assert.equal(normalizeForMatch("/%E0%A4%A"), null);
    // lenient (app level): stray % kept literally, so the path can still be matched
    assert.equal(normalizeForMatch("/api/v1/marketing/internal%ZZ", { lenient: true }), "/api/v1/marketing/internal%zz");
    assert.equal(normalizeForMatch("/a/%2569nternal/%", { lenient: true }), "/a/internal/%");
  });
});

describe("existing routes are unchanged (regression)", () => {
  const routes: [string, Svc, string][] = [
    ["/api/v1/auth/login", "auth", "/login"],
    ["/api/v1/auth/users/123/status", "auth", "/users/123/status"],
    ["/api/v1/users/me", "user", "/me"],
    ["/api/v1/vendors/me/products?page=2", "vendor", "/me/products?page=2"],
    ["/api/v1/catalog/products", "catalog", "/products"],
    ["/api/v1/catalog/admin/product-submissions", "catalog", "/admin/product-submissions"],
    ["/api/v1/orders/123", "order", "/123"],
    ["/api/v1/delivery/delivery-offices/me", "delivery", "/delivery-offices/me"],
    ["/api/v1/admin/vendors", "admin", "/vendors"],
    ["/api/v1/notification/devices", "notification", "/devices"],
    ["/api/v1/ratings/vendor/1", "rating", "/vendor/1"],
    ["/api/v1/media/upload", "media", "/media/upload"],
  ];
  test("each route reaches its own service with the same path as before", async () => {
    for (const [path, svc, expected] of routes) {
      const r = await send("GET", path);
      assert.equal(r.status, 200, path);
      assert.equal(r.body.svc, svc, path);
      assert.equal(r.body.url, expected, path);
    }
    assert.equal(hits.marketing.length, 0);
  });

  test("other services' own /internal paths are not affected by the marketing block", async () => {
    const r = await send("GET", "/api/v1/catalog/internal/x");
    assert.equal(r.body.svc, "catalog");
  });

  test("the app-level marketing check leaves other services' undecodable paths alone", async () => {
    await send("GET", "/api/v1/catalog/%ZZ");
    assert.equal(hits.catalog.length, 1, "still proxied to catalog as before");
  });

  test("gateway health and unknown routes", async () => {
    assert.equal((await send("GET", "/health")).status, 200);
    assert.equal((await send("GET", "/api/v1/nope")).status, 404);
  });
});
