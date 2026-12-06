import { Request, Response, NextFunction } from "express";

/**
 * Normalizes a request path the way any downstream hop might read it, so an encoded or
 * oddly written path can't hide a blocked prefix: percent-decoding repeated until stable
 * (double encoding), backslashes as slashes, repeated slashes merged, `;params` dropped,
 * `.` / `..` segments resolved, lowercased. Returns null when the path can't be decoded
 * (with `lenient`, only when it is still changing after 5 decoding rounds).
 */
export const normalizeForMatch = (rawPath: string, { lenient = false } = {}): string | null => {
  let p = rawPath.split("?")[0].split("#")[0];
  // lenient: a stray % (not followed by two hex digits) is kept as a literal character
  const escapeStray = (v: string) => (lenient ? v.replace(/%(?![0-9a-fA-F]{2})/g, "%25") : v);
  for (let i = 0; i < 5; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(escapeStray(p));
    } catch {
      return null;
    }
    if (decoded === p) break;
    p = decoded;
    if (i === 4) return null; // still changing after 5 rounds: refuse rather than guess
  }
  const out: string[] = [];
  for (const raw of p.replace(/\\/g, "/").split("/")) {
    const seg = raw.split(";")[0].trim();
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg.toLowerCase());
  }
  return "/" + out.join("/");
};

/**
 * Refuses, with the same 404 as an unknown route, any request whose normalized path starts
 * with one of `prefixes`, for every method (OPTIONS included). Matches req.url, so the
 * prefixes are relative to where it is mounted: app level → full paths
 * (/api/v1/marketing/internal), under router.use("/marketing") → /internal.
 * refuseUndecodable (default): a path that can't be percent-decoded is refused as well. Off
 * at app level, so other services' requests are untouched: there stray % signs are read as
 * literal characters and the path is still matched. Prefix matching is deliberately broad
 * (/internalfoo too).
 */
export const blockPathPrefixes = (prefixes: string[], { refuseUndecodable = true } = {}) => {
  const blocked = prefixes.map((p) => p.toLowerCase());
  return (req: Request, res: Response, next: NextFunction) => {
    const normalized = normalizeForMatch(req.url, { lenient: !refuseUndecodable });
    // null: undecodable (strict), or still encoded after 5 rounds (lenient: pathological)
    if (normalized === null || blocked.some((b) => normalized.startsWith(b))) {
      return res.status(404).json({ success: false, message: "route_not_found" });
    }
    next();
  };
};
