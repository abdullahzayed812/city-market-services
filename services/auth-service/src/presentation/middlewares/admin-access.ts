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

/**
 * Use after `authenticate`. Only a service token whose client id AND scope both match one
 * registered client exactly. User tokens (any role, ADMIN included) and every other service
 * are refused with 403; no token → 401. The id is the registered one from config (default
 * "<name>-service-id"), so it can't be chosen by the caller: auth-service signs both claims.
 */
export const requireServiceClient = (client: { clientId: string; scope: string }) => {
  if (!client.clientId || !client.scope) throw new Error("requireServiceClient needs a client id and a scope");
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (req.authType !== "service" || !req.service) {
      return req.user ? next(new ForbiddenError("insufficient_permissions")) : next(new UnauthorizedError("unauthorized"));
    }
    if (req.service.clientId !== client.clientId || req.service.scope !== client.scope) {
      return next(new ForbiddenError("insufficient_permissions"));
    }
    next();
  };
};
