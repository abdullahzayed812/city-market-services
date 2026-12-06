import { Response, NextFunction } from "express";
import { ForbiddenError, UnauthorizedError, UserRole } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";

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
