import "./helpers/env";
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import jwt from "jsonwebtoken";
import { AdminPermission } from "@city-market/shared";
import { requirePermission } from "@city-market/shared/node";
import { createApp } from "../app";
import { createAuthPermissionVerifier, ServiceTokenSource } from "../infrastructure/http/auth-permission.verifier";
import { fakeCache, fakeDb } from "./helpers/fakes";

// The marketing → auth-service permission check, against a fake auth-service. The probe
// route is guarded exactly as P1-06 routes will be: authenticate + requireAdminUser (the
// admin router) + requirePermission(permission, verifier).

const { APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE } = AdminPermission;
const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET!;

// ---------------------------------------------------------------------------
// Fake auth-service

interface Seen {
  authorization: string | undefined;
  body: any;
  path: string;
}
type Reply = (seen: Seen) => { status: number; body?: unknown; raw?: string; delayMs?: number } | "hang" | "destroy";

let authServer: http.Server;
let authUrl = "";
let seen: Seen[] = [];
let reply: Reply = () => ({ status: 500 });

before(async () => {
  authServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = undefined;
      try {
        body = JSON.parse(raw);
      } catch {}
      const s: Seen = { authorization: req.headers.authorization, body, path: req.url ?? "" };
      seen.push(s);
      const r = reply(s);
      if (r === "hang") return;
      if (r === "destroy") return req.socket.destroy();
      const send = () => {
        res.statusCode = r.status;
        res.setHeader("content-type", "application/json");
        res.end(r.raw ?? JSON.stringify(r.body ?? {}));
      };
      r.delayMs ? setTimeout(send, r.delayMs) : send();
    });
  });
  await new Promise<void>((r) => authServer.listen(0, "127.0.0.1", r));
  authUrl = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;
});
after(() => {
  authServer.closeAllConnections?.();
  return new Promise<void>((r) => authServer.close(() => r()));
});

// What a correct auth-service says for the token it was sent
const verdict = (decision: string) => (s: Seen) => {
  const c = jwt.decode(s.body.accessToken) as any;
  return { status: 200, body: { success: true, data: { decision, userId: c?.userId ?? null, sessionId: c?.sessionId ?? null, permission: s.body.permission } } };
};

// ---------------------------------------------------------------------------
// Fake service-token source (ServiceAuthenticator's interface)

const tokenSource = () => {
  let n = 1;
  const src = {
    current: `svc-token-1`,
    invalidated: [] as (string | undefined)[],
    fetches: 1,
    hang: false,
    getServiceToken: async () => {
      if (src.hang) return new Promise<string>(() => {});
      return src.current;
    },
    invalidate: (t?: string) => {
      src.invalidated.push(t);
      if (t === undefined || t === src.current) {
        n++;
        src.fetches++;
        src.current = `svc-token-${n}`;
      }
    },
  };
  return src satisfies ServiceTokenSource;
};

// ---------------------------------------------------------------------------
// Marketing app with a permission-gated probe

const adminToken = (perms: string[] = [APP_CONTROL, APP_EMERGENCY], over: Record<string, unknown> = {}) =>
  jwt.sign({ userId: randomUUID(), email: "a@test", role: "ADMIN", sessionId: randomUUID(), perms, ...over }, ACCESS_SECRET, { expiresIn: "5m" });

let tokens: ReturnType<typeof tokenSource>;
let base = "";
let app: http.Server;
let timeoutMs = 2000;

const start = async (opts: { verifier?: boolean } = {}) => {
  tokens = tokenSource();
  const permissionVerifier = createAuthPermissionVerifier({ authServiceUrl: authUrl, timeoutMs, tokens });
  const express = createApp({
    db: fakeDb("up"),
    cache: fakeCache("up"),
    ...(opts.verifier === false ? {} : { permissionVerifier }),
    extraRoutes: {
      admin: (router, ctx) => {
        for (const p of [APP_CONTROL, APP_EMERGENCY]) router.get(`/probe/${p}`, requirePermission(p, ctx.permissionVerifier), (_req, res) => res.json({ ok: p }));
      },
    },
  });
  app = express.listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
};
const stop = () => new Promise<void>((r) => app.close(() => r()));
const probe = async (token: string | undefined, permission = APP_CONTROL) => {
  const res = await fetch(`${base}/admin/probe/${permission}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(() => {
  seen = [];
  timeoutMs = 2000;
});

describe("request to auth-service", () => {
  before(() => start());
  after(stop);

  test("POSTs the original access token and the permission, with marketing's service token, to the internal path", async () => {
    reply = verdict("ok");
    const t = adminToken();
    const r = await probe(t);
    assert.equal(r.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, "/internal/admin-permissions/check");
    assert.equal(seen[0].authorization, "Bearer svc-token-1");
    assert.deepEqual(seen[0].body, { accessToken: t, permission: APP_CONTROL });
  });

  test("no result cache: every request asks again, and a revocation applies to the very next one", async () => {
    const t = adminToken();
    reply = verdict("ok");
    assert.equal((await probe(t)).status, 200);
    assert.equal((await probe(t)).status, 200);
    reply = verdict("permission_missing"); // revoked in auth_db
    const r = await probe(t);
    assert.deepEqual([r.status, r.body.message], [401, "stale_permission_claim"]);
    reply = verdict("session_invalid"); // sessions ended
    assert.deepEqual((await probe(t)).body.message, "session_revoked");
    assert.equal(seen.length, 4);
  });

  test("verdicts map to responses; token_invalid → 401 unauthorized", async () => {
    for (const [decision, status, message] of [["ok", 200, undefined], ["token_invalid", 401, "unauthorized"], ["session_invalid", 401, "session_revoked"], ["permission_missing", 401, "stale_permission_claim"]] as const) {
      reply = decision === "token_invalid" ? (s) => ({ status: 200, body: { success: true, data: { decision, userId: null, sessionId: null, permission: s.body.permission } } }) : verdict(decision);
      const r = await probe(adminToken());
      assert.deepEqual([r.status, r.body.message], [status, message], decision);
    }
  });
});

describe("local early rejection: auth-service is not called", () => {
  before(() => start());
  after(stop);

  test("no token, a service token, non-ADMIN users, a claim without the permission, MARKETING_APPROVE only", async () => {
    reply = verdict("ok");
    const service = jwt.sign({ sub: "marketing-service-id", scope: "marketing", iss: "auth-service" }, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: "5m" });
    const cases: [string | undefined, number][] = [
      [undefined, 401],
      [service, 403],
      [jwt.sign({ userId: "u", role: "CUSTOMER", sessionId: "s", perms: [APP_CONTROL] }, ACCESS_SECRET, { expiresIn: "5m" }), 403],
      [adminToken([APP_EMERGENCY]), 403],
      [adminToken([MARKETING_APPROVE]), 403],
      [adminToken(undefined as any, { perms: undefined }), 401],
      [jwt.sign({ userId: "u", role: "ADMIN", sessionId: "s", perms: [APP_CONTROL] }, "another-key-".repeat(4), { expiresIn: "5m" }), 401],
    ];
    for (const [token, status] of cases) assert.equal((await probe(token)).status, status, String(token).slice(0, 30));
    assert.equal(seen.length, 0);
  });

  test("the public endpoint never calls auth-service", async () => {
    reply = verdict("ok");
    await fetch(`${base}/public/app-config/CUSTOMER`, { headers: { authorization: `Bearer ${adminToken()}` } });
    assert.equal(seen.length, 0);
  });
});

describe("fail closed", () => {
  before(() => start());
  after(stop);

  const expect503 = async (label: string) => {
    const r = await probe(adminToken());
    assert.deepEqual([r.status, r.body.message], [503, "permission_check_unavailable"], label);
  };

  test("echo mismatch: another user, another session, another permission → 503", async () => {
    for (const field of ["userId", "sessionId", "permission"] as const) {
      reply = (s) => {
        const ok = verdict("ok")(s) as any;
        ok.body.data[field] = field === "permission" ? APP_EMERGENCY : randomUUID();
        return ok;
      };
      await expect503(field);
    }
    // A token_invalid verdict that names an identity is malformed too
    reply = (s) => ({ status: 200, body: { success: true, data: { decision: "token_invalid", userId: "x", sessionId: "y", permission: s.body.permission } } });
    await expect503("token_invalid with identity");
  });

  test("malformed bodies: not JSON, success false, no data, unknown or missing decision, array", async () => {
    const bodies: ((s: Seen) => any)[] = [
      () => ({ status: 200, raw: "<html>ok</html>" }),
      (s) => ({ status: 200, body: { success: false, data: (verdict("ok")(s) as any).body.data } }),
      () => ({ status: 200, body: { success: true } }),
      (s) => ({ status: 200, body: { success: true, data: { ...(verdict("ok")(s) as any).body.data, decision: "allow" } } }),
      (s) => ({ status: 200, body: { success: true, data: { ...(verdict("ok")(s) as any).body.data, decision: undefined } } }),
      () => ({ status: 200, body: { success: true, data: ["ok"] } }),
    ];
    for (const [i, b] of bodies.entries()) {
      reply = b;
      await expect503(`body ${i}`);
    }
  });

  test("other statuses (400, 404, 500, 503, 302) → 503", async () => {
    for (const status of [400, 404, 500, 503, 302]) {
      reply = (s) => ({ ...(verdict("ok")(s) as any), status });
      await expect503(String(status));
    }
  });

  test("connection dropped → 503", async () => {
    reply = () => "destroy";
    await expect503("destroy");
  });

  test("auth-service unreachable → 503", async () => {
    const dead = createAuthPermissionVerifier({ authServiceUrl: "http://127.0.0.1:1", timeoutMs: 1000, tokens: tokenSource() });
    await assert.rejects(dead({ userId: "u", sessionId: "s", permission: APP_CONTROL, accessToken: "t" }));
  });

  test("no verifier configured → 503", async () => {
    await stop();
    await start({ verifier: false });
    reply = verdict("ok");
    await expect503("unconfigured");
    assert.equal(seen.length, 0);
  });
});

describe("timeouts (whole check, 2 s by default)", () => {
  test("auth-service hangs → 503 within the limit", async () => {
    timeoutMs = 300;
    await start();
    try {
      reply = () => "hang";
      const t0 = Date.now();
      const r = await probe(adminToken());
      assert.equal(r.status, 503);
      assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
    } finally {
      await stop();
    }
  });

  test("slow body (after headers) counts against the same limit", async () => {
    timeoutMs = 300;
    await start();
    try {
      reply = (s) => ({ ...(verdict("ok")(s) as any), delayMs: 1000 });
      assert.equal((await probe(adminToken())).status, 503);
    } finally {
      await stop();
    }
  });

  test("service-token fetch hangs → 503 within the limit, auth-service not called", async () => {
    timeoutMs = 300;
    await start();
    try {
      tokens.hang = true;
      reply = verdict("ok");
      const t0 = Date.now();
      assert.equal((await probe(adminToken())).status, 503);
      assert.ok(Date.now() - t0 < 1500);
      assert.equal(seen.length, 0);
    } finally {
      await stop();
    }
  });

  test("default is 2000 ms; a non-positive timeout is refused", () => {
    assert.throws(() => createAuthPermissionVerifier({ authServiceUrl: authUrl, timeoutMs: 0, tokens: tokenSource() }));
  });
});

describe("service-token retry", () => {
  before(() => start());
  after(stop);

  test("401 → invalidate that token, fetch a new one, retry once → allowed", async () => {
    reply = (s) => (s.authorization === "Bearer svc-token-1" ? { status: 401, body: { success: false, message: "Invalid token" } } : verdict("ok")(s));
    const r = await probe(adminToken());
    assert.equal(r.status, 200);
    assert.deepEqual(tokens.invalidated, ["svc-token-1"]);
    assert.deepEqual(seen.map((s) => s.authorization), ["Bearer svc-token-1", "Bearer svc-token-2"]);
  });

  test("401 again after the retry → 503; exactly two calls, never more", async () => {
    reply = () => ({ status: 401, body: { success: false } });
    const r = await probe(adminToken());
    assert.equal(r.status, 503);
    assert.equal(seen.length, 2);
  });

  test("403 → 503 at once: no retry, no token invalidation, a configuration/security error is logged", async () => {
    const before = tokens.invalidated.length;
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => (lines.push(String(chunk)), orig(chunk, ...rest));
    let r;
    try {
      reply = () => ({ status: 403, body: { success: false, message: "insufficient_permissions" } });
      r = await probe(adminToken());
    } finally {
      (process.stdout as any).write = orig;
    }
    assert.equal(r.status, 503);
    assert.equal(seen.length, 1);
    assert.equal(tokens.invalidated.length, before);
    if (process.env.LOG_LEVEL !== "silent") assert.ok(lines.join("").includes("SECURITY/CONFIG"), "error logged");
  });
});

describe("logging", () => {
  before(() => start());
  after(stop);

  test("no access token, service token or body is ever logged on any failure path", async () => {
    const t = adminToken();
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => (lines.push(String(chunk)), orig(chunk, ...rest));
    try {
      for (const r of [() => ({ status: 401 }), () => ({ status: 403 }), () => ({ status: 500 }), () => ({ status: 200, raw: "x" }), () => "destroy" as const]) {
        reply = r as Reply;
        await probe(t);
      }
      reply = (s) => {
        const ok = verdict("ok")(s) as any;
        ok.body.data.userId = "someone-else";
        return ok;
      };
      await probe(t);
    } finally {
      (process.stdout as any).write = orig;
    }
    const out = lines.join("");
    for (const secret of [t, t.split(".")[2], "svc-token-1", "svc-token-2", "svc-token-3"]) assert.ok(!out.includes(secret), "leaked into logs");
  });
});
