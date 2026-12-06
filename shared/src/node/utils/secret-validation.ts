// Validation for signing keys and client secrets. Every function here reports only variable
// names and a problem code: never a value, a prefix, a length or a hash.

export const MIN_SECRET_LENGTH = 32;
// A random 32+ character secret has far more distinct characters than this
const MIN_DISTINCT_CHARS = 12;

export type SecretProblem = "missing" | "surrounding_whitespace" | "placeholder" | "known_public_value" | "too_short" | "low_entropy";

/**
 * Values that are public, so they can never be a real secret: the fallback secrets that
 * were once hard-coded in auth-service, websocket-gateway and notification-service, and the
 * placeholders that docker-compose and the example files used. Compared case-insensitively.
 */
export const KNOWN_PUBLIC_SECRETS: ReadonlySet<string> = new Set(
  [
    "admin-service-secret",
    "order-service-secret",
    "delivery-service-secret",
    "websocket-gateway-secret",
    "rating-service-secret",
    "payment-service-secret",
    "catalog-service-secret",
    "notification-service-secret",
    "vendor-service-secret",
    "marketing-service-secret",
    "access_secret_key",
    "refresh_secret_key",
    "service_secret_key",
    "seed-placeholder",
    "secret",
    "password",
    "changeme",
    "changeit",
    "default",
  ].map((v) => v.toLowerCase()),
);

// Markers of a value that was copied from an example file instead of generated
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /change[-_ .]?me/i,
  /change[-_ .]?this/i,
  /replace[-_ .]?(me|this|with)/i,
  /placeholder/i,
  /your[-_ .](secret|key|password|token|client)/i,
  /example/i,
  /generate[-_ .]?(a|me|one|this|with|secret|random)/i,
  /dummy/i,
  /^<.*>$/,
  /^\$\{.*\}$/,
  /^_{2}.*_{2}$/,
];

/** The problem with a candidate secret, or null when it is acceptable. */
export const secretProblem = (value: string | undefined | null): SecretProblem | null => {
  if (value === undefined || value === null || value.trim() === "") return "missing";
  if (value !== value.trim()) return "surrounding_whitespace";
  if (KNOWN_PUBLIC_SECRETS.has(value.toLowerCase())) return "known_public_value";
  if (PLACEHOLDER_PATTERNS.some((p) => p.test(value))) return "placeholder";
  if (value.length < MIN_SECRET_LENGTH) return "too_short";
  if (new Set(value).size < MIN_DISTINCT_CHARS) return "low_entropy";
  return null;
};

/** Names that share an identical value with another name, grouped: [["A", "B"], ...]. */
export const duplicateSecretNames = (entries: ReadonlyArray<readonly [string, string | undefined]>): string[][] => {
  const byValue = new Map<string, string[]>();
  for (const [name, value] of entries) {
    if (!value) continue;
    const names = byValue.get(value) ?? [];
    names.push(name);
    byValue.set(value, names);
  }
  return [...byValue.values()].filter((names) => names.length > 1);
};

export class SecretConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid secret configuration: ${problems.join(", ")}`);
    this.name = "SecretConfigError";
  }
}

/**
 * Checks named secrets together: each must be acceptable and no two may share a value.
 * Throws a SecretConfigError naming the variables (never their values).
 */
export const assertSecrets = (entries: ReadonlyArray<readonly [string, string | undefined]>): void => {
  const problems: string[] = [];
  for (const [name, value] of entries) {
    const problem = secretProblem(value);
    if (problem) problems.push(`${name} (${problem})`);
  }
  for (const names of duplicateSecretNames(entries)) problems.push(`${names.join(" == ")} (shared_value)`);
  if (problems.length > 0) throw new SecretConfigError(problems);
};

/** One secret read from the environment: returns it, or throws naming only the variable. */
export const requireSecretFromEnv = (name: string, env: NodeJS.ProcessEnv = process.env): string => {
  const value = env[name];
  assertSecrets([[name, value]]);
  return value as string;
};
