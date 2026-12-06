// Secret remediation: auth-service accepts only strong, distinct, non-public secrets, has no
// fallback for any of them, and issues each client a token for its own identity and scope only.
import { TEST_SECRETS, SECRET_NAMES, strongSecret, validAuthEnv, SecretName } from "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { ConfigLoader, KNOWN_PUBLIC_SECRETS, authenticate, requireScope, errorHandler, AuthenticatedRequest } from "@city-market/shared/node";
import { config, authConfigSchema, buildServiceClients, SERVICE_CLIENTS } from "../config/env";
import { AuthService, findServiceClient } from "../application/services/auth.service";
import { IUserRepository } from "../core/interfaces/user.repository";
import { ISessionRepository } from "../core/interfaces/session.repository";
import { runTs } from "./helpers/spawn";

const authService = new AuthService({} as IUserRepository, {} as ISessionRepository, { listActive: async () => [] });
const CLIENT_SECRET_NAMES = SECRET_NAMES.filter((n) => n.endsWith("_CLIENT_SECRET"));
const resolve = (env: Record<string, string | undefined>) => ConfigLoader.resolve<Record<string, unknown>>(authConfigSchema, env as NodeJS.ProcessEnv);
const withEnv = (patch: Partial<Record<string, string | undefined>>) => {
  const env: Record<string, string | undefined> = { ...validAuthEnv(), ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete env[k];
  return env;
};
// Values that once worked somewhere: the old hard-coded fallbacks and example placeholders
const OLD_FALLBACKS: Record<string, string> = Object.fromEntries(
  SERVICE_CLIENTS.map((c) => [c.secretEnv, c.secretEnv === "WEBSOCKET_GATEWAY_CLIENT_SECRET" ? "websocket-gateway-secret" : `${c.key}-service-secret`]),
);
const allValues = () => Object.values(TEST_SECRETS);
const assertNoValueIn = (text: string) => {
  for (const v of allValues()) assert.ok(!text.includes(v), "a secret value appeared in output");
};

describe("registered service clients", () => {
  test("ten clients, one per scope, ids and scopes unique, each with its own configured secret", () => {
    const clients = config.registeredServiceClients;
    assert.equal(clients.length, 10);
    assert.equal(new Set(clients.map((c) => c.clientId)).size, 10);
    assert.equal(new Set(clients.map((c) => c.scope)).size, 10);
    assert.equal(new Set(clients.map((c) => c.clientSecret)).size, 10);
    for (const c of SERVICE_CLIENTS) {
      const client = clients.find((x) => x.scope === c.scope)!;
      assert.equal(client.clientId, c.defaultId);
      assert.equal(client.clientSecret, TEST_SECRETS[c.secretEnv as SecretName]);
    }
  });

  test("marketing is registered with scope 'marketing'; a custom client id is honored", () => {
    const { config: cfg, missing, invalid } = resolve(withEnv({ MARKETING_SERVICE_CLIENT_ID: "mkt" }));
    assert.deepEqual([missing, invalid], [[], []]);
    const mkt = buildServiceClients(cfg).find((c) => c.scope === "marketing")!;
    assert.equal(mkt.clientId, "mkt");
    assert.equal(mkt.clientSecret, TEST_SECRETS.MARKETING_SERVICE_CLIENT_SECRET);
  });
});

describe("secret configuration is strict", () => {
  test("a complete environment of strong, distinct secrets is accepted", () => {
    const { missing, invalid } = resolve(validAuthEnv());
    assert.deepEqual(missing, []);
    assert.deepEqual(invalid, []);
  });

  test("every secret is required: missing, empty or whitespace-only is reported missing", () => {
    for (const name of SECRET_NAMES) {
      for (const value of [undefined, "", "   ", "\t\n"]) {
        const { missing, invalid } = resolve(withEnv({ [name]: value }));
        assert.deepEqual(missing, [name], `${name}=${JSON.stringify(value)}`);
        assert.deepEqual(invalid, []);
      }
    }
  });

  test("the old built-in fallback secrets are rejected for every client", () => {
    for (const [name, fallback] of Object.entries(OLD_FALLBACKS)) {
      const { invalid } = resolve(withEnv({ [name]: fallback }));
      assert.deepEqual(invalid, [`${name} (known_public_value)`]);
    }
    for (const name of SECRET_NAMES) {
      for (const known of KNOWN_PUBLIC_SECRETS) {
        assert.ok(resolve(withEnv({ [name]: known })).invalid.length > 0, `${name} accepted a known public value`);
        assert.ok(resolve(withEnv({ [name]: known.toUpperCase() })).invalid.length > 0);
      }
    }
  });

  test("example and placeholder values are rejected, even when long", () => {
    const placeholders = [
      "change_me_order_secret",
      "change_me_jwt_service_secret",
      "change_this_in_production",
      "REPLACE_WITH_GENERATED_SECRET",
      "REPLACE_WITH_GENERATED_SECRET_REPLACE_WITH_GENERATED",
      "your-secret-key-goes-here-0123456789abcdefgh",
      "<generate a 64 character random secret here please>",
      "${JWT_SERVICE_ACCESS_SECRET_FROM_THE_VAULT_PLEASE}",
      "__THIS_IS_NOT_A_REAL_SECRET_VALUE_AT_ALL_123__",
      "example-jwt-signing-secret-0123456789abcdefghijk",
    ];
    for (const name of ["JWT_ACCESS_SECRET", "JWT_SERVICE_ACCESS_SECRET", "ORDER_SERVICE_CLIENT_SECRET"]) {
      for (const p of placeholders) {
        const { invalid } = resolve(withEnv({ [name]: p }));
        assert.deepEqual(invalid, [`${name} (placeholder)`], p);
      }
    }
  });

  test("weak values are rejected: too short, low entropy, surrounding whitespace", () => {
    const cases: [string, string][] = [
      [strongSecret().slice(0, 31), "too_short"],
      ["a".repeat(64), "low_entropy"],
      ["ab".repeat(40), "low_entropy"],
      [` ${strongSecret()}`, "surrounding_whitespace"],
      [`${strongSecret()}\n`, "surrounding_whitespace"],
    ];
    for (const [value, problem] of cases) {
      const { invalid } = resolve(withEnv({ DELIVERY_SERVICE_CLIENT_SECRET: value }));
      assert.deepEqual(invalid, [`DELIVERY_SERVICE_CLIENT_SECRET (${problem})`]);
    }
  });

  test("no two secrets may share a value: client/client, client/signing key, signing/signing", () => {
    const shared = strongSecret();
    const pairs: [string, string][] = [
      ["ORDER_SERVICE_CLIENT_SECRET", "DELIVERY_SERVICE_CLIENT_SECRET"],
      ["CATALOG_SERVICE_CLIENT_SECRET", "JWT_SERVICE_ACCESS_SECRET"],
      ["MARKETING_SERVICE_CLIENT_SECRET", "JWT_ACCESS_SECRET"],
      ["JWT_ACCESS_SECRET", "JWT_SERVICE_ACCESS_SECRET"],
    ];
    for (const [a, b] of pairs) {
      const { invalid } = resolve(withEnv({ [a]: shared, [b]: shared }));
      assert.equal(invalid.length, 1, `${a} == ${b}`);
      assert.match(invalid[0], new RegExp(`${a}.*==.*${b}|${b}.*==.*${a}`));
      assert.match(invalid[0], /shared_value/);
    }
  });

  test("problems name the variable only, never its value", () => {
    const leaked = "change_me_this_value_must_never_be_printed_0123456789";
    const { invalid } = resolve(withEnv({ ORDER_SERVICE_CLIENT_SECRET: leaked, JWT_ACCESS_SECRET: TEST_SECRETS.JWT_SERVICE_ACCESS_SECRET }));
    const text = JSON.stringify(invalid);
    assert.ok(!text.includes(leaked));
    assertNoValueIn(text);
  });

  test("a secret may not declare a default (schema guard)", () => {
    assert.throws(() => ConfigLoader.resolve({ s: { env: "X_SECRET", secret: true, default: "anything" } }, {}), /must not declare a default/);
  });
});

describe("startup fails on bad secrets (real config module, fresh process, no .env)", () => {
  const LOAD = "src/__tests__/helpers/load-config.ts";

  test("starts with a valid environment and registers ten clients", () => {
    const { code, out } = runTs(LOAD, [], validAuthEnv());
    assert.equal(code, 0, out.replace(/[A-Za-z0-9_-]{40,}/g, "<redacted>"));
    assert.equal(JSON.parse(out.trim().split("\n").pop()!).clients.length, 10);
    assertNoValueIn(out);
  });

  test("each missing secret stops startup and is named", () => {
    for (const name of SECRET_NAMES) {
      const env = validAuthEnv();
      delete env[name];
      const { code, out } = runTs(LOAD, [], env);
      assert.equal(code, 1, `${name} missing should stop startup`);
      assert.match(out, new RegExp(`Missing required environment variables: ${name}`));
      assertNoValueIn(out);
    }
  });

  test("an empty secret stops startup (what docker compose substitutes for an unset ${VAR})", () => {
    const { code, out } = runTs(LOAD, [], { ...validAuthEnv(), ORDER_SERVICE_CLIENT_SECRET: "" });
    assert.equal(code, 1);
    assert.match(out, /Missing required environment variables: ORDER_SERVICE_CLIENT_SECRET/);
  });

  test("an old fallback, a placeholder or a shared value stops startup", () => {
    const cases: Record<string, string>[] = [
      { ORDER_SERVICE_CLIENT_SECRET: "order-service-secret" },
      { JWT_ACCESS_SECRET: "change_me_jwt_access_secret" },
      { JWT_SERVICE_ACCESS_SECRET: TEST_SECRETS.JWT_ACCESS_SECRET },
    ];
    for (const patch of cases) {
      const { code, out } = runTs(LOAD, [], { ...validAuthEnv(), ...patch });
      assert.equal(code, 1, JSON.stringify(Object.keys(patch)));
      assert.match(out, /Unacceptable secret environment variables/);
      assertNoValueIn(out);
      for (const v of Object.values(patch)) assert.ok(!out.includes(v));
    }
  });
});

describe("token issuance: identity, scope and keys", () => {
  const credentials = () => SERVICE_CLIENTS.map((c) => ({ id: c.defaultId, secret: TEST_SECRETS[c.secretEnv as SecretName], scope: c.scope }));

  test("each client gets a token for its own identity and scope, signed with the service key", async () => {
    for (const c of credentials()) {
      const { access_token } = await authService.issueServiceToken(c.id, c.secret);
      const p = jwt.verify(access_token, TEST_SECRETS.JWT_SERVICE_ACCESS_SECRET, { algorithms: ["HS256"], issuer: "auth-service", audience: "city-market-services" }) as jwt.JwtPayload;
      assert.equal(p.sub, c.id);
      assert.equal(p.scope, c.scope);
    }
  });

  test("no client can authenticate with another client's secret (full 10×10 matrix)", async () => {
    const all = credentials();
    for (const as of all) {
      for (const using of all) {
        if (as === using) continue;
        await assert.rejects(authService.issueServiceToken(as.id, using.secret), /invalid_client_credentials/, `${as.id} with ${using.scope}'s secret`);
      }
    }
  });

  test("no client can authenticate with an old fallback, a signing key or a non-string secret", async () => {
    for (const c of credentials()) {
      const bad: unknown[] = [...Object.values(OLD_FALLBACKS), TEST_SECRETS.JWT_ACCESS_SECRET, TEST_SECRETS.JWT_SERVICE_ACCESS_SECRET, "", undefined, null, 42, [c.secret], { secret: c.secret }];
      for (const s of bad) await assert.rejects(authService.issueServiceToken(c.id, s as string), /invalid_client_credentials/);
    }
  });

  test("findServiceClient matches id and secret together and ignores non-string input", () => {
    const clients = config.registeredServiceClients;
    const order = clients.find((c) => c.scope === "order")!;
    assert.equal(findServiceClient(clients, order.clientId, order.clientSecret), order);
    assert.equal(findServiceClient(clients, order.clientId, `${order.clientSecret}x`), undefined);
    assert.equal(findServiceClient(clients, order.clientId, order.clientSecret.slice(0, -1)), undefined);
    assert.equal(findServiceClient(clients, "nobody", order.clientSecret), undefined);
    assert.equal(findServiceClient(clients, undefined, order.clientSecret), undefined);
    assert.equal(findServiceClient(clients, order.clientId, Buffer.from(order.clientSecret)), undefined);
  });

  test("an old signing key cannot validate a newly issued token, and vice versa", async () => {
    const oldKey = strongSecret();
    const { access_token: fresh } = await authService.issueServiceToken("order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET);
    assert.throws(() => jwt.verify(fresh, oldKey), /invalid signature/);
    assert.throws(() => jwt.verify(fresh, TEST_SECRETS.JWT_ACCESS_SECRET), /invalid signature/);
    const old = jwt.sign({ sub: "order-service-id", scope: "order", iss: "auth-service" }, oldKey, { audience: "city-market-services" });
    assert.throws(() => jwt.verify(old, TEST_SECRETS.JWT_SERVICE_ACCESS_SECRET), /invalid signature/);
  });
});

describe("verifiers (shared authenticate) accept only the current keys", () => {
  const start = async () => {
    const app = express();
    app.get("/internal", authenticate, requireScope("order"), (req: AuthenticatedRequest, res) => res.json({ sub: req.service?.clientId, scope: req.service?.scope }));
    app.get("/user", authenticate, (req: AuthenticatedRequest, res) => res.json({ role: req.user?.role }));
    app.use(errorHandler);
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = async (path: string, token: string) => {
      const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    return { get, close: () => new Promise((r) => server.close(r)) };
  };

  test("a newly issued token works for its intended identity and scope", async () => {
    const http = await start();
    try {
      const { access_token } = await authService.issueServiceToken("order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET);
      const r = await http.get("/internal", access_token);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { sub: "order-service-id", scope: "order" });
      const { access_token: catalog } = await authService.issueServiceToken("catalog-service-id", TEST_SECRETS.CATALOG_SERVICE_CLIENT_SECRET);
      assert.equal((await http.get("/internal", catalog)).status, 401, "valid token, wrong scope");
    } finally {
      await http.close();
    }
  });

  test("tokens signed with an old or wrong key are rejected (service and user tokens)", async () => {
    const http = await start();
    try {
      for (const key of [strongSecret(), "order-service-secret", "access_secret_key", TEST_SECRETS.JWT_ACCESS_SECRET, TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET]) {
        const svc = jwt.sign({ sub: "order-service-id", scope: "order", iss: "auth-service" }, key);
        assert.equal((await http.get("/internal", svc)).status, 401);
      }
      for (const key of [strongSecret(), "access_secret_key", TEST_SECRETS.JWT_SERVICE_ACCESS_SECRET]) {
        const user = jwt.sign({ userId: "u1", role: "ADMIN", email: "a@test" }, key);
        assert.equal((await http.get("/user", user)).status, 401);
      }
      const good = jwt.sign({ userId: "u1", role: "ADMIN", email: "a@test" }, TEST_SECRETS.JWT_ACCESS_SECRET);
      assert.equal((await http.get("/user", good)).status, 200);
    } finally {
      await http.close();
    }
  });

  test("a verifier with a missing or weak key refuses every token instead of falling back", async () => {
    const http = await start();
    const saved = process.env.JWT_SERVICE_ACCESS_SECRET;
    try {
      const { access_token } = await authService.issueServiceToken("order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET);
      for (const bad of [undefined, "", "change_me_jwt_service_secret"]) {
        if (bad === undefined) delete process.env.JWT_SERVICE_ACCESS_SECRET;
        else process.env.JWT_SERVICE_ACCESS_SECRET = bad;
        const forged = jwt.sign({ sub: "order-service-id", scope: "order", iss: "auth-service" }, bad || "x");
        assert.notEqual((await http.get("/internal", access_token)).status, 200);
        assert.notEqual((await http.get("/internal", forged)).status, 200);
      }
    } finally {
      process.env.JWT_SERVICE_ACCESS_SECRET = saved;
      await http.close();
    }
  });
});
