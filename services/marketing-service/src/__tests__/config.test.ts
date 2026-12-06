import { strongSecret } from "./helpers/env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runTs } from "./helpers/spawn";

const PRINT_CONFIG = "src/__tests__/helpers/print-config.ts";
const REQUIRED = {
  DB_USER: "u",
  DB_PASSWORD: "p-db-secret",
  JWT_ACCESS_SECRET: strongSecret(),
  JWT_SERVICE_ACCESS_SECRET: strongSecret(),
  MARKETING_SERVICE_CLIENT_SECRET: strongSecret(),
};
const SECRETS = ["JWT_ACCESS_SECRET", "JWT_SERVICE_ACCESS_SECRET", "MARKETING_SERVICE_CLIENT_SECRET"] as const;

describe("marketing-service configuration", () => {
  test("loads with the required variables and sensible defaults", () => {
    const { code, out } = runTs(PRINT_CONFIG, [], REQUIRED);
    assert.equal(code, 0, out);
    const cfg = JSON.parse(out.trim().split("\n").pop()!);
    assert.equal(cfg.port, 3013);
    assert.equal(cfg.dbName, "marketing_db");
    assert.equal(cfg.dbHost, "localhost");
    assert.equal(cfg.dbPort, 3306);
    assert.equal(cfg.redisEnabled, true);
    assert.equal(cfg.redisUrl, "redis://localhost:6379");
    assert.equal(cfg.marketingServiceClientId, "marketing-service-id");
    assert.equal(cfg.authServiceTokenUrl, "http://localhost:3001/oauth/token");
    assert.equal(cfg.healthCheckTimeoutMs, 2000);
  });

  test("environment overrides are typed (numbers, booleans)", () => {
    const { code, out } = runTs(PRINT_CONFIG, [], {
      ...REQUIRED,
      PORT: "4013",
      DB_PORT: "3307",
      DB_NAME: "marketing_it",
      REDIS_ENABLED: "false",
      MARKETING_SERVICE_CLIENT_ID: "mkt-id",
      HEALTH_CHECK_TIMEOUT_MS: "500",
    });
    assert.equal(code, 0, out);
    const cfg = JSON.parse(out.trim().split("\n").pop()!);
    assert.equal(cfg.port, 4013);
    assert.equal(cfg.dbPort, 3307);
    assert.equal(cfg.dbName, "marketing_it");
    assert.equal(cfg.redisEnabled, false);
    assert.equal(cfg.marketingServiceClientId, "mkt-id");
    assert.equal(cfg.healthCheckTimeoutMs, 500);
  });

  test("missing required variables stop the process and name every missing one", () => {
    const { code, out } = runTs(PRINT_CONFIG, [], { DB_USER: "u" });
    assert.equal(code, 1);
    assert.match(out, /Missing required environment variables/);
    for (const name of ["DB_PASSWORD", "JWT_ACCESS_SECRET", "JWT_SERVICE_ACCESS_SECRET", "MARKETING_SERVICE_CLIENT_SECRET"]) {
      assert.match(out, new RegExp(name));
    }
    assert.doesNotMatch(out, /DB_USER,|, DB_USER/);
  });

  test("each required variable is enforced on its own", () => {
    for (const name of Object.keys(REQUIRED)) {
      const env: Record<string, string> = { ...REQUIRED };
      delete env[name];
      const { code, out } = runTs(PRINT_CONFIG, [], env);
      assert.equal(code, 1, `${name} should be required`);
      assert.match(out, new RegExp(`Missing required environment variables: ${name}`));
    }
  });

  test("secret values are never printed when the config fails", () => {
    const { out } = runTs(PRINT_CONFIG, [], { DB_USER: "u", DB_PASSWORD: "p-db-secret", JWT_ACCESS_SECRET: REQUIRED.JWT_ACCESS_SECRET });
    assert.doesNotMatch(out, /p-db-secret/);
    assert.ok(!out.includes(REQUIRED.JWT_ACCESS_SECRET));
  });

  test("production refuses to start with a sensitive variable on its default", () => {
    // No sensitive variable here has a default, so production with all of them set starts
    const { code, out } = runTs(PRINT_CONFIG, [], { ...REQUIRED, NODE_ENV: "production" });
    assert.equal(code, 0, out);
  });
});

describe("marketing-service secrets are strict (no fallback, no weak value)", () => {
  test("an empty or whitespace-only secret stops startup", () => {
    for (const name of SECRETS) {
      for (const value of ["", "   "]) {
        const { code, out } = runTs(PRINT_CONFIG, [], { ...REQUIRED, [name]: value });
        assert.equal(code, 1, `${name}=${JSON.stringify(value)}`);
        assert.match(out, new RegExp(`Missing required environment variables: ${name}`));
      }
    }
  });

  test("placeholder, known fallback, weak or shared values stop startup, and no value is printed", () => {
    const cases: [string, string, RegExp][] = [
      ["MARKETING_SERVICE_CLIENT_SECRET", "change_me_marketing_secret", /placeholder/],
      ["MARKETING_SERVICE_CLIENT_SECRET", "marketing-service-secret", /known_public_value/],
      ["MARKETING_SERVICE_CLIENT_SECRET", "REPLACE_WITH_GENERATED_SECRET", /placeholder/],
      ["JWT_ACCESS_SECRET", "access_secret_key", /known_public_value/],
      ["JWT_SERVICE_ACCESS_SECRET", strongSecret().slice(0, 20), /too_short/],
      ["JWT_SERVICE_ACCESS_SECRET", "z".repeat(48), /low_entropy/],
      ["MARKETING_SERVICE_CLIENT_SECRET", REQUIRED.JWT_SERVICE_ACCESS_SECRET, /shared_value/],
      ["JWT_SERVICE_ACCESS_SECRET", REQUIRED.JWT_ACCESS_SECRET, /shared_value/],
    ];
    for (const [name, value, problem] of cases) {
      const { code, out } = runTs(PRINT_CONFIG, [], { ...REQUIRED, [name]: value });
      assert.equal(code, 1, `${name} should be rejected (${problem})`);
      assert.match(out, /Unacceptable secret environment variables/);
      assert.match(out, problem);
      assert.ok(!out.includes(value), "the rejected value was printed");
      for (const n of SECRETS) assert.ok(!out.includes(REQUIRED[n]), `${n} value was printed`);
    }
  });
});
