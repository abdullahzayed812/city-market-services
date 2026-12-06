// MEM P1-03: marketing-service is a registered service client with scope "marketing".
process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_SERVICE_ACCESS_SECRET = "test-service-secret";
process.env.DB_USER = process.env.DB_USER || "unused";
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "unused";
process.env.MARKETING_SERVICE_CLIENT_ID = "marketing-service-id";
process.env.MARKETING_SERVICE_CLIENT_SECRET = "test-marketing-secret";

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { config, marketingServiceClients } from "../config/env";
import { AuthService } from "../application/services/auth.service";
import { IUserRepository } from "../core/interfaces/user.repository";
import { ISessionRepository } from "../core/interfaces/session.repository";

const authService = new AuthService({} as IUserRepository, {} as ISessionRepository);

describe("marketing-service client registration", () => {
  test("registered once, with its own id and scope 'marketing'", () => {
    const clients = config.registeredServiceClients.filter((c) => c.scope === "marketing");
    assert.equal(clients.length, 1);
    assert.equal(clients[0].clientId, "marketing-service-id");
    assert.equal(clients[0].clientSecret, "test-marketing-secret");
  });

  test("client id and scope are unique across all registered clients", () => {
    const ids = config.registeredServiceClients.map((c) => c.clientId);
    const scopes = config.registeredServiceClients.map((c) => c.scope);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(new Set(scopes).size, scopes.length);
  });

  test("not registered at all without a secret (no built-in default secret)", () => {
    assert.deepEqual(marketingServiceClients({}), []);
    assert.deepEqual(marketingServiceClients({ MARKETING_SERVICE_CLIENT_SECRET: "" }), []);
    assert.deepEqual(marketingServiceClients({ MARKETING_SERVICE_CLIENT_ID: "x" }), []);
  });

  test("client id defaults to marketing-service-id; a custom id is honored", () => {
    assert.equal(marketingServiceClients({ MARKETING_SERVICE_CLIENT_SECRET: "s" })[0].clientId, "marketing-service-id");
    assert.equal(marketingServiceClients({ MARKETING_SERVICE_CLIENT_SECRET: "s", MARKETING_SERVICE_CLIENT_ID: "mkt" })[0].clientId, "mkt");
  });

  test("client credentials issue a service token with scope 'marketing'", async () => {
    const res = await authService.issueServiceToken("marketing-service-id", "test-marketing-secret");
    const payload = jwt.verify(res.access_token, process.env.JWT_SERVICE_ACCESS_SECRET!) as jwt.JwtPayload;
    assert.equal(payload.sub, "marketing-service-id");
    assert.equal(payload.scope, "marketing");
    assert.equal(payload.iss, "auth-service");
    assert.equal(payload.aud, "city-market-services");
  });

  test("a wrong secret is rejected", async () => {
    await assert.rejects(authService.issueServiceToken("marketing-service-id", "wrong"), /invalid_client_credentials/);
    await assert.rejects(authService.issueServiceToken("marketing-service-id", "marketing-service-secret"), /invalid_client_credentials/);
  });
});
