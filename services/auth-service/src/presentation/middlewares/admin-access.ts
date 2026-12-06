import { Response, NextFunction } from "express";
import { ForbiddenError, UnauthorizedError, UserRole } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";

/**
 * Use after `authenticate`. Lets through ADMIN users, and service tokens whose scope is in
 * `serviceScopes`. Unlike the shared `authorize()`, which accepts every service token, each
 * route names the services that really call it, so a token leaked from an unrelated
 * service can't read or deactivate accounts.
 *
 * Current callers (keep in sync when a service starts calling one of these routes):
 *   admin        - admin-service (users list/count/details on behalf of an admin)
 *   notification - notification-service AdminDirectory (GET /users?role=ADMIN)
 *   delivery     - delivery-service AuthHttpClient.getUserRole (GET /users/:id)
 */
export const adminOrServices = (...serviceScopes: string[]) => {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (req.authType === "service" && req.service) {
      return serviceScopes.includes(req.service.scope) ? next() : next(new ForbiddenError("insufficient_permissions"));
    }
    if (!req.user) return next(new UnauthorizedError("unauthorized"));
    if (req.user.role !== UserRole.ADMIN) return next(new ForbiddenError("insufficient_permissions"));
    next();
  };
};
