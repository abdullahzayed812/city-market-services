#!/usr/bin/env node
// Rotates CityMarket's JWT signing keys and service-client secrets in a local env file.
//
// It NEVER prints, logs or returns a secret value (nor a prefix, length or hash): output is
// variable names and status codes only.
//
//   node scripts/rotate-secrets.mjs --check  [--file .env]   report problems, change nothing
//   node scripts/rotate-secrets.mjs          [--file .env]   dry run: list what would rotate
//   node scripts/rotate-secrets.mjs --write  [--file .env]   back up, rotate, verify
//        [--only NAME,NAME]          rotate only these (default: all of ROTATED_SECRETS)
//        [--backup-dir DIR]          default ~/.citymarket/env-backups (outside the repo)
//
// Needs shared built (npm run build:shared) for the validator the services use.
// After --write, recreate EVERY application container together (see docs/security/
// secret-rotation.md): old access and service tokens stop verifying immediately.

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { secretProblem, duplicateSecretNames } = await import(
  path.join(repoRoot, "shared/dist/node/utils/secret-validation.js")
).catch(() => {
  console.error("shared is not built: run `npm run build:shared` first");
  process.exit(2);
});

const ROTATED_SECRETS = [
  "JWT_ACCESS_SECRET",
  "JWT_SERVICE_ACCESS_SECRET",
  "ADMIN_SERVICE_CLIENT_SECRET",
  "ORDER_SERVICE_CLIENT_SECRET",
  "DELIVERY_SERVICE_CLIENT_SECRET",
  "WEBSOCKET_GATEWAY_CLIENT_SECRET",
  "RATING_SERVICE_CLIENT_SECRET",
  "PAYMENT_SERVICE_CLIENT_SECRET",
  "CATALOG_SERVICE_CLIENT_SECRET",
  "NOTIFICATION_SERVICE_CLIENT_SECRET",
  "VENDOR_SERVICE_CLIENT_SECRET",
  "MARKETING_SERVICE_CLIENT_SECRET",
];

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) fail(`${name} needs a value`);
  return v;
};
function fail(message, code = 1) {
  console.error(`rotate-secrets: ${message}`);
  process.exit(code);
}

const file = path.resolve(option("--file", path.join(repoRoot, ".env")));
const write = flag("--write");
const check = flag("--check");
const only = option("--only", null);
const backupDir = path.resolve(option("--backup-dir", path.join(os.homedir(), ".citymarket", "env-backups")));
const targets = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : ROTATED_SECRETS;
for (const t of targets) if (!ROTATED_SECRETS.includes(t)) fail(`not a rotatable secret: ${t}`);

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const unquote = (raw) => {
  const v = raw.trim();
  if (/^(['"]).*\1$/.test(v)) return v.slice(1, -1);
  return v.replace(/\s+#.*$/, "");
};
const parse = (text) => {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(LINE);
    if (m) values.set(m[1], unquote(m[2]));
  }
  return values;
};

if (!fs.existsSync(file)) fail(`no such file: ${path.relative(repoRoot, file) || file}`);
const original = fs.readFileSync(file, "utf8");
const current = parse(original);
const label = path.relative(repoRoot, file) || file;

// Prints each secret's status; counts problems among `required` names, plus any shared value
const report = (values, required = ROTATED_SECRETS) => {
  let bad = 0;
  for (const name of ROTATED_SECRETS) {
    const problem = secretProblem(values.get(name));
    if (problem && required.includes(name)) bad++;
    console.log(`  ${name}: ${problem ?? "ok"}${problem && !required.includes(name) ? " (not rotated now)" : ""}`);
  }
  const dups = duplicateSecretNames(ROTATED_SECRETS.map((n) => [n, values.get(n)]));
  for (const names of dups) console.log(`  shared value: ${names.join(" == ")}`);
  return bad + dups.length;
};

if (check || !write) {
  console.log(`${label}:`);
  const problems = report(current);
  if (!write && !check) console.log(`\nDry run. --write would rotate: ${targets.join(", ")}`);
  process.exit(check && problems > 0 ? 1 : 0);
}

// ── --write ────────────────────────────────────────────────────────────────
// Never rewrite a file git tracks: its secrets would be one `git add` away from publication
const tracked = (() => {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", file], { cwd: path.dirname(file), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
if (tracked) fail(`${label} is tracked by git; refusing to write secrets into it`);

// 1. Backup, outside the repo, owner-only, never overwritten
fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
fs.chmodSync(backupDir, 0o700);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = path.join(backupDir, `${path.basename(file)}.${stamp}.bak`);
fs.writeFileSync(backup, original, { mode: 0o600, flag: "wx" });
fs.chmodSync(backup, 0o600);

// 2. Generate: independent, valid, distinct from each other and from every value in the file
const existingValues = new Set(current.values());
const generated = new Map();
for (const name of targets) {
  let value;
  do value = randomBytes(48).toString("base64url");
  while (secretProblem(value) !== null || existingValues.has(value) || [...generated.values()].includes(value));
  generated.set(name, value);
}

// 3. Replace in place; append the ones the file lacks. Every other line is kept as is.
const eol = original.includes("\r\n") ? "\r\n" : "\n";
const seen = new Set();
const lines = original.split(/\r?\n/).map((line) => {
  const m = line.match(LINE);
  if (!m || !generated.has(m[1])) return line;
  if (seen.has(m[1])) return `# (duplicate ${m[1]} removed by rotate-secrets)`;
  seen.add(m[1]);
  return `${m[1]}=${generated.get(m[1])}`;
});
const missing = targets.filter((n) => !seen.has(n));
if (missing.length) {
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  lines.push("", "# Added by scripts/rotate-secrets.mjs", ...missing.map((n) => `${n}=${generated.get(n)}`), "");
}
const next = lines.join(eol);

// 4. Atomic write, owner-only
const tmp = path.join(path.dirname(file), `.${path.basename(file)}.rotate-${process.pid}.tmp`);
fs.writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
fs.renameSync(tmp, file);
fs.chmodSync(file, 0o600);

// 5. Verify what was written: targets hold the new values, nothing else changed
const after = parse(fs.readFileSync(file, "utf8"));
const errors = [];
for (const [name, value] of generated) if (after.get(name) !== value) errors.push(`${name} not written`);
for (const [name, value] of current) if (!generated.has(name) && after.get(name) !== value) errors.push(`${name} changed unexpectedly`);
for (const name of after.keys()) if (!current.has(name) && !generated.has(name)) errors.push(`${name} appeared unexpectedly`);
for (const name of targets) if (current.get(name) !== undefined && current.get(name) === after.get(name)) errors.push(`${name} unchanged`);

console.log(`Backup: ${backup} (mode 600)`);
console.log(`${label} (mode 600):`);
const problems = report(after, targets);
if (errors.length || problems) {
  console.error(`\nVERIFY FAILED: ${errors.join("; ") || "see above"}. Restore with: cp '${backup}' '${file}'`);
  process.exit(1);
}
console.log(`\nRotated ${generated.size}: ${[...generated.keys()].join(", ")}${missing.length ? ` (added: ${missing.join(", ")})` : ""}`);
console.log("Next: recreate all application containers together (docs/security/secret-rotation.md).");
