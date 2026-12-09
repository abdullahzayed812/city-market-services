import { NextFunction, Response } from "express";
import { ForbiddenError, UnauthorizedError, UserRole } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";

/**
 * POST / (create an order): CUSTOMER user tokens only (MEM P1-08.4, audit H-1 / Phase 01
 * plan F-8). Service tokens and every other role (VENDOR, DELIVERY, DELIVERY_OFFICE, ADMIN)
 * are refused with 403; no token → 401. The shared authorize() is not used: it admits every
 * service token. Use after the global authenticate.
 */
export const requireCustomerUser = (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  if (req.authType === "service" || req.service) return next(new ForbiddenError("insufficient_permissions"));
  if (req.authType !== "user" || !req.user) return next(new UnauthorizedError("unauthorized"));
  if (req.user.role !== UserRole.CUSTOMER || typeof req.user.userId !== "string" || !req.user.userId) {
    return next(new ForbiddenError("insufficient_permissions"));
  }
  next();
};
