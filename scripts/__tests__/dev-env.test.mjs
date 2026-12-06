// Pure parts of scripts/dev-env.mjs (no docker, no files written).
import { test } from "node:test";
import assert from "node:assert/strict";
import { envLine, localEnv, plan, render, toLoopback } from "../dev-env.mjs";

const compose = {
  services: {
    mysql: { ports: [{ host_ip: "127.0.0.1", published: "3317", target: 3306 }] },
    rabbitmq: { ports: [{ published: "5673", target: 5672 }, { published: "15673", target: 15672 }] },
    redis: { ports: [] },
    nginx: { ports: [{ published: "80", target: 80 }] },
    "auth-service": { environment: { PORT: "3001", DB_HOST: "mysql", DB_PORT: "3306", REDIS_URL: "redis://:pw@redis:6379", JWT_ACCESS_SECRET: "s3cret" } },
    "order-service": {
      environment: {
        PORT: "3005",
        DB_HOST: "mysql",
        DB_PORT: "3306",
        RABBITMQ_URL: "amqp://u:p@rabbitmq:5672",
        AUTH_SERVICE_TOKEN_URL: "http://auth-service:3001/oauth/token",
        CDN_URL: "https://cdn.example.com/x",
      },
    },
  },
};
for (const [svc, port] of [["user-service", 3002], ["vendor-service", 3003], ["catalog-service", 3004], ["delivery-service", 3006], ["admin-service", 3007], ["notification-service", 3008], ["rating-service", 3010], ["media-service", 3012], ["marketing-service", 3013]]) {
  compose.services[svc] = { environment: { PORT: String(port) } };
}
const exists = (d) => !/nginx|mysql|redis|rabbitmq/.test(d);

test("Docker addresses become loopback; other URLs untouched", () => {
  const { files, warnings } = plan(compose, { redisPort: 6390, exists });
  const order = files.find((f) => f.rel === "services/order-service/.env").env;
  assert.deepEqual(order, {
    PORT: "3005",
    DB_HOST: "127.0.0.1",
    DB_PORT: "3317",
    RABBITMQ_URL: "amqp://u:p@127.0.0.1:5673",
    AUTH_SERVICE_TOKEN_URL: "http://localhost:3001/oauth/token",
    CDN_URL: "https://cdn.example.com/x",
  });
  const auth = files.find((f) => f.rel === "services/auth-service/.env").env;
  assert.equal(auth.REDIS_URL, "redis://:pw@127.0.0.1:6390");
  assert.equal(auth.JWT_ACCESS_SECRET, "s3cret", "secrets copied verbatim");
  assert.deepEqual(warnings, []);
  assert.ok(!files.some((f) => /nginx|mysql/.test(f.rel)));
});

test("api-gateway: port 3000 by default, every service URL on localhost", () => {
  const gw = plan(compose, { redisPort: 6390, exists }).files.find((f) => f.rel === "api-gateway/.env").env;
  assert.equal(gw.PORT, "3000");
  assert.equal(gw.AUTH_SERVICE_URL, "http://localhost:3001");
  assert.equal(gw.NOTIFICATIONS_SERVICE_URL, "http://localhost:3008");
  assert.equal(gw.MARKETING_SERVICE_URL, "http://localhost:3013");
  assert.equal(plan(compose, { redisPort: 6390, gatewayPort: 3100, exists }).files.at(-1).env.PORT, "3100");
});

test("unpublished Redis: a warning, and REDIS_URL is not silently pointed at another Redis", () => {
  const { files, warnings } = plan(compose, { exists });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Redis/);
  assert.equal(files.find((f) => f.rel === "services/auth-service/.env").env.REDIS_URL, "redis://:pw@redis:6379");
});

test("MySQL must be published", () => {
  assert.throws(() => plan({ services: { ...compose.services, mysql: {} } }, { exists }), /MySQL/);
});

test("toLoopback only rewrites known hosts, at host position", () => {
  const hosts = { redis: { host: "127.0.0.1", port: 6390 }, "auth-service": { host: "localhost" } };
  assert.equal(toLoopback("redis://redis:6379/0", hosts), "redis://127.0.0.1:6390/0");
  assert.equal(toLoopback("http://auth-service:3001", hosts), "http://localhost:3001");
  assert.equal(toLoopback("http://auth-service-x:3001", hosts), "http://auth-service-x:3001");
  assert.equal(toLoopback("redis-password", hosts), "redis-password");
});

test("localEnv leaves DB_PORT alone when DB_HOST isn't a Docker host", () => {
  assert.deepEqual(localEnv({ DB_HOST: "db.example", DB_PORT: "3306" }, { mysql: { host: "127.0.0.1", port: 3317 } }), { DB_HOST: "db.example", DB_PORT: "3306" });
});

test("envLine quoting", () => {
  assert.equal(envLine("A", "abc-_.:/@+="), "A=abc-_.:/@+=");
  assert.equal(envLine("A", "has space"), "A='has space'");
  assert.equal(envLine("A", "x#y"), "A='x#y'");
  assert.equal(envLine("A", ""), "A=");
  assert.throws(() => envLine("A", "a'b c"));
  assert.throws(() => envLine("A", "a\nb"));
  assert.match(render({ B: "2", A: "1" }), /^# Generated[\s\S]*\nA=1\nB=2\n$/);
});
