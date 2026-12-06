// Edge routing matrix for /api/v1/marketing (MEM P1-04), plus the auth-service /internal
// deny (MEM P1-06 prerequisite). Plain Node, no dependencies.
//
//   EDGE_URL=http://127.0.0.1:8480 node nginx/tests/marketing-edge-matrix.js
//
// Optional:
//   EDGE_HOST            Host header / TLS SNI (needed for nginx.ssl.conf's server_name)
//   EDGE_JWT_ACCESS_SECRET, EDGE_JWT_SERVICE_ACCESS_SECRET
//                        sign test tokens: enables the checks that need a valid token
//                        (only against the throwaway test upstream, never a real stack)
//   EDGE_UPSTREAM=stub   the upstream is edge-upstream.js (test probes mounted): check the
//                        probes and every existing route. Without it (a real deployment),
//                        checks instead that no test endpoint exists
//   EDGE_DEV_CONF=1      nginx.dev.conf quirks (socket.io → :3009, no `location /`)
//
// Requests go out with the raw path exactly as written (no URL normalization), so //, ./,
// ../, %-encodings and mixed case reach nginx as an attacker would send them.
const http = require("http");
const https = require("https");
const crypto = require("crypto");

const base = new URL(process.env.EDGE_URL || "http://127.0.0.1");
const hostHeader = process.env.EDGE_HOST || base.host;
const stub = process.env.EDGE_UPSTREAM === "stub";
const devConf = process.env.EDGE_DEV_CONF === "1";
const ACCESS = process.env.EDGE_JWT_ACCESS_SECRET;
const SERVICE = process.env.EDGE_JWT_SERVICE_ACCESS_SECRET;
const withTokens = Boolean(ACCESS && SERVICE);

// Minimal HS256 signer (no dependency on jsonwebtoken)
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const sign = (payload, secret) => {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...payload, iat: now, exp: now + 300 })}`;
  return `${body}.${crypto.createHmac("sha256", secret).update(body).digest("base64url")}`;
};
const user = (role) => ({ authorization: `Bearer ${sign({ userId: crypto.randomUUID(), role, email: "edge@test" }, ACCESS)}` });
const svc = (scope) => ({ authorization: `Bearer ${sign({ sub: `${scope}-service-id`, scope, iss: "auth-service" }, SERVICE)}` });

const send = (method, rawPath, headers = {}) =>
  new Promise((resolve, reject) => {
    const lib = base.protocol === "https:" ? https : http;
    const r = lib.request(
      {
        host: base.hostname,
        port: base.port || (base.protocol === "https:" ? 443 : 80),
        method,
        path: rawPath,
        headers: { host: hostHeader, ...headers },
        servername: hostHeader.split(":")[0],
        rejectUnauthorized: false,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, json, raw, server: res.headers.server || "", headers: res.headers });
        });
      },
    );
    r.on("error", reject);
    r.end();
  });

let passed = 0;
const failures = [];
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else failures.push(`${name}${detail ? `  [${detail}]` : ""}`);
};
const desc = (r) => `${r.status} ${r.json ? JSON.stringify(r.json).slice(0, 120) : r.raw.slice(0, 60).replace(/\s+/g, " ")}`;
// nginx's own 404 page (HTML), as opposed to a JSON 404 from a backend
const isNginxDeny = (r) => r.status === 404 && r.json === null && /404 Not Found/.test(r.raw);
const reachedInternalHandler = (r) => r.json?.data?.category === "internal";

// Must be stopped by nginx itself (never forwarded), whatever token is sent
const EDGE_DENIED = [
  "/api/v1/marketing/internal",
  "/api/v1/marketing/internal/",
  "/api/v1/marketing/internal/__probe",
  "/api/v1/marketing/internal/app-availability/CUSTOMER?platform=android",
  "/api/v1/marketing/INTERNAL/__probe",
  "/api/v1/marketing/Internal/__Probe",
  "/api/v1/Marketing/internal/__probe",
  "/api/v1/MARKETING/INTERNAL/__probe",
  "/api/v1/marketing//internal/__probe",
  "/api/v1/marketing///internal//__probe",
  "/api/v1//marketing/internal/__probe",
  "//api/v1/marketing/internal/__probe",
  "/api/v1/marketing/./internal/__probe",
  "/api/v1/marketing/public/../internal/__probe",
  "/api/v1/marketing/admin/../internal/__probe",
  "/api/v1/marketing/public/%2e%2e/internal/__probe",
  "/api/v1/marketing/public/%2E%2E%2Finternal/__probe",
  "/api/v1/catalog/../marketing/internal/__probe",
  "/api/v1/marketing/%69nternal/__probe",
  "/api/v1/marketing/%49%4E%54ERNAL/__probe",
  "/api/v1/marketing/%2Finternal/__probe",
  "/api/v1/marketing%2Finternal/__probe",
  "/api/v1/marketing/internal%2F__probe",
  "/api/v1/marketing/internal;x=1/__probe",
  "/api/v1/marketing/internal%3Bx/__probe",
  "/api/v1/marketing/internalx",
];
// May pass nginx (it decodes only once / has no notion of \) but must never reach an
// internal handler: marketing-service refuses or doesn't route them
const NOT_INTERNAL = ["/api/v1/marketing/%2569nternal/__probe", "/api/v1/marketing/%5Cinternal/__probe", "/api/v1/marketing/%20internal/__probe"];

(async () => {
  console.log(`[edge-matrix] ${base.href} (Host: ${hostHeader})${withTokens ? " with test tokens" : ""}${stub ? ", stub upstream" : ""}`);

  // ── 0. Existing routes unchanged (stub upstream only). First: payments (burst 20) and
  //       media (burst 10) share the `api` zone that the later checks draw down ─────────
  if (stub) {
    const routes = [
      ["/api/v1/auth/login", 3001, "/login"],
      ["/api/v1/users/me", 3002, "/me"],
      ["/api/v1/vendors/me/products?page=2", 3003, "/me/products?page=2"],
      ["/api/v1/catalog/products", 3004, "/products"],
      ["/api/v1/catalog/internal/x", 3004, "/internal/x"],
      ["/api/v1/orders/123", 3005, "/123"],
      ["/api/v1/delivery/delivery-offices/me", 3006, "/delivery-offices/me"],
      ["/api/v1/admin/vendors", 3007, "/vendors"],
      ["/api/v1/notification/devices", 3008, "/devices"],
      ["/api/v1/payments/x", 3009, "/x"],
      ["/api/v1/ratings/vendor/1", 3010, "/vendor/1"],
      ["/api/v1/media/upload", 3012, "/media/upload"],
      ["/socket.io/?EIO=4&transport=polling", devConf ? 3009 : 3011, "/socket.io/?EIO=4&transport=polling"],
    ];
    if (!devConf) routes.push(["/some/web/page", 80, "/some/web/page"]);
    for (const [p, port, url] of routes) {
      const r = await send("GET", p);
      check(`existing ${p} → :${port}${url}`, r.json?.echo === true && r.json.port === port && r.json.url === url, desc(r));
    }
    const h = await send("GET", "/health");
    check("nginx /health → 200", h.status === 200 && h.json?.service === "nginx-gateway", desc(h));
  }

  // ── 1. /internal/* is denied at the edge ────────────────────────────────────
  const tokenSets = withTokens ? [["anon", {}], ["order", svc("order")], ["delivery", svc("delivery")], ["admin-user", user("ADMIN")]] : [["anon", {}]];
  for (const p of EDGE_DENIED) {
    for (const method of ["GET", "POST", "PUT", "DELETE", "OPTIONS"]) {
      for (const [who, h] of method === "GET" ? tokenSets : tokenSets.slice(0, 2)) {
        const r = await send(method, p, h);
        check(`edge deny ${method} ${p} as ${who}`, isNginxDeny(r), desc(r));
      }
    }
  }
  // These pass through the shared `api` zone (burst 30): keep the count low
  for (const p of NOT_INTERNAL) {
    for (const [who, h] of tokenSets.slice(0, 2)) {
      const r = await send("GET", p, h);
      check(`never internal: GET ${p} as ${who}`, r.status !== 200 && !reachedInternalHandler(r), desc(r));
    }
  }

  // ── 2. Lookalike prefixes never reach marketing-service ─────────────────────
  for (const p of ["/api/v1/marketinginternal/__probe", "/api/v1/marketing-internal/__probe", "/api/v1/marketingx/public/__probe"]) {
    const r = await send("GET", p, withTokens ? svc("order") : {});
    check(`lookalike ${p} not routed to marketing`, !(r.json && "success" in r.json) && !reachedInternalHandler(r), desc(r));
  }
  {
    const r = await send("GET", "/api/v1/marketing");
    check("bare /api/v1/marketing → 404 at the edge", isNginxDeny(r), desc(r));
  }

  // ── 3. Public routes reach marketing-service ────────────────────────────────
  {
    const r = await send("GET", "/api/v1/marketing/health");
    check("GET /api/v1/marketing/health → marketing-service /health", r.json?.service === "marketing-service" && [200, 503].includes(r.status), desc(r));
  }
  if (!stub) {
    // A real deployment serves no test endpoints
    for (const p of ["/api/v1/marketing/public/ping", "/api/v1/marketing/public/__probe"]) {
      const r = await send("GET", p);
      check(`no test endpoint in production: ${p} → 404`, r.status === 404, desc(r));
    }
  }
  if (stub) {
    for (const p of ["/api/v1/marketing/public/__probe", "/api/v1/marketing/public/__probe/", "/api/v1/marketing//public/__probe", "/api/v1/marketing/public/__probe?platform=ios&version=1.0.0"]) {
      const r = await send("GET", p);
      check(`public ${p} → 200`, r.status === 200 && r.json?.data?.category === "public", desc(r));
    }
    const r = await send("GET", "/api/v1/marketing/public/nope");
    check("unknown public path → service 404 JSON", r.status === 404 && r.json?.message === "route_not_found", desc(r));
  }

  // The public App Config endpoint (P1-05): no token, cache validators pass through the edge
  {
    const p = "/api/v1/marketing/public/app-config/CUSTOMER?platform=android&version=1.0.0";
    const r = await send("GET", p);
    const cc = r.headers?.["cache-control"] ?? "";
    const etag = r.headers?.etag;
    check(`public ${p} → 200 without a token`, r.status === 200 && r.json?.data?.appKey === "CUSTOMER" && typeof r.json?.data?.effective?.mode === "string", desc(r));
    check("app-config: Cache-Control public, max-age ≤ 30 and an ETag", /^public, max-age=([0-9]|[12][0-9]|30)$/.test(cc) && typeof etag === "string", `${cc} ${etag}`);
    const cond = await send("GET", p, { "If-None-Match": etag ?? "" });
    check("app-config: If-None-Match → 304 through the edge", cond.status === 304, desc(cond));
    const bad = await send("GET", "/api/v1/marketing/public/app-config/ADMIN");
    check("app-config: unsupported key → 404 unknown_app_key", bad.status === 404 && bad.json?.message === "unknown_app_key", desc(bad));
  }

  // ── 4. Admin routes: through the edge, guarded by the service ───────────────
  {
    const r = await send("GET", "/api/v1/marketing/admin/__probe");
    check("admin without token → 401", r.status === 401, desc(r));
  }
  if (withTokens) {
    for (const [who, h, expected] of [
      ["service token scope admin", svc("admin"), 403],
      ["service token scope order", svc("order"), 403],
      ["CUSTOMER user", user("CUSTOMER"), 403],
      ["VENDOR user", user("VENDOR"), 403],
      // Passes the guard: the probe answers 200, or without probes the admin router's 404
      ["ADMIN user", user("ADMIN"), stub ? 200 : 404],
    ]) {
      const r = await send("GET", "/api/v1/marketing/admin/__probe", h);
      check(`admin as ${who} → ${expected}`, r.status === expected && (expected !== 404 || r.json?.message === "route_not_found"), desc(r));
    }
  }

  // ── 5. auth-service /internal/* is denied at the edge (P1-06 prerequisite) ──
  //       The denied forms hit a `return 404` location, so the auth zone's tight budget
  //       (10/min, burst 20) isn't touched; the pass-through checks below stay few.
  {
    const T = "/admin-permissions/check";
    const AUTH_DENIED = [
      "/api/v1/auth/internal",
      "/api/v1/auth/internal/",
      `/api/v1/auth/internal${T}`,
      `/api/v1/auth/internal${T}?x=1`,
      `/api/v1/auth/INTERNAL${T}`,
      `/api/v1/auth/Internal/Admin-Permissions/Check`,
      `/api/v1/Auth/internal${T}`,
      `/api/v1/AUTH/INTERNAL${T}`,
      `/api/v1/auth//internal${T}`,
      `/api/v1/auth///internal//admin-permissions/check`,
      `/api/v1//auth/internal${T}`,
      `//api/v1/auth/internal${T}`,
      `/api/v1/auth/./internal${T}`,
      `/api/v1/auth/login/../internal${T}`,
      `/api/v1/auth/admin/%2e%2e/internal${T}`,
      `/api/v1/auth/admin/%2E%2E%2Finternal${T}`,
      `/api/v1/marketing/../auth/internal${T}`,
      `/api/v1/catalog/../auth/internal${T}`,
      `/api/v1/auth/%69nternal${T}`,
      `/api/v1/auth/%49%4E%54ERNAL${T}`,
      `/api/v1/auth/%2Finternal${T}`,
      `/api/v1/auth%2Finternal${T}`,
      `/api/v1/auth/internal%2Fadmin-permissions%2Fcheck`,
      `/api/v1/auth/internal;x=1${T}`,
      `/api/v1/auth/internal%3Bx${T}`,
      "/api/v1/auth/internalx",
      // The auth location's rewrite makes the slash optional: without the rule these
      // would reach auth-service as /internal/...
      `/api/v1/authinternal${T}`,
      `/api/v1/authINTERNAL${T}`,
      `/api/v1/auth%69nternal${T}`,
    ];
    const authTokenSets = withTokens ? [["anon", {}], ["marketing", svc("marketing")], ["admin-user", user("ADMIN")]] : [["anon", {}]];
    for (const p of AUTH_DENIED) {
      for (const method of ["GET", "POST", "OPTIONS"]) {
        for (const [who, h] of method === "POST" ? authTokenSets : authTokenSets.slice(0, 1)) {
          const r = await send(method, p, h);
          check(`auth edge deny ${method} ${p} as ${who}`, isNginxDeny(r), desc(r));
        }
      }
    }
    if (stub) {
      // nginx decodes once and has no notion of \: these may pass, but never as /internal
      for (const p of [`/api/v1/auth/%2569nternal${T}`, `/api/v1/auth/%5Cinternal${T}`, `/api/v1/auth/%20internal${T}`]) {
        const r = await send("POST", p);
        check(`auth never internal: ${p}`, isNginxDeny(r) || (r.json?.port === 3001 && !/^\/+internal/i.test(r.json.url)), desc(r));
      }
      // Existing public auth routes still reach auth-service unchanged
      for (const [p, url] of [
        ["/api/v1/auth/register", "/register"],
        ["/api/v1/auth/refresh", "/refresh"],
        ["/api/v1/auth/oauth/token", "/oauth/token"],
        ["/api/v1/auth/admin/permissions/me", "/admin/permissions/me"],
        ["/api/v1/auth/users/123/status", "/users/123/status"],
        ["/api/v1/auth/x/internal", "/x/internal"],
        ["/api/v1/auth/interna", "/interna"],
      ]) {
        const r = await send("POST", p);
        check(`auth route ${p} → :3001${url}`, r.json?.echo === true && r.json.port === 3001 && r.json.url === url, desc(r));
      }
    }
  }

  // ── 6. Public rate limit zone (last: it exhausts this client's budget) ──────
  if (process.env.EDGE_RATE_LIMIT === "1") {
    const statuses = await Promise.all(Array.from({ length: 90 }, () => send("GET", "/api/v1/marketing/public/__probe").then((r) => r.status)));
    check("public zone: burst allowed, excess → 429", statuses.filter((s) => s === 200).length >= 50 && statuses.includes(429), statuses.join(","));
  }

  console.log(`[edge-matrix] ${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAIL ${f}`);
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error("[edge-matrix] error:", e);
  process.exit(2);
});
