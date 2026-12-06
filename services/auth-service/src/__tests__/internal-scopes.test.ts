// MEM P1-04: marketing-service /internal/* accepts only the scopes "order" and "delivery".
// These tests pin down who can obtain them from auth-service.
import { TEST_SECRETS } from "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { errorHandler } from "@city-market/shared/node";
import { config } from "../config/env";
import { AuthService } from "../application/services/auth.service";
import { AuthController } from "../presentation/controllers/auth.controller";
import { IUserRepository } from "../core/interfaces/user.repository";
import { ISessionRepository } from "../core/interfaces/session.repository";

const authService = new AuthService({} as IUserRepository, {} as ISessionRepository, { listActive: async () => [] });
const SERVICE_SECRET = process.env.JWT_SERVICE_ACCESS_SECRET!;
const verify = (t: string) => jwt.verify(t, SERVICE_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
const INTERNAL_SCOPES = ["order", "delivery"];

describe("who can obtain the marketing internal scopes", () => {
  test("each of order and delivery is held by exactly one registered client", () => {
    for (const [scope, clientId] of [
      ["order", "order-service-id"],
      ["delivery", "delivery-service-id"],
    ]) {
      const holders = config.registeredServiceClients.filter((c) => c.scope === scope);
      assert.deepEqual(holders.map((c) => c.clientId), [clientId], scope);
    }
  });

  test("order-service credentials → signed token with scope order (verifiable with the service secret)", async () => {
    const p = verify((await authService.issueServiceToken("order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET)).access_token);
    assert.equal(p.scope, "order");
    assert.equal(p.sub, "order-service-id");
    assert.equal(p.iss, "auth-service");
    assert.equal(p.aud, "city-market-services");
    assert.ok(p.jti && p.exp);
  });

  test("delivery-service credentials → signed token with scope delivery", async () => {
    const p = verify((await authService.issueServiceToken("delivery-service-id", TEST_SECRETS.DELIVERY_SERVICE_CLIENT_SECRET)).access_token);
    assert.equal(p.scope, "delivery");
    assert.equal(p.sub, "delivery-service-id");
  });

  test("the token is signed with the service secret only (not the user secret)", async () => {
    const { access_token } = await authService.issueServiceToken("order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET);
    assert.throws(() => jwt.verify(access_token, process.env.JWT_ACCESS_SECRET!));
  });

  test("no other registered client can obtain order or delivery", async () => {
    for (const c of config.registeredServiceClients) {
      const p = verify((await authService.issueServiceToken(c.clientId, c.clientSecret)).access_token);
      assert.equal(p.scope, c.scope, c.clientId);
      if (!["order-service-id", "delivery-service-id"].includes(c.clientId)) {
        assert.ok(!INTERNAL_SCOPES.includes(p.scope), `${c.clientId} got ${p.scope}`);
      }
    }
  });

  test("wrong, swapped, unknown or missing credentials are rejected", async () => {
    const bad: [any, any][] = [
      ["order-service-id", "wrong"],
      ["order-service-id", TEST_SECRETS.DELIVERY_SERVICE_CLIENT_SECRET],
      ["delivery-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET],
      ["order-service-id", TEST_SECRETS.CATALOG_SERVICE_CLIENT_SECRET],
      ["catalog-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET],
      ["unknown-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET],
      ["order-service-id", ""],
      ["order-service-id", undefined],
      [undefined, undefined],
      ["ORDER-SERVICE-ID", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET],
      ["order-service-id", TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET + " "],
    ];
    for (const [id, secret] of bad) {
      await assert.rejects(authService.issueServiceToken(id, secret), /invalid_client_credentials/, `${id} / ${secret}`);
    }
  });
});

describe("POST /oauth/token: the caller can't choose its scope", () => {
  const start = async () => {
    const app = express();
    app.use(express.json());
    app.post("/oauth/token", new AuthController(authService).issueServiceToken);
    app.use(errorHandler);
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`;
    const post = async (body: unknown) => {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { post, close: () => new Promise<void>((r) => server.close(() => r())) };
  };

  test("a requested scope / sub / iss in the body is ignored: the registry scope is issued", async () => {
    const { post, close } = await start();
    try {
      const r = await post({
        grant_type: "client_credentials",
        client_id: "catalog-service-id",
        client_secret: TEST_SECRETS.CATALOG_SERVICE_CLIENT_SECRET,
        scope: "order",
        sub: "order-service-id",
      });
      assert.equal(r.status, 200);
      const p = verify(r.body.access_token);
      assert.equal(p.scope, "catalog");
      assert.equal(p.sub, "catalog-service-id");
    } finally {
      await close();
    }
  });

  test("wrong grant type → 400; bad credentials → 401; no token issued", async () => {
    const { post, close } = await start();
    try {
      const g = await post({ grant_type: "password", client_id: "order-service-id", client_secret: TEST_SECRETS.ORDER_SERVICE_CLIENT_SECRET });
      assert.equal(g.status, 400);
      assert.equal(g.body.access_token, undefined);
      const c = await post({ grant_type: "client_credentials", client_id: "order-service-id", client_secret: "nope" });
      assert.equal(c.status, 401);
      assert.equal(c.body.access_token, undefined);
    } finally {
      await close();
    }
  });
});
