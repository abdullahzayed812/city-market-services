import { spawnSync } from "child_process";
import * as os from "os";
import * as path from "path";

export const SERVICE_DIR = path.resolve(__dirname, "../../..");
const TS_NODE = require.resolve("ts-node/register/transpile-only");

// Runs a TypeScript entry point of this service in a fresh process, from a neutral working
// directory (so no .env file is picked up) and with exactly the environment given.
export const runTs = (relativeScript: string, args: string[], env: Record<string, string>) => {
  const res = spawnSync(process.execPath, ["-r", TS_NODE, path.join(SERVICE_DIR, relativeScript), ...args], {
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH ?? "", TS_NODE_PROJECT: path.join(SERVICE_DIR, "tsconfig.json"), LOG_LEVEL: "info", ...env },
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}`, timedOut: res.error !== undefined };
};
