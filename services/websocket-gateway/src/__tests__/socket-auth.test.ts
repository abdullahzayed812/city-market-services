import "./setup-env";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";
import jwt from "jsonwebtoken";
import { setupSocketServer } from "../socket";

// Captures the io.use() handshake middleware without starting a server
const handshake = () => {
  let mw: ((socket: any, next: (err?: any) => void) => Promise<void> | void) | undefined;
  setupSocketServer({ use: (fn: any) => (mw = fn), on: () => undefined } as any);
  return async (token: string) => {
    const socket = { handshake: { auth: { token }, query: {} }, data: {} as any };
    let error: any;
    await mw!(socket, (err?: any) => (error = err));
    return { error, user: socket.data.user };
  };
};

// Everything written to stdout/stderr while fn runs (console and the winston logger)
const captureOutput = async (fn: () => Promise<void>) => {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  (process.stdout.write as any) = (c: any, ...rest: any[]) => (chunks.push(String(c)), true);
  (process.stderr.write as any) = (c: any, ...rest: any[]) => (chunks.push(String(c)), true);
  const origError = console.error;
  console.error = (...a: any[]) => void chunks.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    console.error = origError;
  }
  return chunks.join("");
};

describe("socket handshake authentication", () => {
  const key = process.env.JWT_ACCESS_SECRET!;

  test("a token signed with the configured key is accepted", async () => {
    const auth = handshake();
    const token = jwt.sign({ userId: "u1", email: "u@test", role: "CUSTOMER" }, key);
    const { error, user } = await auth(token);
    assert.equal(error, undefined);
    assert.equal(user.userId, "u1");
  });

  test("tokens signed with the old fallback or any other key are rejected", async () => {
    const auth = handshake();
    for (const other of ["access_secret_key", randomBytes(48).toString("base64url"), process.env.WEBSOCKET_GATEWAY_CLIENT_SECRET!]) {
      const { error, user } = await auth(jwt.sign({ userId: "u1", email: "u@test", role: "ADMIN" }, other));
      assert.match(String(error?.message), /Authentication error/);
      assert.equal(user, undefined);
    }
  });

  test("a rejected token logs neither the key nor the token, not even a fragment", async () => {
    const auth = handshake();
    const token = jwt.sign({ userId: "u1", email: "u@test", role: "ADMIN" }, randomBytes(48).toString("base64url"));
    const output = await captureOutput(async () => {
      await auth(token);
    });
    for (const fragment of [key, key.slice(0, 8), token, token.slice(0, 20), token.split(".")[2]]) {
      assert.ok(!output.includes(fragment), "a key or token fragment was logged");
    }
  });
});

describe("websocket-gateway startup has no JWT fallback", () => {
  const SERVICE_DIR = path.resolve(__dirname, "../..");
  const run = (env: Record<string, string>) => {
    const res = spawnSync(process.execPath, ["-r", require.resolve("ts-node/register/transpile-only"), "-e", `require(${JSON.stringify(path.join(SERVICE_DIR, "src/config/env"))})`], {
      // A neutral working directory, so no local .env is loaded
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH ?? "", TS_NODE_PROJECT: path.join(SERVICE_DIR, "tsconfig.json"), ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { code: res.status, out: `${res.stdout}${res.stderr}` };
  };
  const strong = () => randomBytes(48).toString("base64url");

  test("starts with strong secrets; stops without JWT_ACCESS_SECRET or with the old fallback", () => {
    const client = strong();
    assert.equal(run({ WEBSOCKET_GATEWAY_CLIENT_SECRET: client, JWT_ACCESS_SECRET: strong() }).code, 0);
    const missing = run({ WEBSOCKET_GATEWAY_CLIENT_SECRET: client });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /Missing required environment variables: JWT_ACCESS_SECRET/);
    const fallback = run({ WEBSOCKET_GATEWAY_CLIENT_SECRET: client, JWT_ACCESS_SECRET: "access_secret_key" });
    assert.equal(fallback.code, 1);
    assert.match(fallback.out, /JWT_ACCESS_SECRET \(known_public_value\)/);
    assert.ok(!fallback.out.includes(client));
  });
});
