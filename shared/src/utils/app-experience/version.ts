// App version parsing and comparison for force-update gating. Pure and platform-neutral.
//
// Accepted format (after trimming whitespace): an optional "v", then 1 to 3 numeric parts,
// then an optional semver pre-release ("-beta.1") and optional build metadata ("+42").
// Missing parts count as 0, so "1.0" (today's Android versionName) equals "1.0.0".
// Ordering follows semver 2.0.0 precedence: a pre-release sorts before its release, and
// build metadata is ignored. Anything else (empty, 4+ parts, letters in the core, non-string)
// is "unknown": parseVersion returns null and compareVersions returns null.

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
  /** "major.minor.patch[-prerelease]": build metadata dropped, missing parts filled with 0. */
  normalized: string;
}

const MAX_VERSION_LENGTH = 64;
const IDENT = "[0-9A-Za-z-]+";
const VERSION_RE = new RegExp(
  `^[vV]?(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+(${IDENT}(?:\\.${IDENT})*))?$`
);
const NUMERIC_RE = /^\d+$/;

const toPart = (raw: string | undefined): number | null => {
  if (raw === undefined) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
};

export function parseVersion(input: unknown): ParsedVersion | null {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (value.length === 0 || value.length > MAX_VERSION_LENGTH) return null;
  const m = VERSION_RE.exec(value);
  if (!m) return null;
  const major = toPart(m[1]);
  const minor = toPart(m[2]);
  const patch = toPart(m[3]);
  if (major === null || minor === null || patch === null) return null;
  const prerelease = m[4] ? m[4].split(".") : [];
  const core = `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, normalized: prerelease.length ? `${core}-${prerelease.join(".")}` : core };
}

// Numeric identifiers of any length, compared without floating point
const compareDigits = (a: string, b: string): number => {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
};

const comparePrerelease = (a: readonly string[], b: readonly string[]): number => {
  // No pre-release = the release, which is higher than any of its pre-releases
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    const xNum = NUMERIC_RE.test(x);
    const yNum = NUMERIC_RE.test(y);
    let c: number;
    if (xNum && yNum) c = compareDigits(x, y);
    else if (xNum !== yNum) c = xNum ? -1 : 1; // numeric identifiers sort before alphanumeric ones
    else c = x < y ? -1 : x > y ? 1 : 0; // ASCII order, independent of locale
    if (c !== 0) return c;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
};

export function compareParsedVersions(a: ParsedVersion, b: ParsedVersion): -1 | 0 | 1 {
  const c =
    a.major !== b.major ? a.major - b.major
    : a.minor !== b.minor ? a.minor - b.minor
    : a.patch !== b.patch ? a.patch - b.patch
    : comparePrerelease(a.prerelease, b.prerelease);
  return c < 0 ? -1 : c > 0 ? 1 : 0;
}

/** -1 if a < b, 0 if equal, 1 if a > b; null when either version is missing or invalid. */
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  return compareParsedVersions(x, y);
}

/**
 * True only when both versions are valid and `clientVersion` is strictly below
 * `minimumVersion`. Unknown on either side → false (version gating fails open).
 */
export function isVersionBelowMinimum(clientVersion: unknown, minimumVersion: unknown): boolean {
  return compareVersions(clientVersion, minimumVersion) === -1;
}
