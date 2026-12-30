import { Response, NextFunction } from "express";
import { AdminPermission, AppError, ForbiddenError, UnauthorizedError, UserRole } from "@city-market/shared";
import {
  AuthenticatedRequest,
  bearerToken,
  isAdminPermission,
  parsePermsClaim,
  PermissionCheckOutcome,
  PermissionVerifier,
  requirePermission,
} from "@city-market/shared/node";

// Route-category guards. Use after the shared `authenticate`, which only verifies the token.
// The shared `authorize()` is NOT used here: it lets every service token through, whatever
// its scope, so a token leaked from any service would pass an admin or internal route.

/**
 * /admin/*: a user token with the ADMIN role. Service tokens are refused (403): admin
 * actions must carry a person's identity for the audit log (and, from P1-02, their
 * permissions), which a service token can't.
 */
export const requireAdminUser = (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  if (req.authType === "service") return next(new ForbiddenError("insufficient_permissions"));
  if (!req.user) return next(new UnauthorizedError("unauthorized"));
  if (req.user.role !== UserRole.ADMIN) return next(new ForbiddenError("insufficient_permissions"));
  next();
};

/**
 * /internal/*: a service token whose scope is exactly one of `scopes`. User tokens (any
 * role, ADMIN included) and service tokens with any other scope are refused (403). Being
 * reachable on the internal network is never enough on its own.
 */
export const requireServiceScope = (...scopes: string[]) => {
  if (scopes.length === 0 || scopes.some((s) => !s || s.trim() !== s)) {
    throw new Error("requireServiceScope needs at least one non-empty scope");
  }
  const allowed = new Set(scopes);
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (req.authType !== "service" || !req.service) {
      return req.user ? next(new ForbiddenError("insufficient_permissions")) : next(new UnauthorizedError("unauthorized"));
    }
    // Exact match on the token's single scope: no prefixes, lists or wildcards
    if (typeof req.service.scope !== "string" || !allowed.has(req.service.scope)) {
      return next(new ForbiddenError("insufficient_permissions"));
    }
    next();
  };
};

/**
 * Like the shared requirePermission, for routes open to holders of ANY of `permissions`
 * (exact names; none implies another). Same checks, same error codes: a user token with role
 * ADMIN, a well-formed `perms` claim and a session id, then the verifier (auth-service) must
 * confirm one of the permissions NOW. The permissions named in the claim are tried in the
 * order given; the first "ok" passes. A session or token verdict ends the check at once.
 * Verifier failure → 503 (fail closed). Nothing is cached.
 */
export const requireAnyPermission = (permissions: readonly AdminPermission[], verify: PermissionVerifier) => {
  if (permissions.length === 0 || permissions.some((p) => !isAdminPermission(p))) {
    throw new Error("requireAnyPermission needs known permissions");
  }
  if (typeof verify !== "function") throw new Error("requireAnyPermission needs a PermissionVerifier");
  if (permissions.length === 1) return requirePermission(permissions[0], verify);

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
    const candidates = permissions.filter((p) => perms.includes(p));
    if (candidates.length === 0) return next(new ForbiddenError("insufficient_permissions"));
    const accessToken = bearerToken(req);
    if (!accessToken) return next(new UnauthorizedError("unauthorized"));

    for (const permission of candidates) {
      let outcome: PermissionCheckOutcome;
      try {
        outcome = await verify({ userId: user.userId, sessionId: user.sessionId, permission, accessToken });
      } catch {
        return next(new AppError(503, "permission_check_unavailable"));
      }
      if (outcome === "ok") return next();
      if (outcome === "session_invalid") return next(new UnauthorizedError("session_revoked"));
      if (outcome === "token_invalid") return next(new UnauthorizedError("unauthorized"));
      if (outcome !== "permission_missing") return next(new AppError(503, "permission_check_unavailable"));
    }
    return next(new UnauthorizedError("stale_permission_claim"));
  };
};

/**
 * /merchant/* and /customer/*: a user token with one of `roles`. Service tokens are refused
 * (403): these routes act for a person.
 */
export const requireUserRole = (...roles: UserRole[]) => {
  if (roles.length === 0) throw new Error("requireUserRole needs at least one role");
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (req.authType === "service" || req.service) return next(new ForbiddenError("insufficient_permissions"));
    if (!req.user) return next(new UnauthorizedError("unauthorized"));
    if (!roles.includes(req.user.role as UserRole)) return next(new ForbiddenError("insufficient_permissions"));
    next();
  };
};
