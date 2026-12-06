import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { evaluateResetGuard, isLocalHost } from "../infrastructure/database/reset-guard";
import { runTs } from "./helpers/spawn";

const base = { nodeEnv: "development", host: "localhost", dbName: "marketing_db", argv: [] as string[] };

describe("evaluateResetGuard", () => {
  test("production is refused, even with --force and a matching --confirm", () => {
    for (const nodeEnv of ["production", "PRODUCTION", " production "]) {
      const d = evaluateResetGuard({ ...base, nodeEnv, argv: ["--force", "--confirm=marketing_db"] });
      assert.equal(d.allowed, false);
      if (!d.allowed) assert.match(d.reason, /production/);
    }
  });

  test("non-local host is refused without --force", () => {
    for (const host of ["mysql", "db.example.com", "10.0.0.5", "203.0.113.7", "128.0.0.1"]) {
      const d = evaluateResetGuard({ ...base, host });
      assert.equal(d.allowed, false, host);
      if (!d.allowed) assert.match(d.reason, /not local.*--force/);
    }
  });

  test("non-local host is allowed to proceed (to confirmation) with --force", () => {
    const d = evaluateResetGuard({ ...base, host: "mysql", argv: ["--force"] });
    assert.deepEqual(d, { allowed: true, force: true, confirmedByFlag: false });
  });

  test("local hosts", () => {
    for (const h of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) assert.equal(isLocalHost(h), true, h);
    for (const h of ["mysql", "0.0.0.0", "localhost.evil.com", "127.0.0.1.nip.io", "192.168.1.2"]) assert.equal(isLocalHost(h), false, h);
  });

  test("only marketing databases can be targeted, whatever the flags", () => {
    for (const dbName of ["auth_db", "order_db", "mysql", "marketingdb2;drop", "xmarketing_db", ""]) {
      const d = evaluateResetGuard({ ...base, dbName, argv: ["--force", `--confirm=${dbName}`] });
      assert.equal(d.allowed, false, dbName);
    }
    assert.equal(evaluateResetGuard({ ...base, dbName: "marketing_it_abc" }).allowed, true);
  });

  test("--confirm must name the target database exactly", () => {
    assert.equal(evaluateResetGuard({ ...base, argv: ["--confirm=marketing"] }).allowed, false);
    assert.equal(evaluateResetGuard({ ...base, argv: ["--confirm=MARKETING_DB"] }).allowed, false);
    assert.deepEqual(evaluateResetGuard({ ...base, argv: ["--confirm=marketing_db"] }), { allowed: true, force: false, confirmedByFlag: true });
    assert.deepEqual(evaluateResetGuard({ ...base, argv: ["--confirm", "marketing_db"] }), { allowed: true, force: false, confirmedByFlag: true });
    assert.equal(evaluateResetGuard({ ...base, argv: ["--confirm"] }).allowed, false);
    assert.equal(evaluateResetGuard({ ...base, argv: ["--confirm", "--force"] }).allowed, false);
  });

  test("local, no flags → may proceed but still needs interactive confirmation", () => {
    assert.deepEqual(evaluateResetGuard(base), { allowed: true, force: false, confirmedByFlag: false });
  });
});

// The real script, in a separate process. The guard runs before any connection: every
// target below is unreachable, so reaching MySQL would show up as a connection error.
describe("reset-db script", () => {
  const SCRIPT = "src/infrastructure/database/reset-db.ts";
  const env = (extra: Record<string, string>) => ({ DB_USER: "u", DB_PASSWORD: "p", DB_PORT: "1", ...extra });

  test("prints the target before deciding", () => {
    const r = runTs(SCRIPT, [], env({ NODE_ENV: "production", DB_HOST: "127.0.0.1" }));
    assert.match(r.out, /database: marketing_db/);
    assert.match(r.out, /host:\s+127\.0\.0\.1:1/);
  });

  test("refuses NODE_ENV=production (exit 2), even with --force --confirm", () => {
    const r = runTs(SCRIPT, ["--force", "--confirm=marketing_db"], env({ NODE_ENV: "production", DB_HOST: "127.0.0.1" }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /REFUSED: NODE_ENV is production/);
    assert.doesNotMatch(r.out, /Dropped|ECONNREFUSED/);
  });

  test("refuses a non-local host without --force (exit 2)", () => {
    const r = runTs(SCRIPT, ["--confirm=marketing_db"], env({ DB_HOST: "203.0.113.10" }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /REFUSED: Host "203\.0\.113\.10" is not local/);
    assert.doesNotMatch(r.out, /Dropped|ETIMEDOUT|ECONNREFUSED/);
  });

  test("refuses a non-marketing DB_NAME (exit 2)", () => {
    const r = runTs(SCRIPT, ["--force", "--confirm=auth_db"], env({ DB_HOST: "127.0.0.1", DB_NAME: "auth_db" }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /not a marketing database/);
  });

  test("refuses without confirmation when not interactive (exit 2)", () => {
    const r = runTs(SCRIPT, [], env({ DB_HOST: "127.0.0.1" }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /REFUSED: no confirmation/);
    assert.doesNotMatch(r.out, /ECONNREFUSED/);
  });

  test("refuses a mismatching --confirm (exit 2)", () => {
    const r = runTs(SCRIPT, ["--confirm=marketing"], env({ DB_HOST: "127.0.0.1" }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /does not match/);
  });

  test("with every check passed it only then tries to connect", () => {
    // Port 1 on localhost: the connection fails, which proves the guard let it through
    const r = runTs(SCRIPT, ["--confirm=marketing_db"], env({ DB_HOST: "127.0.0.1" }));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Failed: .*ECONNREFUSED/);
    assert.doesNotMatch(r.out, /Dropped/);
  });
});
