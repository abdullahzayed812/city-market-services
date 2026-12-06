// Runs scripts/rotate-secrets.mjs on throwaway files only (never the real .env).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(repo, "scripts/rotate-secrets.mjs");
const { secretProblem } = await import(path.join(repo, "shared/dist/node/utils/secret-validation.js"));

const ROTATED = [
  "JWT_ACCESS_SECRET", "JWT_SERVICE_ACCESS_SECRET", "ADMIN_SERVICE_CLIENT_SECRET", "ORDER_SERVICE_CLIENT_SECRET",
  "DELIVERY_SERVICE_CLIENT_SECRET", "WEBSOCKET_GATEWAY_CLIENT_SECRET", "RATING_SERVICE_CLIENT_SECRET",
  "PAYMENT_SERVICE_CLIENT_SECRET", "CATALOG_SERVICE_CLIENT_SECRET", "NOTIFICATION_SERVICE_CLIENT_SECRET",
  "VENDOR_SERVICE_CLIENT_SECRET", "MARKETING_SERVICE_CLIENT_SECRET",
];
// Like the exposed .env: public placeholders, marketing missing, other settings around them
const EXPOSED = [
  "# CityMarket",
  "NODE_ENV=production",
  "DB_PASSWORD=change_me_db_password",
  "REDIS_PASSWORD=change_me_redis_password",
  "R2_SECRET_ACCESS_KEY=r2-real-looking-value-must-stay",
  "JWT_ACCESS_SECRET=change_me_jwt_access_secret",
  "JWT_REFRESH_SECRET=change_me_jwt_refresh_secret",
  "JWT_SERVICE_ACCESS_SECRET=change_me_jwt_service_secret",
  ...ROTATED.filter((n) => n.endsWith("_CLIENT_SECRET") && n !== "MARKETING_SERVICE_CLIENT_SECRET").map((n) => `${n}=change_me_${n.toLowerCase()}`),
  "JWT_ACCESS_EXPIRY=15m",
  "",
].join("\n");

const parse = (text) => new Map(text.split("\n").map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rotate-test-"));
  dirs.push(dir);
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, EXPOSED, { mode: 0o664 });
  return { dir, file, backups: path.join(dir, "backups") };
};
const run = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: os.tmpdir() });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("rotate-secrets", () => {
  test("--check reports problems by name only and exits 1 on the exposed file", () => {
    const { file } = setup();
    const { code, out } = run("--check", "--file", file);
    assert.equal(code, 1);
    assert.match(out, /JWT_ACCESS_SECRET: placeholder/);
    assert.match(out, /MARKETING_SERVICE_CLIENT_SECRET: missing/);
    for (const v of parse(EXPOSED).values()) if (v) assert.ok(!out.includes(v), "a value was printed");
  });

  test("dry run (no --write) changes nothing", () => {
    const { file } = setup();
    const { code } = run("--file", file);
    assert.equal(code, 0);
    assert.equal(fs.readFileSync(file, "utf8"), EXPOSED);
  });

  test("--write: backup 600, all twelve rotated, valid, distinct, nothing else touched, nothing printed", () => {
    const { file, backups } = setup();
    const { code, out } = run("--write", "--file", file, "--backup-dir", backups);
    assert.equal(code, 0, out);

    const [backup] = fs.readdirSync(backups);
    assert.equal(fs.readFileSync(path.join(backups, backup), "utf8"), EXPOSED);
    assert.equal(fs.statSync(path.join(backups, backup)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(backups).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const before = parse(EXPOSED);
    const after = parse(fs.readFileSync(file, "utf8"));
    const fresh = ROTATED.map((n) => after.get(n));
    for (const [i, n] of ROTATED.entries()) {
      assert.equal(secretProblem(fresh[i]), null, n);
      assert.match(fresh[i], /^[A-Za-z0-9_-]{64}$/, n);
      assert.notEqual(fresh[i], before.get(n), n);
      assert.ok(!out.includes(fresh[i]), `${n} value was printed`);
    }
    assert.equal(new Set(fresh).size, ROTATED.length, "all distinct");
    for (const [k, v] of before) if (!ROTATED.includes(k)) assert.equal(after.get(k), v, `${k} must be untouched`);
    assert.equal(after.get("JWT_REFRESH_SECRET"), before.get("JWT_REFRESH_SECRET"));
    assert.equal([...after.keys()].filter((k) => !before.has(k)).join(), "MARKETING_SERVICE_CLIENT_SECRET");
    assert.equal(run("--check", "--file", file).code, 0);
  });

  test("a second rotation replaces every value again", () => {
    const { file, backups } = setup();
    run("--write", "--file", file, "--backup-dir", backups);
    const first = parse(fs.readFileSync(file, "utf8"));
    assert.equal(run("--write", "--file", file, "--backup-dir", backups).code, 0);
    const second = parse(fs.readFileSync(file, "utf8"));
    for (const n of ROTATED) assert.notEqual(second.get(n), first.get(n));
    assert.equal(fs.readdirSync(backups).length, 2);
  });

  test("--only rotates just the named secrets; unknown names are refused", () => {
    const { file, backups } = setup();
    assert.equal(run("--write", "--file", file, "--backup-dir", backups, "--only", "ORDER_SERVICE_CLIENT_SECRET").code, 0);
    const after = parse(fs.readFileSync(file, "utf8"));
    assert.equal(secretProblem(after.get("ORDER_SERVICE_CLIENT_SECRET")), null);
    assert.equal(after.get("DELIVERY_SERVICE_CLIENT_SECRET"), parse(EXPOSED).get("DELIVERY_SERVICE_CLIENT_SECRET"));
    assert.notEqual(run("--write", "--file", file, "--only", "DB_PASSWORD").code, 0);
  });

  test("refuses to write into a file tracked by git", () => {
    const { code, out } = run("--write", "--file", path.join(repo, ".env.example"));
    assert.equal(code, 1);
    assert.match(out, /tracked by git; refusing/);
  });
});
