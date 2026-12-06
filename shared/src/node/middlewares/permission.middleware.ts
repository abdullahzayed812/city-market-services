import { Response, NextFunction } from "express";
import { AdminPermission } from "../../enums/admin-permission.enum.js";
import { UserRole } from "../../enums/roles.js";
import { AppError, ForbiddenError, UnauthorizedError } from "../../utils/errors.js";
import { AuthenticatedRequest, bearerToken } from "./auth.middleware.js";

// Granular admin permissions (MEM D-4, P1-02).
//
// An ADMIN access token carries `perms`: the permissions the ADMIN held in auth_db when the
// token was issued (login or refresh). A JWT can't be recalled, so the claim alone is never
// enough: requirePermission also asks a PermissionVerifier, on every request, whether the
// token's session is still live and the permission is still held. A revoked permission or a
// revoked session is therefore refused at once on every permission-gated route, not only
// after the access token expires.

export const ADMIN_PERMISSIONS: readonly AdminPermission[] = Object.freeze(Object.values(AdminPermission));
const KNOWN = new Set<string>(ADMIN_PERMISSIONS);

export const isAdminPermission = (v: unknown): v is AdminPermission => typeof v === "string" && KNOWN.has(v);

/**
 * The token's `perms` claim, or null when it is missing or malformed: not an array, longer
 * than the enum, a non-string, an unknown name, or a duplicate. A malformed claim is never
 * partly trusted.
 */
export function parsePermsClaim(claim: unknown): AdminPermission[] | null {
  if (!Array.isArray(claim) || claim.length > ADMIN_PERMISSIONS.length) return null;
  const seen = new Set<string>();
  for (const p of claim) {
    if (!isAdminPermission(p) || seen.has(p)) return null;
    seen.add(p);
  }
  return claim as AdminPermission[];
}

/**
 * Outcome of the authoritative check:
 * - ok: the session is live, the user is an active ADMIN and holds the permission now
 * - session_invalid: unknown / revoked / expired session, another user's session, or the
 *   user is no longer an active ADMIN
 * - permission_missing: the session is fine but the permission is no longer held
 * - token_invalid: auth-service (the remote verifier's source of truth) rejected the token
 *   itself, e.g. its key differs from this service's or it expired in between
 */
export type PermissionCheckOutcome = "ok" | "session_invalid" | "permission_missing" | "token_invalid";

export interface PermissionCheck {
  userId: string;
  sessionId: string;
  permission: AdminPermission;
  /**
   * The raw access token `authenticate` verified for this request. A verifier in another
   * service forwards it to auth-service, which decides from the token itself (never from
   * userId/sessionId sent alongside). Must never be logged.
   */
  accessToken: string;
}

/** Reads the authoritative state (auth_db). Must throw, not guess, when it can't. */
export type PermissionVerifier = (check: PermissionCheck) => Promise<PermissionCheckOutcome>;

/**
 * Use after `authenticate`. Lets a request through only when ALL hold:
 * 1. it carries a user token (service tokens are refused, whatever their scope)
 * 2. the token's role is ADMIN
 * 3. the token's `perms` claim is well-formed and names `permission`
 * 4. the token names its session
 * 5. the verifier confirms, now, that the session is live and the permission is still held
 *
 * Nothing is read from the body, query or headers. Failures:
 * 401 unauthorized / invalid_permission_claim / session_revoked / stale_permission_claim
 * (the client should refresh or log in again), 403 insufficient_permissions, and
 * 503 permission_check_unavailable when the verifier fails (fail closed).
 */
export const requirePermission = (permission: AdminPermission, verify: PermissionVerifier) => {
  if (!isAdminPermission(permission)) throw new Error(`requirePermission: unknown permission ${String(permission)}`);
  if (typeof verify !== "function") throw new Error("requirePermission needs a PermissionVerifier");

  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (req.authType === "service" || req.service) return next(new ForbiddenError("insufficient_permissions"));
    const user = req.user;
    if (req.authType !== "user" || !user) return next(new UnauthorizedError("unauthorized"));
    if (user.role !== UserRole.ADMIN) return next(new ForbiddenError("insufficient_permissions"));

    const perms = parsePermsClaim(user.perms);
    if (perms === null) return next(new UnauthorizedError("invalid_permission_claim"));
    if (typeof user.userId !== "string" || !user.userId || typeof user.sessionId !== "string" || !user.sessionId) {
      return next(new UnauthorizedError("invalid_permission_claim"));
    }
    if (!perms.includes(permission)) return next(new ForbiddenError("insufficient_permissions"));
    const accessToken = bearerToken(req);
    if (!accessToken) return next(new UnauthorizedError("unauthorized"));

    let outcome: PermissionCheckOutcome;
    try {
      outcome = await verify({ userId: user.userId, sessionId: user.sessionId, permission, accessToken });
    } catch {
      return next(new AppError(503, "permission_check_unavailable"));
    }
    if (outcome === "ok") return next();
    if (outcome === "session_invalid") return next(new UnauthorizedError("session_revoked"));
    if (outcome === "permission_missing") return next(new UnauthorizedError("stale_permission_claim"));
    if (outcome === "token_invalid") return next(new UnauthorizedError("unauthorized"));
    return next(new AppError(503, "permission_check_unavailable"));
  };
};

// ---------------------------------------------------------------------------
// Cross-service contract (auth-service ← marketing-service). auth-service serves it; other
// services verify through it because only auth-service can read auth_db.

/** auth-service route. Internal only: refused by nginx and the api-gateway, and service-gated. */
export const ADMIN_PERMISSION_CHECK_PATH = "/internal/admin-permissions/check";

/**
 * auth-service's verdict about the forwarded user token (HTTP 200). Problems with the CALLER
 * or the request are never a 200 (401/403/400), so they can't be read as a user verdict.
 * - token_invalid: bad signature/algorithm, expired, not a user access token
 * - session_invalid / permission_missing / ok: as PermissionCheckOutcome
 */
export type AdminPermissionCheckDecision = "ok" | "token_invalid" | "session_invalid" | "permission_missing";
export const ADMIN_PERMISSION_CHECK_DECISIONS: readonly AdminPermissionCheckDecision[] = Object.freeze([
  "ok",
  "token_invalid",
  "session_invalid",
  "permission_missing",
]);

export interface AdminPermissionCheckRequest {
  accessToken: string;
  permission: AdminPermission;
}

export interface AdminPermissionCheckResult {
  decision: AdminPermissionCheckDecision;
  /** From the verified token; null when decision is token_invalid. */
  userId: string | null;
  sessionId: string | null;
  permission: AdminPermission;
}
