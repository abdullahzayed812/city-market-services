// Safety rules for `npm run db:reset:marketing`, kept pure so they can be unit-tested.
// Stricter than the other services' reset scripts (decision D-1: verify the environment
// before any reset).
//
//   1. NODE_ENV=production → always refused. --force does not override this.
//   2. The database name must start with "marketing", so a mistyped DB_NAME can't drop
//      another service's database.
//   3. A host other than localhost / 127.x.x.x / ::1 → refused unless --force is given.
//   4. Then an explicit confirmation is still required: --confirm=<database name> (or --confirm <name>), or typing
//      the database name at an interactive prompt. Without a TTY and without --confirm,
//      the reset is refused.

export interface ResetGuardInput {
  nodeEnv: string | undefined;
  host: string;
  dbName: string;
  argv: readonly string[];
}

export type ResetGuardDecision =
  | { allowed: true; force: boolean; confirmedByFlag: boolean }
  | { allowed: false; reason: string };

const LOCAL_HOSTS = new Set(["localhost", "::1", "[::1]"]);

export const isLocalHost = (host: string): boolean => {
  const h = host.trim().toLowerCase();
  return LOCAL_HOSTS.has(h) || /^127(\.\d{1,3}){3}$/.test(h);
};

export const parseResetArgs = (argv: readonly string[]) => {
  const force = argv.includes("--force");
  // Accepts --confirm=<name> and --confirm <name>. A bare --confirm yields "" (a mismatch,
  // so refused) rather than being ignored.
  const i = argv.findIndex((a) => a === "--confirm" || a.startsWith("--confirm="));
  if (i === -1) return { force, confirmValue: null };
  const arg = argv[i];
  const next = argv[i + 1];
  const confirmValue = arg === "--confirm" ? (next && !next.startsWith("--") ? next : "") : arg.slice("--confirm=".length);
  return { force, confirmValue };
};

export const evaluateResetGuard = ({ nodeEnv, host, dbName, argv }: ResetGuardInput): ResetGuardDecision => {
  const { force, confirmValue } = parseResetArgs(argv);

  if ((nodeEnv ?? "").trim().toLowerCase() === "production") {
    return { allowed: false, reason: "NODE_ENV is production. Resetting marketing_db is never allowed in production (--force does not override this)." };
  }
  if (!/^marketing(_[A-Za-z0-9]+)*$/.test(dbName)) {
    return { allowed: false, reason: `Database "${dbName}" is not a marketing database. The reset only drops databases named marketing*.` };
  }
  if (!isLocalHost(host) && !force) {
    return { allowed: false, reason: `Host "${host}" is not local. Pass --force if you really mean to reset a remote database.` };
  }
  if (confirmValue !== null && confirmValue !== dbName) {
    return { allowed: false, reason: `--confirm value "${confirmValue}" does not match the target database "${dbName}".` };
  }
  return { allowed: true, force, confirmedByFlag: confirmValue === dbName };
};
